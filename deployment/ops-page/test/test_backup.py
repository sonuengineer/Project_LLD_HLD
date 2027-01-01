"""Backup tests: file names, keep-N pruning, a failed dump or verify keeps the old dumps and leaves no temp file,
low disk refusal, the lock, the summary JSON, the agent button and the collector copy. Docker is faked
(a Popen stand-in that writes the dump to the file it is given and reads it back for pg_restore --list).
Run: python -m unittest discover -s deployment/ops-page/test"""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import agent  # noqa: E402
import backup  # noqa: E402
import collect  # noqa: E402
import rules  # noqa: E402

T0 = datetime(2027, 1, 1, 21, 30, 0, tzinfo=timezone.utc)
GB = 1000 ** 3
LISTING = b";\n; Archive created at 2027-01-01\n;\n215; 1259 16390 TABLE public orders mirvo\n3350; 0 16390 TABLE DATA public orders mirvo\n"


class FakeDocker:
    """Stands in for subprocess.Popen. dump: bytes per database; codes / listing / hang change the behaviour."""

    def __init__(self, dump=None, dump_code=0, list_code=0, listing=LISTING, hang=None):
        self.dump = dump or {"mirvo": b"PGDMP" + b"m" * 1500, "payments": b"PGDMP" + b"p" * 300}
        self.dump_code = dump_code
        self.list_code = list_code
        self.listing = listing
        self.hang = hang  # "pg_dump" or "pg_restore": raise TimeoutExpired
        self.calls = []
        self.verified = []
        self.killed = 0

    def __call__(self, args, stdin=None, stdout=None, stderr=None):
        self.calls.append(list(args))
        return FakeProc(self, list(args), stdin, stdout)


class FakeProc:
    def __init__(self, docker, args, stdin, stdout):
        self.d, self.args, self.stdin, self.stdout = docker, args, stdin, stdout
        self.returncode = None

    def communicate(self, timeout=None):
        tool = "pg_dump" if "pg_dump" in self.args else "pg_restore"
        if self.returncode is None and self.d.hang == tool:
            self.returncode = -9
            raise subprocess.TimeoutExpired(self.args, timeout)
        if tool == "pg_dump":
            db = self.args[-1]
            self.stdout.write(self.d.dump[db][:100])  # streamed in pieces, like the real one
            self.stdout.write(self.d.dump[db][100:])
            self.returncode = self.d.dump_code
            return None, (b"pg_dump: error: connection failed\n" if self.d.dump_code else b"")
        self.d.verified.append(self.stdin.read())
        self.returncode = self.d.list_code
        if self.d.list_code:
            return b"", b"pg_restore: error: input file does not appear to be a valid archive\n"
        return self.d.listing, b""

    def kill(self):
        self.d.killed += 1


def clock(start=T0):
    """now() that moves on one second per call, like a real run."""
    t = [start]

    def now():
        t[0] += timedelta(seconds=1)
        return t[0]

    return now


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.status = os.path.join(self.tmp.name, "status")
        self.dir = os.path.join(self.tmp.name, "backups")
        os.makedirs(self.status)
        self.cfg = {"server": "A1", "status_dir": self.status, "output": "a1.json",
                    "backups": {"dir": self.dir, "keep": 3, "min_free_gb": 5,
                                "postgres": [{"container": "pg", "user": "postgres",
                                              "databases": ["mirvo", "payments"]}]}}

    def tearDown(self):
        self.tmp.cleanup()

    def run_backup(self, docker, now=None, free=100 * GB):
        return backup.run(self.cfg, popen=docker, now=now or clock(), free_bytes=lambda p: free)

    def files(self):
        return sorted(os.listdir(self.dir))

    def dumps(self, db):
        return [d["file"] for d in backup.list_dumps(self.dir, db)]

    def summary(self):
        with open(os.path.join(self.status, "backups.json")) as f:
            return json.load(f)

    def seed(self, db, hours_ago_list, size=2000):
        os.makedirs(self.dir, exist_ok=True)
        for h in hours_ago_list:
            with open(os.path.join(self.dir, backup.dump_name(db, T0 - timedelta(hours=h))), "wb") as f:
                f.write(b"x" * size)


