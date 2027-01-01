"""History tests: one sample per new report, pruning by age, a down site stored as null, missing / corrupt files,
the collector hook, and the size of a full synthetic day.
Run: python -m unittest discover -s deployment/ops-page/test"""

import gzip
import json
import os
import random
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import collect  # noqa: E402
import history  # noqa: E402

T0 = 1_798_783_200  # 2027-01-01 06:00 UTC, seconds


def status(at=T0, **over):
    st = {"schema": 1, "server": "A1", "collected_at_ms": at * 1000, "cpus": 2, "load": [0.3, 0.42, 0.5],
          "memory": {"total_mb": 1000, "available_mb": 588}, "disk": {"used_pct": 20.14},
          "containers": [{"name": "api", "cpu_pct": 1.5}, {"name": "db", "cpu_pct": 0.25}, {"name": "x", "cpu_pct": None}],
          "sites": [{"name": "NeoCBS", "status": 200, "ms": 290, "error": None}]}
    st.update(over)
    return st


class Sample(unittest.TestCase):
    def test_fields(self):
        s = history.sample(status())
        self.assertEqual(s, {"t": T0, "mem": 41.2, "disk": 20.1, "load": 0.42, "cpu": 1.8, "sites": {"NeoCBS": 290}})

    def test_down_site_is_null(self):
        sites = [{"name": "a", "status": None, "ms": 10000, "error": "URLError: timed out"},
                 {"name": "b", "status": 502, "ms": 40, "error": None},
                 {"name": "c", "status": 404, "ms": 40, "error": None},
                 {"name": "d", "status": 301, "ms": 40, "error": None}]
        self.assertEqual(history.sample(status(sites=sites))["sites"], {"a": None, "b": None, "c": None, "d": 40})

    def test_missing_readings_are_left_out(self):
        s = history.sample(status(memory=None, disk=None, load=None, containers=[], sites=[]))
        self.assertEqual(s, {"t": T0, "sites": {}})

    def test_no_report_time(self):
        self.assertIsNone(history.sample({"server": "A1"}))
        self.assertIsNone(history.sample([1, 2]))


class Record(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.cfg = {"status_dir": self.dir, "history": {"servers": {"A1": "a1.json", "A2": "a2.json"}, "keep_hours": 24}}

    def tearDown(self):
        self.tmp.cleanup()

    def put(self, name, data):
        with open(os.path.join(self.dir, name), "w") as f:
            f.write(data if isinstance(data, str) else json.dumps(data))

    def hist(self, server="a1"):
        with open(os.path.join(self.dir, "history-%s.json" % server)) as f:
            return json.load(f)

    def test_appends_only_when_newer(self):
        self.put("a1.json", status())
        history.record(self.cfg, now=T0)
        history.record(self.cfg, now=T0 + 30)  # same report again: nothing new
        self.assertEqual([s["t"] for s in self.hist()["samples"]], [T0])
        self.put("a1.json", status(at=T0 + 60))
        note = history.record(self.cfg, now=T0 + 60)
        self.assertIn("A1 +1 (2)", note)
        self.put("a1.json", status(at=T0 - 60))  # an older report never goes in
        history.record(self.cfg, now=T0 + 90)
        h = self.hist()
        self.assertEqual([s["t"] for s in h["samples"]], [T0, T0 + 60])
        self.assertEqual((h["schema"], h["server"], h["keep_hours"]), (1, "A1", 24))

    def test_prunes_by_age(self):
        old = {"schema": 1, "samples": [{"t": T0 - 25 * 3600}, {"t": T0 - 24 * 3600 + 5}, {"t": T0 - 60}]}
        self.put("history-a1.json", old)
        self.put("a1.json", status())
        history.record(self.cfg, now=T0)
        self.assertEqual([s["t"] for s in self.hist()["samples"]], [T0 - 24 * 3600 + 5, T0 - 60, T0])

    def test_prunes_a_server_that_stopped_reporting(self):
        self.put("history-a2.json", {"schema": 1, "samples": [{"t": T0 - 30 * 3600}, {"t": T0 - 3600}]})
        history.record(self.cfg, now=T0)  # no a2.json at all
        self.assertEqual([s["t"] for s in self.hist("a2")["samples"]], [T0 - 3600])

    def test_missing_and_corrupt_files(self):
        self.put("a2.json", "{not json")
        self.put("history-a1.json", "garbage")
        self.put("a1.json", status())
        history.record(self.cfg, now=T0)  # does not raise
        self.assertEqual(len(self.hist()["samples"]), 1)
        self.assertEqual(self.hist("a2")["samples"], [])
        self.put("history-a1.json", {"schema": 99, "samples": [{"t": T0 - 60}]})  # unknown schema: start again
        self.put("a1.json", status(at=T0 + 60))
        history.record(self.cfg, now=T0 + 60)
        self.assertEqual([s["t"] for s in self.hist()["samples"]], [T0 + 60])

    def test_no_temp_files_left(self):
        self.put("a1.json", status())
        history.record(self.cfg, now=T0)
        self.assertFalse([n for n in os.listdir(self.dir) if n.endswith(".tmp")])

    def test_full_day_size(self):
        rnd = random.Random(1)
        names = ["NeoCBS", "Mirvo food", "Mirvo ride", "Mirvo ops", "Mirvo API"]
        hist = None
        for i in range(24 * 60 + 30):  # a bit more than a day, so pruning runs too
            at = T0 + i * 60
            sites = [{"name": n, "status": 200 if rnd.random() > 0.01 else None, "ms": rnd.randint(80, 2400),
                      "error": None} for n in names]
            st = status(at=at, sites=sites, load=[0, round(rnd.uniform(0, 4), 2), 0],
                        memory={"total_mb": 11925, "available_mb": rnd.randint(3000, 9000)},
                        containers=[{"cpu_pct": rnd.uniform(0, 30)} for _ in range(14)])
            hist, _ = history.update(hist, st, at, 24)
        path = os.path.join(self.dir, "history-a1.json")
        history.write_atomic(path, dict(hist, server="A1"))  # the file exactly as record() writes it
        with open(path, "rb") as f:
            raw = f.read()
        self.assertEqual(len(self.hist()["samples"]), 1441)  # 24 h inclusive at 1 a minute
        print("\n  full day, 5 sites: %d bytes, %d gzipped" % (len(raw), len(gzip.compress(raw))), file=sys.stderr)
        self.assertLess(len(raw), 250_000)


class CollectorHook(unittest.TestCase):
    def test_history_failure_does_not_break_collection(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "config.json")
            with open(path, "w") as f:
                json.dump({"history": {"servers": {}}}, f)
            with mock.patch.object(collect, "collect", return_value={"errors": []}), \
                    mock.patch.object(history, "record", side_effect=RuntimeError("disk full")) as rec, \
                    mock.patch("sys.stderr"):
                self.assertEqual(collect.main(["collect.py", path]), 0)
            rec.assert_called_once()

    def test_no_history_section_no_call(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "config.json")
            with open(path, "w") as f:
                json.dump({}, f)
            with mock.patch.object(collect, "collect", return_value={"errors": []}), \
                    mock.patch.object(history, "record") as rec:
                self.assertEqual(collect.main(["collect.py", path]), 0)
            rec.assert_not_called()


if __name__ == "__main__":
    unittest.main()
