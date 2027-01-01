"""Ops agent tests: only fixed commands, the allow list, token / Origin / header checks, one action at a time,
forwarding to the other server, and the history. Docker is faked; HTTP runs on a local port.
Run: python -m unittest discover -s deployment/ops-page/test"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import agent  # noqa: E402

TOKEN = "a" * 64
ORIGIN = "https://servers.example.test"
FIXED_NOW = datetime(2027, 1, 1, 10, 0, tzinfo=timezone.utc)


def make_cfg(d, **agent_extra):
    return {"server": "A1", "status_dir": d, "output": "a1.json",
            "agent": {"port": 0, "path": "/api/run", "restart_allow": ["web", "api"],
                      "history": os.path.join(d, "actions.json"), **agent_extra}}


class FakeRun:
    def __init__(self, output="", fail=None, gate=None):
        self.calls = []
        self.output = output
        self.fail = fail
        self.gate = gate

    def __call__(self, cmd, timeout):
        self.calls.append(cmd)
        if self.gate:
            self.gate.wait(5)
        if self.fail is not None:
            raise subprocess.CalledProcessError(self.fail, cmd, output="boom")
        return self.output


class Commands(unittest.TestCase):
    def test_every_action_is_a_fixed_docker_command(self):
        allow = {"web"}
        self.assertIsNone(agent.build_command("refresh", None, allow))
        self.assertEqual(agent.build_command("prune-build-cache", None, allow), ["docker", "builder", "prune", "-f"])
        self.assertEqual(agent.build_command("prune-build-cache-all", None, allow),
                         ["docker", "builder", "prune", "-a", "-f"])
        self.assertEqual(agent.build_command("prune-images", None, allow), ["docker", "image", "prune", "-f"])
        self.assertEqual(agent.build_command("restart", "web", allow), ["docker", "restart", "--timeout", "30", "web"])

    def test_image_prune_never_removes_tagged_images(self):
        self.assertNotIn("-a", agent.ACTIONS["prune-images"]["cmd"])
        self.assertNotIn("--all", agent.ACTIONS["prune-images"]["cmd"])

    def test_refusals(self):
        allow = {"web"}
        cases = [
            ("rm", None, 400), ("exec", "web", 400),
            ("restart", None, 400), ("restart", "db", 403), ("restart", "web; rm -rf /", 400),
            ("restart", "-f", 400), ("restart", ["web"], 400), ("prune-images", "web", 400),
        ]
        for action, target, status in cases:
            with self.subTest(action=action, target=target):
                with self.assertRaises(agent.ActionError) as ctx:
                    agent.build_command(action, target, allow)
                self.assertEqual(ctx.exception.status, status)

    def test_summaries(self):
        self.assertEqual(agent.summarize("prune-build-cache", None, "ID x\nTotal:\t1.594GB\n"), "Freed 1.594GB")
        self.assertEqual(agent.summarize("prune-images", None, "Total reclaimed space: 0B\n"), "Freed 0B")
        self.assertEqual(agent.summarize("prune-images", None, ""), "Done")
        self.assertEqual(agent.summarize("restart", "web", "web\n"), "Restarted web")


class Execute(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.collects = []

    def tearDown(self):
        self.dir.cleanup()

    def make(self, run, **kw):
        return agent.Agent(make_cfg(self.dir.name, **kw), run=run,
                           collect_fn=lambda: self.collects.append(1), now=lambda: FIXED_NOW)

    def history(self):
        with open(os.path.join(self.dir.name, "actions.json")) as f:
            return json.load(f)["items"]

    def test_success_runs_the_command_refreshes_status_and_records_it(self):
        run = FakeRun(output="Total:\t2.4GB\n")
        a = self.make(run)
        r = a.handle("A1", "prune-build-cache", None)
        self.assertEqual(run.calls, [["docker", "builder", "prune", "-f"]])
        self.assertTrue(r["ok"])
        self.assertEqual(r["message"], "Freed 2.4GB")
        self.assertEqual(self.collects, [1])
        h = self.history()
        self.assertEqual(h[0]["action"], "prune-build-cache")
        self.assertEqual(h[0]["label"], "Clean build cache")
        self.assertEqual(h[0]["at"], "2027-01-01T10:00:00+00:00")

    def test_refresh_runs_no_command(self):
        run = FakeRun()
        r = self.make(run).handle("A1", "refresh", None)
        self.assertEqual(run.calls, [])
        self.assertEqual(r["message"], "Status updated")
        self.assertEqual(self.collects, [1])

    def test_a_failed_command_is_reported_and_recorded(self):
        r = self.make(FakeRun(fail=1)).handle("A1", "restart", "web")
        self.assertFalse(r["ok"])
        self.assertEqual(r["message"], "failed (exit 1)")
        self.assertFalse(self.history()[0]["ok"])

    def test_a_refused_action_runs_nothing(self):
        run = FakeRun()
        with self.assertRaises(agent.ActionError):
            self.make(run).handle("A1", "restart", "postgres")
        self.assertEqual(run.calls, [])
        self.assertEqual(self.collects, [])

    def test_only_one_action_at_a_time(self):
        gate = threading.Event()
        a = self.make(FakeRun(gate=gate))
        t = threading.Thread(target=a.handle, args=("A1", "prune-images", None))
        t.start()
        try:
            for _ in range(100):
                if a.busy.locked():
                    break
                threading.Event().wait(0.01)
            with self.assertRaises(agent.ActionError) as ctx:
                a.handle("A1", "refresh", None)
            self.assertEqual(ctx.exception.status, 409)
        finally:
            gate.set()
            t.join(5)
        self.assertTrue(a.handle("A1", "refresh", None)["ok"])  # free again

    def test_history_keeps_the_newest_50(self):
        a = self.make(FakeRun())
        for _ in range(55):
            a.handle("A1", "refresh", None)
        self.assertEqual(len(self.history()), 50)

    def test_forward_to_the_other_server(self):
        token_file = os.path.join(self.dir.name, "a2-token")
        with open(token_file, "w") as f:
            f.write("b" * 64)
        sent = []

        def fake_forward(url, token, action, target, timeout):
            sent.append((url, token, action, target))
            return {"ok": True, "message": "Restarted video", "output": "video", "ms": 900}

        a = agent.Agent(make_cfg(self.dir.name, forward={"A2": {"url": "https://a2.test/_ops/run",
                                                                "token_file": token_file}}),
                        run=FakeRun(), collect_fn=lambda: self.collects.append(1), forward_fn=fake_forward,
                        now=lambda: FIXED_NOW)
        r = a.handle("A2", "restart", "video")
        self.assertEqual(sent, [("https://a2.test/_ops/run", "b" * 64, "restart", "video")])
        self.assertTrue(r["ok"])
        self.assertEqual(self.collects, [1])  # pulls A2's fresh status
        self.assertEqual(self.history()[0]["server"], "A2")

    def test_forward_keeps_the_other_servers_refusal_status(self):
        token_file = os.path.join(self.dir.name, "a2-token")
        with open(token_file, "w") as f:
            f.write("b" * 64)
        a = agent.Agent(make_cfg(self.dir.name, forward={"A2": {"url": "u", "token_file": token_file}}),
                        run=FakeRun(), collect_fn=lambda: None,
                        forward_fn=lambda *a_: {"ok": False, "message": "busy", "status": 409})
        r = a.handle("A2", "refresh", None)
        self.assertEqual((r["ok"], r["status"]), (False, 409))

    def test_unknown_server(self):
        with self.assertRaises(agent.ActionError):
            self.make(FakeRun()).handle("A9", "refresh", None)


class HttpApi(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.run = FakeRun(output="Total:\t1GB\n")
        a = agent.Agent(make_cfg(self.dir.name), run=self.run, collect_fn=lambda: None, now=lambda: FIXED_NOW)
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), agent.make_handler(a, TOKEN, "/api/run", ORIGIN))
        self.url = "http://127.0.0.1:%d/api/run" % self.httpd.server_port
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.dir.cleanup()

    def post(self, body, headers=None, url=None, method="POST"):
        h = {"Authorization": "Bearer " + TOKEN, "Origin": ORIGIN, "X-Ops-Request": "1",
             "Content-Type": "application/json"}
        h.update(headers or {})
        h = {k: v for k, v in h.items() if v is not None}
        data = json.dumps(body).encode() if body is not None and method == "POST" else None
        req = urllib.request.Request(url or self.url, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read())
            finally:
                e.close()

    def test_a_good_request_runs_the_action(self):
        status, data = self.post({"server": "A1", "action": "prune-build-cache"})
        self.assertEqual(status, 200)
        self.assertEqual(data["message"], "Freed 1GB")
        self.assertEqual(self.run.calls, [["docker", "builder", "prune", "-f"]])

    def test_checks_that_refuse_before_anything_runs(self):
        body = {"server": "A1", "action": "prune-images"}
        cases = [
            ("no token", {"Authorization": None}, 401),
            ("wrong token", {"Authorization": "Bearer " + "x" * 64}, 401),
            ("other site", {"Origin": "https://evil.test"}, 403),
            ("no origin", {"Origin": None}, 403),
            ("no custom header", {"X-Ops-Request": None}, 403),
            ("form post", {"Content-Type": "application/x-www-form-urlencoded"}, 415),
        ]
        for name, headers, status in cases:
            with self.subTest(name):
                self.assertEqual(self.post(body, headers)[0], status)
        self.assertEqual(self.run.calls, [])

    def test_wrong_path_and_get_are_refused(self):
        self.assertEqual(self.post({"action": "refresh"}, url=self.url.replace("/api/run", "/api/other"))[0], 404)
        self.assertEqual(self.post(None, method="GET")[0], 405)

    def test_bad_bodies(self):
        self.assertEqual(self.post(["refresh"])[0], 400)
        self.assertEqual(self.post({"action": 5})[0], 400)
        self.assertEqual(self.post({"action": "restart", "target": "db"}), (403, {
            "ok": False, "message": "this container is not on the restart list"}))
        self.assertEqual(self.run.calls, [])

    def test_a_failed_action_answers_500_with_the_reason(self):
        self.run.fail = 125
        status, data = self.post({"action": "restart", "target": "web"})
        self.assertEqual((status, data["message"]), (500, "failed (exit 125)"))


class ForwardClient(unittest.TestCase):
    """forward() against a real local agent, the way the A1 talks to the A2."""

    def test_round_trip_and_refusal(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = make_cfg(d)
            cfg["server"] = "A2"
            a2 = agent.Agent(cfg, run=FakeRun(output="web\n"), collect_fn=lambda: None)
            httpd = ThreadingHTTPServer(("127.0.0.1", 0), agent.make_handler(a2, TOKEN, "/_ops/run", None))
            threading.Thread(target=httpd.serve_forever, daemon=True).start()
            url = "http://127.0.0.1:%d/_ops/run" % httpd.server_port
            try:
                ok = agent.forward(url, TOKEN, "restart", "web", 5)
                refused = agent.forward(url, TOKEN, "restart", "db", 5)
                bad_token = agent.forward(url, "z" * 64, "refresh", None, 5)
            finally:
                httpd.shutdown()
                httpd.server_close()
        self.assertEqual((ok["ok"], ok["message"]), (True, "Restarted web"))
        self.assertEqual((refused["ok"], refused["status"]), (False, 403))
        self.assertEqual(bad_token["status"], 401)


if __name__ == "__main__":
    unittest.main()