class Naming(unittest.TestCase):
    def test_file_name_is_the_database_and_the_utc_time(self):
        self.assertEqual(backup.dump_name("mirvo", T0), "mirvo-20270101-213000.dump")

    def test_only_final_names_of_that_database_count(self):
        with tempfile.TemporaryDirectory() as d:
            for name in ["mirvo-20270101-213000.dump", "mirvo-20261231-213000.dump", "mirvo_x-20270101-213000.dump",
                         "payments-20270101-213000.dump", ".mirvo-20270102-213000.dump.9.tmp", "mirvo-latest.dump"]:
                open(os.path.join(d, name), "wb").close()
            self.assertEqual([x["file"] for x in backup.list_dumps(d, "mirvo")],
                             ["mirvo-20270101-213000.dump", "mirvo-20261231-213000.dump"])
            self.assertEqual(backup.list_dumps(d, "mirvo")[0]["at"], "2027-01-01T21:30:00+00:00")


class Run(Base):
    def test_a_good_run_dumps_verifies_and_names_each_database(self):
        docker = FakeDocker()
        s = self.run_backup(docker)
        self.assertEqual(docker.calls, [
            ["docker", "exec", "pg", "pg_dump", "-U", "postgres", "-Fc", "mirvo"],
            ["docker", "exec", "-i", "pg", "pg_restore", "--list"],
            ["docker", "exec", "pg", "pg_dump", "-U", "postgres", "-Fc", "payments"],
            ["docker", "exec", "-i", "pg", "pg_restore", "--list"],
        ])
        # pg_restore read back exactly what pg_dump wrote
        self.assertEqual(docker.verified, [docker.dump["mirvo"], docker.dump["payments"]])
        self.assertEqual(self.files(), [".backup.lock", "mirvo-20270101-213002.dump", "payments-20270101-213003.dump"])
        self.assertTrue(s["last_run"]["ok"])
        self.assertEqual(s["_new"]["mirvo"], {"file": "mirvo-20270101-213002.dump", "bytes": 1505, "entries": 2})
        self.assertEqual(backup.message(s), "mirvo 1.5 KB, payments 305 B")
        if os.name != "nt":
            mode = os.stat(os.path.join(self.dir, "mirvo-20270101-213002.dump")).st_mode & 0o777
            self.assertEqual(mode, 0o600)

    def test_summary_json(self):
        self.run_backup(FakeDocker())
        s = self.summary()
        self.assertEqual(s["schema"], 1)
        self.assertNotIn("_new", s)
        self.assertEqual(s["last_run"]["started_at"], "2027-01-01T21:30:01+00:00")
        self.assertEqual(s["last_run"]["error"], None)
        m = s["databases"]["mirvo"]
        self.assertEqual(m["last_good"], {"file": "mirvo-20270101-213002.dump", "bytes": 1505,
                                          "at": "2027-01-01T21:30:02+00:00", "verified": True})
        self.assertEqual(len(m["kept"]), 1)
        self.assertEqual((m["container"], m["last_error"]), ("pg", None))

    def test_only_the_newest_three_are_kept(self):
        docker = FakeDocker()
        for day in range(5):
            self.run_backup(docker, now=clock(T0 + timedelta(days=day)))
        self.assertEqual(self.dumps("mirvo"), ["mirvo-20270105-213002.dump", "mirvo-20270104-213002.dump",
                                               "mirvo-20270103-213002.dump"])
        self.assertEqual(len(self.dumps("payments")), 3)
        self.assertEqual(len(self.summary()["databases"]["mirvo"]["kept"]), 3)

    def test_a_failed_verify_keeps_the_old_dumps_and_removes_the_temp_file(self):
        self.seed("mirvo", [72, 48, 24])
        before = self.dumps("mirvo")
        s = self.run_backup(FakeDocker(list_code=1))
        self.assertEqual(self.dumps("mirvo"), before)
        self.assertEqual([f for f in self.files() if f.endswith(".tmp")], [])
        m = self.summary()["databases"]["mirvo"]
        self.assertEqual(m["last_good"]["file"], before[0])
        self.assertIn("verify: pg_restore --list exit 1", m["last_error"])
        self.assertFalse(s["last_run"]["ok"])
        self.assertTrue(self.summary()["last_run"]["error"].startswith("mirvo: verify"))
        self.assertTrue(backup.message(s).startswith("mirvo failed: verify"))

    def test_a_listing_without_entries_is_not_a_good_dump(self):
        s = self.run_backup(FakeDocker(listing=b";\n; Archive\n;\n"))
        self.assertEqual(self.dumps("mirvo"), [])
        self.assertIn("found no entries", s["databases"]["mirvo"]["last_error"])

    def test_a_failed_dump_keeps_the_old_dumps(self):
        self.seed("mirvo", [24])
        s = self.run_backup(FakeDocker(dump_code=1))
        self.assertEqual(len(self.dumps("mirvo")), 1)
        self.assertEqual(s["databases"]["mirvo"]["last_error"], "pg_dump exit 1: pg_dump: error: connection failed")
        self.assertEqual([f for f in self.files() if f.endswith(".tmp")], [])

    def test_a_hanging_dump_is_killed(self):
        docker = FakeDocker(hang="pg_dump")
        s = self.run_backup(docker)
        self.assertEqual(docker.killed, 2)
        self.assertEqual(s["databases"]["mirvo"]["last_error"], "timed out after 600 s")
        self.assertEqual(self.files(), [".backup.lock"])

    def test_low_disk_refuses_before_dumping(self):
        docker = FakeDocker()
        s = self.run_backup(docker, free=4 * GB)
        self.assertEqual(docker.calls, [])
        self.assertIn("not enough free disk: 4.0 GB free, need 5.0 GB", s["databases"]["mirvo"]["last_error"])
        self.assertFalse(s["last_run"]["ok"])

    def test_free_disk_below_twice_the_last_dump_refuses(self):
        self.seed("mirvo", [24], size=3000)
        self.cfg["backups"]["min_free_gb"] = 0
        docker = FakeDocker()
        s = self.run_backup(docker, free=5000)
        self.assertEqual(docker.calls[0][-1], "payments")  # mirvo skipped, payments (no dump yet) still runs
        self.assertIn("need 6.0 KB", s["databases"]["mirvo"]["last_error"])
        self.assertIsNone(s["databases"]["payments"]["last_error"])

    def test_one_run_at_a_time(self):
        os.makedirs(self.dir)
        docker = FakeDocker()
        with backup.Lock(os.path.join(self.dir, backup.LOCK_FILE)):
            with self.assertRaises(backup.Busy):
                self.run_backup(docker)
            self.assertEqual(backup.run_now(self.cfg, popen=docker, free_bytes=lambda p: 100 * GB),
                             (False, "another backup is already running"))
        self.assertEqual(docker.calls, [])
        self.assertFalse(os.path.exists(os.path.join(self.status, "backups.json")))
        self.assertTrue(self.run_backup(docker)["last_run"]["ok"])  # free again

    def test_a_temp_file_left_by_a_killed_run_is_removed(self):
        os.makedirs(self.dir)
        with open(os.path.join(self.dir, ".mirvo-20261231-213000.dump.77.tmp"), "wb") as f:
            f.write(b"half")
        self.run_backup(FakeDocker())
        self.assertEqual([f for f in self.files() if f.endswith(".tmp")], [])

    def test_names_that_could_be_options_are_refused(self):
        self.cfg["backups"]["postgres"][0]["databases"] = ["--file=/etc/x"]
        docker = FakeDocker()
        s = self.run_backup(docker)
        self.assertEqual(docker.calls, [])
        self.assertIn("bad name", s["last_run"]["error"])

    def test_not_configured(self):
        del self.cfg["backups"]
        self.assertEqual(backup.run_now(self.cfg), (False, "backups are not configured on A1"))


