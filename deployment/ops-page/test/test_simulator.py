"""Simulator controls tests: the fixed docker exec command (the token never leaves the container), the agent's
value validation and actions, the collector section, and the edge-triggered day schedule (crossing midnight,
manual override, retries, time zone fallback). Docker is faked; one test runs the real Node script against a
local stand-in for the Mirvo api when node is installed and port 4290 is free.
Run: python -m unittest discover -s deployment/ops-page/test"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import agent  # noqa: E402
import backup  # noqa: E402
import collect  # noqa: E402
import sim_schedule  # noqa: E402
import simulator  # noqa: E402

TOKEN = "a" * 64
ORIGIN = "https://servers.example.test"
FIXED_NOW = datetime(2027, 1, 2, 10, 0, tzinfo=timezone.utc)


def sim_cfg(d):
    return {"container": "mirvo-api-1", "rate_min": 0.05, "rate_max": 1.0, "presets": [0.05, 0.12, 0.25],
            "schedule_file": os.path.join(d, "sim-schedule.json"), "tz": "Asia/Kolkata"}


def make_cfg(d, sim=True, server="A1", **agent_extra):
    cfg = {"server": server, "status_dir": d, "output": "a1.json",
           "agent": {"port": 0, "path": "/api/run", "restart_allow": ["web"],
                     "history": os.path.join(d, "actions.json"), **agent_extra}}
    if sim:
        cfg["simulator"] = sim_cfg(d)
    return cfg


def ist(h, m):
    """A UTC datetime that is h:m in India (+05:30)."""
    total = (h * 60 + m - 330) % 1440
    return datetime(2027, 1, 2, total // 60, total % 60, tzinfo=timezone.utc)


class FakeSim:
    """Stands in for simulator.run_exec: answers like the fixed script would, keeps the knobs."""

    def __init__(self, paused=False, rate=0.25, reporting=True, http=200, error=None, fail=None):
        self.knobs = {"paused": paused, "rate": rate}
        self.reporting = reporting
        self.http = http
        self.error = error
        self.fail = fail
        self.calls = []
        self.patches = []

    def __call__(self, cmd, timeout):
        self.calls.append(cmd)
        if self.fail:
            raise simulator.SimError(self.fail)
        if self.error:
            return json.dumps({"http": 0, "error": self.error}) + "\n"
        patch = None
        if cmd[2] == "-e":
            patch = json.loads(cmd[3].split("=", 1)[1])
            self.patches.append(patch)
        if self.http != 200:
            return json.dumps({"http": self.http, "body": json.dumps({"error": {"code": "X", "message": "nope"}})})
        if patch:
            self.knobs.update(patch)
        status = dict(self.knobs, running=True, at=1) if self.reporting else None
        return json.dumps({"http": 200, "body": json.dumps({"knobs": self.knobs, "status": status})}) + "\n"


class Command(unittest.TestCase):
    def test_read_and_write_commands(self):
        self.assertEqual(simulator.command("mirvo-api-1"), ["docker", "exec", "mirvo-api-1", "node", "-e", simulator.SCRIPT])
        self.assertEqual(simulator.command("mirvo-api-1", {"rate": 0.12}),
                         ["docker", "exec", "-e", 'SIM_PATCH={"rate":0.12}', "mirvo-api-1", "node", "-e",
                          simulator.SCRIPT])
        self.assertEqual(simulator.command("mirvo-api-1", {"paused": True})[3], 'SIM_PATCH={"paused":true}')

    def test_the_script_is_fixed_and_reads_the_token_inside_the_container(self):
        s = simulator.SCRIPT
        self.assertIn("process.env.OPS_TOKEN", s)
        self.assertIn("process.env.SIM_PATCH", s)
        self.assertIn("'X-Ops-Token'", s)
        self.assertIn("http://127.0.0.1:4290/api/v1/ops/simulator", s)
        # the patch only ever travels as an environment variable, never inside the script text
        self.assertIs(simulator.command("c", {"rate": 0.5})[-1], simulator.SCRIPT)
        self.assertTrue(all(ord(ch) < 128 for ch in s))

    def test_container_names_that_could_be_options_are_refused(self):
        for bad in ("-it", "", "a b", "x;rm", None, "../x"):
            with self.subTest(bad=bad), self.assertRaises(simulator.SimError):
                simulator.command(bad)

    def test_call_parses_the_answer_and_reports_failures(self):
        cfg = sim_cfg("/x")
        r = simulator.call(cfg, None, FakeSim(rate=0.12, paused=True))
        self.assertEqual(r["knobs"], {"paused": True, "rate": 0.12})
        self.assertIsNotNone(r["status"])
        self.assertIsNone(simulator.call(cfg, None, FakeSim(reporting=False))["status"])
        cases = [
            (FakeSim(http=401), "simulator API answered 401: nope"),
            (FakeSim(error="connect ECONNREFUSED 127.0.0.1:4290"), "simulator API not reachable: connect ECONNREFUSED"),
            (lambda c, t: "", "no answer from the script"),
            (lambda c, t: "not json\n", "no answer from the script"),
            (lambda c, t: json.dumps({"http": 200, "body": "{}"}), "has no knobs"),
            (lambda c, t: json.dumps({"http": 200, "body": json.dumps({"knobs": {"paused": "no", "rate": 1}})}),
             "has no knobs"),
        ]
        for run, want in cases:
            with self.subTest(want=want), self.assertRaises(simulator.SimError) as ctx:
                simulator.call(cfg, None, run)
            self.assertIn(want, str(ctx.exception))

    def test_run_exec_reports_dockers_error_line(self):
        cmd = [sys.executable, "-c", "import sys; sys.stderr.write('x\\nError: No such container: y\\n'); sys.exit(1)"]
        with self.assertRaises(simulator.SimError) as ctx:
            simulator.run_exec(cmd, 10)
        self.assertEqual(str(ctx.exception), "docker exec exit 1: Error: No such container: y")
        with self.assertRaises(simulator.SimError) as ctx:
            simulator.run_exec([sys.executable, "-c", "import time; time.sleep(5)"], 0.3)
        self.assertIn("timed out", str(ctx.exception))
        with self.assertRaises(simulator.SimError):
            simulator.run_exec(["no-such-program-ops-test"], 5)


class Validation(unittest.TestCase):
    def test_rate(self):
        cfg = sim_cfg("/x")
        self.assertEqual(simulator.check_rate(0.12, cfg), 0.12)
        self.assertEqual(simulator.check_rate(0.123, cfg), 0.12)
        self.assertEqual(simulator.check_rate(1, cfg), 1.0)
        self.assertEqual(simulator.check_rate(0.05, cfg), 0.05)
        for bad in (0.04, 1.01, 4, 0, -1, "0.12", True, None, float("nan"), float("inf"), [0.1]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                simulator.check_rate(bad, cfg)

    def test_schedule(self):
        good = {"enabled": True, "start": "09:00", "end": "23:00"}
        self.assertEqual(simulator.check_schedule(good), good)
        self.assertEqual(simulator.check_schedule({"enabled": False, "start": "22:00", "end": "06:00"})["end"], "06:00")
        bad = [
            None, [], "09:00-23:00", {"enabled": True, "start": "09:00"},
            dict(good, extra=1), dict(good, enabled="yes"), dict(good, enabled=1),
            dict(good, start="9:00"), dict(good, start="24:00"), dict(good, end="23:60"), dict(good, end="23:00:00"),
            dict(good, start=900), dict(good, end="09:00"), dict(good, start=" 09:00"),
        ]
        for b in bad:
            with self.subTest(b=b), self.assertRaises(ValueError):
                simulator.check_schedule(b)

    def test_windows_including_across_midnight(self):
        self.assertTrue(simulator.in_window(9 * 60, "09:00", "23:00"))
        self.assertFalse(simulator.in_window(23 * 60, "09:00", "23:00"))  # end is not inside
        self.assertFalse(simulator.in_window(8 * 60 + 59, "09:00", "23:00"))
        self.assertTrue(simulator.in_window(2 * 60, "22:00", "06:00"))
        self.assertTrue(simulator.in_window(22 * 60, "22:00", "06:00"))
        self.assertFalse(simulator.in_window(12 * 60, "22:00", "06:00"))
        self.assertFalse(simulator.in_window(6 * 60, "22:00", "06:00"))

    def test_time_zone_falls_back_to_fixed_ist(self):
        tz, note = simulator.zone("No/Such_Zone")
        self.assertIs(tz, simulator.IST)
        self.assertIn("using fixed +05:30", note)
        with mock.patch.dict(sys.modules, {"zoneinfo": None}):  # Python without zoneinfo
            tz, note = simulator.zone("Asia/Kolkata")
        self.assertIs(tz, simulator.IST)
        self.assertIn("(ModuleNotFoundError)", note)
        self.assertEqual(FIXED_NOW.astimezone(simulator.IST).strftime("%H:%M"), "15:30")


class AgentActions(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.collects = []

    def tearDown(self):
        self.dir.cleanup()

    def make(self, sim=None, cfg=None):
        self.sim = sim or FakeSim()
        return agent.Agent(cfg or make_cfg(self.dir.name), run=lambda *a: self.fail("docker run"),
                           collect_fn=lambda: self.collects.append(1), now=lambda: FIXED_NOW, sim_run=self.sim)

    def history(self):
        with open(os.path.join(self.dir.name, "actions.json")) as f:
            return json.load(f)["items"]

    def test_on_off_rate(self):
        a = self.make(FakeSim(paused=True, rate=0.25))
        r = a.handle("A1", "sim-on", None)
        self.assertEqual((r["ok"], r["message"]), (True, "running, speed 0.25"))
        r = a.handle("A1", "sim-rate", None, 0.123)
        self.assertEqual((r["ok"], r["message"]), (True, "0.12 (was 0.25)"))
        r = a.handle("A1", "sim-off", None)
        self.assertEqual(r["message"], "paused, speed 0.12")
        self.assertEqual(self.sim.patches, [{"paused": False}, {"rate": 0.12}, {"paused": True}])
        self.assertEqual(self.collects, [1, 1, 1])
        h = self.history()
        self.assertEqual([(e["action"], e["label"]) for e in h],
                         [("sim-off", "Simulator off"), ("sim-rate", "Simulator speed"), ("sim-on", "Simulator on")])
        self.assertEqual(h[1]["value"], 0.12)
        self.assertNotIn("value", h[0])

    def test_schedule_is_written_atomically_and_recorded(self):
        a = self.make()
        sched = {"enabled": True, "start": "22:00", "end": "06:00"}
        r = a.handle("A1", "sim-schedule", None, sched)
        self.assertTrue(r["ok"])
        self.assertEqual(r["message"], "22:00-06:00 (Asia/Kolkata), on: applied within 5 min")
        with open(os.path.join(self.dir.name, "sim-schedule.json")) as f:
            saved = json.load(f)
        self.assertEqual(saved, {"schema": 1, **sched, "updated_at": "2027-01-02T10:00:00+00:00"})
        self.assertEqual(self.sim.calls, [])  # saving the schedule does not touch the simulator
        self.assertEqual(self.history()[0]["value"], sched)
        self.assertEqual([f for f in os.listdir(self.dir.name) if f.endswith(".tmp")], [])
        r = a.handle("A1", "sim-schedule", None, dict(sched, enabled=False))
        self.assertEqual(r["message"], "22:00-06:00 (Asia/Kolkata), off")

    def test_bad_values_and_extra_fields_are_refused_before_anything_runs(self):
        a = self.make()
        cases = [
            ("refresh", None, 1), ("restart", "web", "x"), ("logs", "web", 0.1), ("backup-now", None, {"a": 1}),
            ("sim-on", None, True), ("sim-off", None, 0.5),
            ("sim-rate", None, None), ("sim-rate", None, "0.12"), ("sim-rate", None, True), ("sim-rate", None, 0.01),
            ("sim-rate", None, 2), ("sim-rate", None, float("nan")), ("sim-rate", None, [0.1]),
            ("sim-schedule", None, None), ("sim-schedule", None, {"enabled": True, "start": "09:00"}),
            ("sim-schedule", None, {"enabled": True, "start": "09:00", "end": "09:00"}),
            ("sim-schedule", None, {"enabled": True, "start": "09:00", "end": "23:00", "x": 1}),
            ("sim-rate", "mirvo-api-1", 0.12),
        ]
        for action, target, value in cases:
            with self.subTest(action=action, value=value), self.assertRaises(agent.ActionError) as ctx:
                a.handle("A1", action, target, value)
            self.assertEqual(ctx.exception.status, 400)
        self.assertEqual(self.sim.calls, [])
        self.assertFalse(os.path.exists(os.path.join(self.dir.name, "sim-schedule.json")))
        self.assertFalse(os.path.exists(os.path.join(self.dir.name, "actions.json")))

    def test_not_configured_on_a2(self):
        a = self.make(cfg=make_cfg(self.dir.name, sim=False, server="A2"))
        for action, value in (("sim-on", None), ("sim-rate", 0.12),
                              ("sim-schedule", {"enabled": True, "start": "09:00", "end": "23:00"})):
            r = a.handle("A2", action, None, value)
            self.assertEqual((r["ok"], r["message"]), (False, "simulator is not configured on A2"))
        self.assertEqual(self.sim.calls, [])

    def test_a_failed_call_is_reported_and_recorded(self):
        a = self.make(FakeSim(fail="docker exec exit 1: Error: No such container: mirvo-api-1"))
        r = a.handle("A1", "sim-off", None)
        self.assertEqual((r["ok"], r["message"]),
                         (False, "failed: docker exec exit 1: Error: No such container: mirvo-api-1"))
        self.assertFalse(self.history()[0]["ok"])

    def test_works_while_another_action_holds_the_lock(self):
        a = self.make()
        a.busy.acquire()  # a long backup or deep clean
        try:
            self.assertTrue(a.handle("A1", "sim-off", None)["ok"])
        finally:
            a.busy.release()
        a.sim_lock.acquire()
        try:
            with self.assertRaises(agent.ActionError) as ctx:
                a.handle("A1", "sim-on", None)
            self.assertEqual(ctx.exception.status, 409)
        finally:
            a.sim_lock.release()

    def test_forward_carries_the_value_and_refuses_bad_ones_first(self):
        token_file = os.path.join(self.dir.name, "a2-token")
        with open(token_file, "w") as f:
            f.write("b" * 64)
        sent = []

        def fake_forward(url, token, action, target, timeout, value=None):
            sent.append((action, target, value))
            return {"ok": False, "message": "simulator is not configured on A2", "output": ""}

        a = agent.Agent(make_cfg(self.dir.name, forward={"A2": {"url": "u", "token_file": token_file}}),
                        collect_fn=lambda: None, forward_fn=fake_forward, now=lambda: FIXED_NOW, sim_run=FakeSim())
        r = a.handle("A2", "sim-rate", None, 0.12)
        self.assertEqual((r["ok"], r["message"]), (False, "simulator is not configured on A2"))
        a.handle("A2", "refresh", None)
        self.assertEqual(sent, [("sim-rate", None, 0.12), ("refresh", None, None)])
        with self.assertRaises(agent.ActionError):
            a.handle("A2", "refresh", None, 5)
        self.assertEqual(len(sent), 2)


class HttpValue(unittest.TestCase):
    """The new "value" field through the real HTTP front and through forward() to a second agent."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.sim = FakeSim()
        a = agent.Agent(make_cfg(self.dir.name), run=lambda *x: "", collect_fn=lambda: None, now=lambda: FIXED_NOW,
                        sim_run=self.sim)
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), agent.make_handler(a, TOKEN, "/api/run", ORIGIN))
        self.url = "http://127.0.0.1:%d/api/run" % self.httpd.server_port
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.dir.cleanup()

    def post(self, body):
        req = urllib.request.Request(self.url, data=json.dumps(body).encode(), method="POST", headers={
            "Authorization": "Bearer " + TOKEN, "Origin": ORIGIN, "X-Ops-Request": "1",
            "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read())
            finally:
                e.close()

    def test_value_round_trip_and_refusals(self):
        self.assertEqual(self.post({"server": "A1", "action": "sim-rate", "value": 0.05})[0], 200)
        self.assertEqual(self.sim.knobs["rate"], 0.05)
        self.assertEqual(self.post({"action": "refresh", "value": 1}),
                         (400, {"ok": False, "message": "this action takes no value"}))
        self.assertEqual(self.post({"action": "sim-rate", "value": 3})[0], 400)
        self.assertEqual(self.post({"action": "sim-schedule", "value": {"enabled": True}})[0], 400)
        self.assertEqual(len(self.sim.calls), 2)  # the GET (before) and the PUT of the one good request

    def test_forward_to_a_second_agent_without_a_simulator(self):
        cfg = make_cfg(self.dir.name, sim=False, server="A2")
        a2 = agent.Agent(cfg, collect_fn=lambda: None)
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), agent.make_handler(a2, TOKEN, "/_ops/run", None))
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        url = "http://127.0.0.1:%d/_ops/run" % httpd.server_port
        try:
            r = agent.forward(url, TOKEN, "sim-rate", None, 5, value=0.12)
            bad = agent.forward(url, TOKEN, "refresh", None, 5, value=1)
        finally:
            httpd.shutdown()
            httpd.server_close()
        self.assertEqual((r["ok"], r["message"]), (False, "simulator is not configured on A2"))
        self.assertEqual((bad["ok"], bad["status"]), (False, 400))