class AgentButton(Base):
    def make(self, cfg, **kw):
        self.cfg.setdefault("agent", {"port": 0, "path": "/api/run", "history": os.path.join(self.status, "actions.json")})
        cfg["agent"] = self.cfg["agent"]
        self.collects = []
        return agent.Agent(cfg, run=lambda *a: self.fail("no command for backup-now"),
                           collect_fn=lambda: self.collects.append(1), **kw)

    def test_backup_now_runs_the_backup_and_refreshes_the_status(self):
        docker = FakeDocker()
        a = self.make(self.cfg, backup_fn=lambda: backup.run_now(self.cfg, popen=docker, now=clock(),
                                                                 free_bytes=lambda p: 100 * GB))
        self.assertIsNone(agent.build_command("backup-now", None, set()))
        r = a.handle("A1", "backup-now", None)
        self.assertEqual((r["ok"], r["message"]), (True, "mirvo 1.5 KB, payments 305 B"))
        self.assertEqual(self.collects, [1])
        self.assertEqual(len(docker.calls), 4)
        with open(os.path.join(self.status, "actions.json")) as f:
            self.assertEqual(json.load(f)["items"][0]["label"], "Back up databases now")
        self.assertEqual(agent.ACTIONS["backup-now"]["timeout"], 900)

    def test_a_failed_backup_is_reported(self):
        a = self.make(self.cfg, backup_fn=lambda: (False, "mirvo failed: pg_dump exit 1"))
        r = a.handle("A1", "backup-now", None)
        self.assertEqual((r["ok"], r["message"]), (False, "mirvo failed: pg_dump exit 1"))

    def test_a_server_without_backups_says_so(self):
        cfg = {"server": "A2", "status_dir": self.status, "output": "a2.json"}
        a = self.make(cfg, backup_fn=lambda: self.fail("must not run"))
        r = a.handle("A2", "backup-now", None)
        self.assertEqual((r["ok"], r["message"]), (False, "backups are not configured on A2"))
        self.assertEqual(self.collects, [])

    def test_the_button_takes_no_container(self):
        with self.assertRaises(agent.ActionError):
            agent.build_command("backup-now", "mirvo-postgres-1", set())


class CollectorCopy(Base):
    def fake_run(self, args, timeout=25):
        return ""

    def test_the_status_gets_a_small_summary(self):
        self.run_backup(FakeDocker())
        data = collect.collect(self.cfg, run=self.fake_run)
        self.assertEqual(data["backups"], {
            "last_run_at": "2027-01-01T21:30:04+00:00", "error": None,
            "databases": [
                {"name": "mirvo", "at": "2027-01-01T21:30:02+00:00", "bytes": 1505, "verified": True, "kept": 1,
                 "error": None},
                {"name": "payments", "at": "2027-01-01T21:30:03+00:00", "bytes": 305, "verified": True, "kept": 1,
                 "error": None}]})
        self.assertNotIn("backups", [e.split(":")[0] for e in data["errors"]])
        now_ms = int((T0 + timedelta(hours=27)).timestamp() * 1000)
        keys = [p["key"] for p in rules.evaluate(dict(data, collected_at_ms=now_ms), now_ms)["problems"]]
        self.assertIn("backup:mirvo", keys)

    def test_before_the_first_run_every_database_shows_as_missing(self):
        data = collect.collect(self.cfg, run=self.fake_run)
        self.assertEqual([(d["name"], d["at"], d["kept"]) for d in data["backups"]["databases"]],
                         [("mirvo", None, 0), ("payments", None, 0)])

    def test_a_broken_summary_is_a_collector_error_not_a_crash(self):
        with open(os.path.join(self.status, "backups.json"), "w") as f:
            f.write("{not json")
        data = collect.collect(self.cfg, run=self.fake_run)
        self.assertIsNone(data["backups"])
        self.assertIn("backups", [e.split(":")[0] for e in data["errors"]])

    def test_no_backups_section_no_key(self):
        del self.cfg["backups"]
        self.assertNotIn("backups", collect.collect(self.cfg, run=self.fake_run))


class RuleTexts(unittest.TestCase):
    NOW = int(T0.timestamp() * 1000)

    def texts(self, dbs, error=None):
        st = {"collected_at_ms": self.NOW, "backups": {"error": error, "databases": dbs}}
        return [(p["level"], p["text"]) for p in rules.evaluate(st, self.NOW)["problems"]]

    def test_texts(self):
        at = lambda h: (T0 - timedelta(hours=h)).isoformat(timespec="seconds")  # noqa: E731
        self.assertEqual(self.texts([{"name": "mirvo", "at": at(30)}, {"name": "payments", "at": None}],
                                    "payments: pg_dump exit 1"),
                         [("warn", "Backup of mirvo is 30 h old"), ("warn", "No backup of payments yet"),
                          ("warn", "Last backup run failed: payments: pg_dump exit 1")])
        self.assertEqual(self.texts([{"name": "mirvo", "at": at(60)}]), [("bad", "Backup of mirvo is 60 h old")])
        self.assertEqual(self.texts([{"name": "mirvo", "at": at(1)}]), [])


if __name__ == "__main__":
    unittest.main()