class CollectorSection(unittest.TestCase):
    def test_section_with_state_and_schedule(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = make_cfg(d)
            collect.write_atomic(os.path.join(d, simulator.STATE_FILE), {
                "schema": 1, "window": "inside", "schedule": simulator.DEFAULT_SCHEDULE,
                "last_applied": {"at": "x", "paused": False, "local": "09:00"}})
            s = simulator.status_section(cfg, FakeSim(paused=False, rate=0.12))
        self.assertEqual(s["paused"], False)
        self.assertEqual(s["rate"], 0.12)
        self.assertTrue(s["reporting"])
        self.assertEqual(s["limits"], {"min": 0.05, "max": 1.0, "presets": [0.05, 0.12, 0.25]})
        self.assertEqual(s["schedule"], simulator.DEFAULT_SCHEDULE)  # no file yet: the default
        self.assertEqual(s["schedule_state"]["last_applied"]["local"], "09:00")
        self.assertIsNone(s["error"])

    def test_a_failure_is_in_the_section_and_the_collection_goes_on(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = make_cfg(d)
            with open(cfg["simulator"]["schedule_file"], "w") as f:
                f.write("{broken")
            run = lambda args, timeout=25: (_ for _ in ()).throw(RuntimeError(args[1] + " broke"))  # noqa: E731
            data = collect.collect(cfg, run=run, sim_run=FakeSim(fail="docker exec exit 1: no such container"))
            with open(os.path.join(d, "a1.json")) as f:
                on_disk = json.load(f)
        s = on_disk["simulator"]
        self.assertEqual((s["paused"], s["rate"], s["reporting"], s["schedule"]), (None, None, False, None))
        self.assertIn("docker exec exit 1: no such container", s["error"])
        self.assertIn("schedule file", s["error"])
        self.assertFalse([e for e in data["errors"] if e.startswith("simulator")])  # not a collector warning

    def test_not_reporting_and_no_section_without_config(self):
        with tempfile.TemporaryDirectory() as d:
            s = simulator.status_section(make_cfg(d), FakeSim(reporting=False, paused=False))
            self.assertFalse(s["reporting"])
            data = collect.collect(make_cfg(d, sim=False), run=lambda *a, **k: "", sim_run=FakeSim())
        self.assertNotIn("simulator", data)

    def test_the_collector_only_reads(self):
        sim = FakeSim()
        with tempfile.TemporaryDirectory() as d:
            collect.collect(make_cfg(d), run=lambda *a, **k: "", sim_run=sim)
        self.assertEqual(len(sim.calls), 1)
        self.assertFalse([a for a in sim.calls[0] if a.startswith("SIM_PATCH")])  # no patch: a GET


class Schedule(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.cfg = make_cfg(self.dir.name)
        self.sim = FakeSim(paused=False)

    def tearDown(self):
        self.dir.cleanup()

    def save(self, enabled=True, start="09:00", end="23:00"):
        simulator.write_schedule(self.cfg["simulator"]["schedule_file"],
                                 {"enabled": enabled, "start": start, "end": end}, FIXED_NOW)

    def at(self, h, m):
        return sim_schedule.run(self.cfg, run_exec=self.sim, now=ist(h, m))

    def state(self):
        with open(os.path.join(self.dir.name, simulator.STATE_FILE)) as f:
            return json.load(f)

    def test_a_day_with_a_manual_override(self):
        # no schedule file: the default 09:00-23:00 applies; first run at 02:00 pauses once
        ok, msg = self.at(2, 0)
        self.assertTrue(ok)
        self.assertIn("simulator paused", msg)
        self.assertEqual(self.sim.patches, [{"paused": True}])
        self.assertEqual(self.state()["window"], "outside")
        self.assertEqual(self.state()["last_applied"]["local"], "02:00")
        # the owner turns it on by hand at 03:00: the runner leaves it alone until 09:00
        self.sim.knobs["paused"] = False
        for h, m in ((3, 5), (5, 0), (8, 55)):
            self.assertIn("nothing to change", self.at(h, m)[1])
        self.assertEqual(self.sim.patches, [{"paused": True}])
        self.assertFalse(self.sim.knobs["paused"])
        # 09:00: entering the window -> on (already on, harmless); 23:00: leaving -> paused
        self.at(9, 0)
        self.at(12, 0)
        self.at(23, 0)
        self.assertEqual(self.sim.patches, [{"paused": True}, {"paused": False}, {"paused": True}])
        # paused by hand inside the window holds as well
        self.at(9, 0)
        self.sim.knobs["paused"] = True
        self.at(15, 0)
        self.assertTrue(self.sim.knobs["paused"])

    def test_a_window_across_midnight(self):
        self.save(start="22:00", end="06:00")
        self.at(21, 55)
        self.at(22, 0)
        self.at(2, 0)
        self.at(6, 0)
        self.assertEqual(self.sim.patches, [{"paused": True}, {"paused": False}, {"paused": True}])
        self.assertEqual(self.state()["window"], "outside")

    def test_off_changes_nothing_and_a_new_schedule_is_applied_once(self):
        self.save(enabled=False)
        ok, msg = self.at(2, 0)  # (a time zone note may come first where zoneinfo has no data, e.g. Windows)
        self.assertTrue(ok)
        self.assertTrue(msg.endswith("schedule is off, nothing changed"), msg)
        self.assertEqual(self.sim.calls, [])
        self.at(2, 5)
        self.assertEqual(self.sim.calls, [])
        self.save(enabled=True)  # switched on at night: paused at the next pass, then left alone
        self.at(2, 10)
        self.at(2, 15)
        self.assertEqual(self.sim.patches, [{"paused": True}])
        self.save(start="01:00", end="23:00")  # new times: the runner follows them at once
        self.at(2, 20)
        self.assertEqual(self.sim.patches, [{"paused": True}, {"paused": False}])

    def test_a_failed_call_is_retried_at_the_next_pass(self):
        self.sim.fail = "simulator API not reachable: connect ECONNREFUSED"
        ok, msg = self.at(23, 0)
        self.assertFalse(ok)
        self.assertIn("could not pause the simulator", msg)
        self.assertFalse(os.path.exists(os.path.join(self.dir.name, simulator.STATE_FILE)))
        self.sim.fail = None
        self.assertTrue(self.at(23, 5)[0])
        self.assertEqual(self.sim.patches, [{"paused": True}])

    def test_a_broken_schedule_file_changes_nothing(self):
        with open(self.cfg["simulator"]["schedule_file"], "w") as f:
            json.dump({"enabled": True, "start": "25:00", "end": "23:00"}, f)
        ok, msg = self.at(2, 0)
        self.assertFalse(ok)
        self.assertIn("nothing changed", msg)
        self.assertEqual(self.sim.calls, [])

    def test_lock_and_not_configured(self):
        with backup.Lock(os.path.join(self.dir.name, sim_schedule.LOCK_FILE)):
            with self.assertRaises(backup.Busy):
                self.at(2, 0)
        self.assertEqual(self.sim.calls, [])
        self.assertEqual(sim_schedule.run(make_cfg(self.dir.name, sim=False, server="A2"), run_exec=self.sim),
                         (False, "simulator is not configured on A2"))

    def test_time_zone_fallback_gives_the_same_answer(self):
        with mock.patch.dict(sys.modules, {"zoneinfo": None}):
            ok, msg = self.at(23, 0)
        self.assertTrue(msg.startswith("time zone 'Asia/Kolkata' not available (ModuleNotFoundError), using fixed +05:30; "))
        self.assertEqual(self.sim.patches, [{"paused": True}])
        self.assertEqual(self.state()["last_applied"]["local"], "23:00")

    def test_decide_is_pure(self):
        s = {"enabled": True, "start": "09:00", "end": "23:00"}
        local = datetime(2027, 1, 2, 10, 0, tzinfo=simulator.IST)
        self.assertEqual(sim_schedule.decide(s, None, local), ("inside", False))
        self.assertEqual(sim_schedule.decide(s, {"window": "inside", "schedule": s}, local), ("inside", None))
        self.assertEqual(sim_schedule.decide(s, {"window": "outside", "schedule": s}, local), ("inside", False))
        self.assertEqual(sim_schedule.decide(dict(s, enabled=False), None, local), (None, None))


class _FakeMirvo(BaseHTTPRequestHandler):
    seen = []

    def _answer(self, body):
        self.seen.append((self.command, self.path, self.headers.get("X-Ops-Token"), body))
        if self.headers.get("X-Ops-Token") != "t" * 32:
            data, code = {"error": {"code": "UNAUTHENTICATED", "message": "Ops token required"}}, 401
        else:
            knobs = {"paused": False, "rate": 0.25}
            knobs.update(json.loads(body) if body else {})
            data, code = {"knobs": knobs, "status": None}, 200
        out = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_GET(self):
        self._answer(None)

    def do_PUT(self):
        self._answer(self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode())

    def log_message(self, *a):
        pass


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class RealScript(unittest.TestCase):
    """The fixed script itself, run by node against a local stand-in on 127.0.0.1:4290 (what docker exec runs)."""

    @classmethod
    def setUpClass(cls):
        try:
            cls.httpd = HTTPServer(("127.0.0.1", 4290), _FakeMirvo)
        except OSError:
            raise unittest.SkipTest("port 4290 is in use here")
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def node(self, **env):
        e = {k: v for k, v in os.environ.items() if k not in ("OPS_TOKEN", "SIM_PATCH")}
        e.update(env)
        out = subprocess.run(["node", "-e", simulator.SCRIPT], capture_output=True, text=True, timeout=20, env=e)
        self.assertEqual(out.returncode, 0, out.stderr)
        return out.stdout

    def test_get_put_and_errors(self):
        _FakeMirvo.seen.clear()
        cfg = {"container": "c"}
        run = lambda cmd, timeout, **kw: self.node(**kw)  # noqa: E731
        got = simulator.call(cfg, None, lambda c, t: run(c, t, OPS_TOKEN="t" * 32))
        self.assertEqual(got["knobs"], {"paused": False, "rate": 0.25})
        put = simulator.call(cfg, {"rate": 0.12}, lambda c, t: run(c, t, OPS_TOKEN="t" * 32, SIM_PATCH='{"rate":0.12}'))
        self.assertEqual(put["knobs"]["rate"], 0.12)
        self.assertEqual([s[:3] for s in _FakeMirvo.seen], [("GET", "/api/v1/ops/simulator", "t" * 32),
                                                            ("PUT", "/api/v1/ops/simulator", "t" * 32)])
        self.assertEqual(_FakeMirvo.seen[1][3], '{"rate":0.12}')
        with self.assertRaises(simulator.SimError) as ctx:
            simulator.call(cfg, None, lambda c, t: run(c, t, OPS_TOKEN="x" * 32))
        self.assertEqual(str(ctx.exception), "simulator API answered 401: Ops token required")
        with self.assertRaises(simulator.SimError) as ctx:
            simulator.call(cfg, None, lambda c, t: run(c, t))
        self.assertIn("OPS_TOKEN is not set in the container", str(ctx.exception))
        self.assertEqual(len(_FakeMirvo.seen), 3)  # no request at all without a token
        self.assertNotIn("t" * 32, run(None, None, OPS_TOKEN="t" * 32))  # the token is never printed


if __name__ == "__main__":
    unittest.main()
