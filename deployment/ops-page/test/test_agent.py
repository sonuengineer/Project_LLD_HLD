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
from datetime import datetime, timedelta, timezone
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
        a = agent.Agent(make_cfg(self.dir.name), run=self.run, collect_fn=lambda: None, now=lambda: FIXED_NOW,
                        logs_run=self.run)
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

    def test_logs_come_back_in_the_answer(self):
        self.run.output = "Total:\t1GB\n"
        status, data = self.post({"action": "logs", "target": "web"})
        self.assertEqual(status, 200)
        self.assertEqual((data["ok"], data["message"]), (True, "1 line"))
        self.assertIn("output", data)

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


    def test_a_full_log_travels_through_the_forward(self):
        # 64 KB of non-ASCII text is about 380 KB of JSON (\\uXXXX escapes): more than the old 100 KB read
        line = "2027-01-01T10:00:00.000000000Z " + "\u00e9" * 600
        big = "\n".join([line] * 200)
        with tempfile.TemporaryDirectory() as d:
            cfg = make_cfg(d)
            cfg["server"] = "A2"
            a2 = agent.Agent(cfg, run=FakeRun(), logs_run=FakeRun(output=big), collect_fn=lambda: None)
            httpd = ThreadingHTTPServer(("127.0.0.1", 0), agent.make_handler(a2, TOKEN, "/_ops/run", None))
            threading.Thread(target=httpd.serve_forever, daemon=True).start()
            url = "http://127.0.0.1:%d/_ops/run" % httpd.server_port
            try:
                r = agent.forward(url, TOKEN, "logs", "web", 5)
            finally:
                httpd.shutdown()
                httpd.server_close()
        self.assertTrue(r["ok"])
        self.assertLessEqual(len(r["output"]), agent.LOGS_MAX)
        self.assertGreater(len(r["output"]), agent.LOGS_MAX - len(line) - 2)
        self.assertEqual(r["output"].splitlines()[-1], line)


SECRET_LOG = "\n".join([
    "2027-01-01T10:00:00.000000001Z GET /api/orders 200 Authorization: Bearer abcDEF123456789xyz",
    "2027-01-01T10:00:00.000000002Z connecting to postgres://app:s3cr3t-pw@db:5432/app",
    '2027-01-01T10:00:00.000000003Z config {"password": "my secret pass", "api_key": "k-123", "retries": 3}',
    "2027-01-01T10:00:00.000000004Z PGPASSWORD=hunter2 DB_TOKEN=tok123 user=bob",
])


class Redaction(unittest.TestCase):
    def test_the_usual_secret_shapes_are_replaced(self):
        out = agent.redact(SECRET_LOG)
        for secret in ["abcDEF123456789xyz", "s3cr3t-pw", "my secret pass", "k-123", "hunter2", "tok123"]:
            self.assertNotIn(secret, out)
        self.assertIn("GET /api/orders 200 Authorization: Bearer [REDACTED]", out)
        self.assertIn("postgres://[REDACTED]@db:5432/app", out)
        self.assertIn('"password": "[REDACTED]", "api_key": "[REDACTED]", "retries": 3', out)
        self.assertIn("PGPASSWORD=[REDACTED] DB_TOKEN=[REDACTED] user=bob", out)

    def test_more_shapes(self):
        cases = [
            ("Basic dXNlcjpwYXNz", "Basic [REDACTED]"),
            ("login ok, jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEFghi_123 issued",
             "login ok, jwt [REDACTED] issued"),
            ("key 0123456789abcdef0123456789abcdef", "key [REDACTED]"),
            ("aws AKIAabcdefGHIJKLmnop1234567890QRSTuv end", "aws [REDACTED] end"),
            ("Set-Cookie: ops_session=abc.def; HttpOnly; Secure", "Set-Cookie: [REDACTED]"),
            ("{'client_secret': 'a b c'}", "{'client_secret': '[REDACTED]'}"),
            ("X-Api-Key: zzz9", "X-Api-Key: [REDACTED]"),
            ("authorization=Token abc123", "authorization=Token [REDACTED]"),
            ("\x1b[32mstarted\x1b[0m\x07", "started"),  # colours and control characters go
        ]
        for text, want in cases:
            with self.subTest(text):
                self.assertEqual(agent.redact(text), want)

    def test_ordinary_lines_stay_readable(self):
        keep = [
            "2027-01-01T10:00:00.000000000Z GET /api/v1/health 200 3ms",
            "request 550e8400-e29b-41d4-a716-446655440000 done",  # a UUID is not a secret
            "basic setup done, token validation failed for user 42",
            "loading /usr/lib/python3/dist-packages/someLongModuleName123/__init__.py",
            "tab\tseparated",
            "",
        ]
        for line in keep:
            with self.subTest(line):
                self.assertEqual(agent.redact(line), line)

    def test_redacting_twice_changes_nothing(self):
        once = agent.redact(SECRET_LOG)
        self.assertEqual(agent.redact(once), once)
        self.assertEqual(agent.redact(None), "")

    def test_cap_keeps_the_newest_whole_lines(self):
        text = "\n".join("line %03d %s" % (i, "x" * 90) for i in range(100))  # 100 x 99 chars
        out = agent.cap_logs(text, limit=1000)
        self.assertEqual(out.splitlines()[-1], text.splitlines()[-1])
        self.assertLessEqual(len(out), 1000)
        self.assertTrue(out.startswith("line 09"))  # 10 whole lines, oldest dropped
        self.assertEqual(agent.cap_logs("a" * 50, line_max=10), "a" * 10 + " ... [line cut]")

    def test_redaction_runs_before_the_cut(self):
        token = "Bearer " + "A1b2C3d4" * 8
        out = agent.prepare_logs("x" * 30 + " " + token)
        self.assertNotIn("A1b2C3d4", out)
        out = agent.cap_logs(agent.redact("x" * 3990 + " " + token), line_max=4000)
        self.assertNotIn("A1b2", out)

    def test_run_logs_merges_stdout_and_stderr_by_timestamp(self):
        code = ("import sys; print('2027-01-01T10:00:00.000000001Z out one'); "
                "print('2027-01-01T10:00:00.000000002Z err two', file=sys.stderr); "
                "print('2027-01-01T10:00:00.000000003Z out three'); sys.stdout.flush(); "
                "sys.stdout.buffer.write(b'2027-01-01T10:00:00.000000004Z bad \\xff byte\\n')")
        text = agent.run_logs([sys.executable, "-c", code], 15)
        self.assertEqual([ln.split(" ", 1)[1] for ln in text.splitlines()],
                         ["out one", "err two", "out three", "bad \ufffd byte"])
        with self.assertRaises(subprocess.CalledProcessError) as ctx:
            agent.run_logs([sys.executable, "-c", "import sys; print('Error: No such container: x', "
                                                  "file=sys.stderr); sys.exit(1)"], 15)
        self.assertEqual(ctx.exception.output, "Error: No such container: x")


class Logs(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.collects = []
        self.clock = [FIXED_NOW]

    def tearDown(self):
        self.dir.cleanup()

    def make(self, logs_run, run=None, **kw):
        return agent.Agent(make_cfg(self.dir.name, **kw), run=run or FakeRun(), logs_run=logs_run,
                           collect_fn=lambda: self.collects.append(1), now=lambda: self.clock[0])

    def history(self):
        with open(os.path.join(self.dir.name, "actions.json")) as f:
            return json.load(f)["items"]

    def test_command_and_allow_list(self):
        self.assertEqual(agent.build_command("logs", "web", {"web"}),
                         ["docker", "logs", "--tail", "100", "--timestamps", "web"])
        for target, status in [("db", 403), (None, 400), ("-f", 400), ("web --follow", 400)]:
            with self.subTest(target):
                with self.assertRaises(agent.ActionError) as ctx:
                    agent.build_command("logs", target, {"web"})
                self.assertEqual(ctx.exception.status, status)

    def test_logs_are_redacted_returned_and_never_stored(self):
        lr = FakeRun(output=SECRET_LOG)
        r = self.make(lr).handle("A1", "logs", "web")
        self.assertEqual(lr.calls, [["docker", "logs", "--tail", "100", "--timestamps", "web"]])
        self.assertTrue(r["ok"])
        self.assertEqual(r["message"], "4 lines")
        self.assertIn("Bearer [REDACTED]", r["output"])
        self.assertNotIn("hunter2", r["output"])
        self.assertEqual(self.collects, [])  # read-only: no collector run
        with open(os.path.join(self.dir.name, "actions.json")) as f:
            raw = f.read()
        for piece in ["GET /api/orders", "REDACTED", "postgres://", "hunter2"]:
            self.assertNotIn(piece, raw)
        h = self.history()[0]
        self.assertEqual((h["action"], h["label"], h["target"], h["message"]), ("logs", "View logs", "web", "4 lines"))
        self.assertNotIn("output", h)

    def test_a_failed_docker_logs_is_reported_redacted(self):
        def broken(cmd, timeout):
            raise subprocess.CalledProcessError(1, cmd, output="Error: token=abc123 rejected")
        r = self.make(broken).handle("A1", "logs", "web")
        self.assertEqual((r["ok"], r["message"], r["output"]), (False, "failed (exit 1)", "Error: token=[REDACTED] rejected"))

        def slow(cmd, timeout):
            raise subprocess.TimeoutExpired(cmd, timeout)
        self.assertEqual(self.make(slow).handle("A1", "logs", "web")["message"], "timed out")

    def test_logs_work_while_another_action_runs(self):
        gate = threading.Event()
        a = self.make(FakeRun(output="x"), run=FakeRun(gate=gate))
        t = threading.Thread(target=a.handle, args=("A1", "prune-images", None))
        t.start()
        try:
            for _ in range(100):
                if a.busy.locked():
                    break
                threading.Event().wait(0.01)
            self.assertTrue(a.busy.locked())
            self.assertTrue(a.handle("A1", "logs", "web")["ok"])
            with self.assertRaises(agent.ActionError):  # the one-action rule still holds for the rest
                a.handle("A1", "refresh", None)
        finally:
            gate.set()
            t.join(5)

    def test_at_most_two_log_views_at_once(self):
        gate = threading.Event()
        a = self.make(FakeRun(output="x", gate=gate))
        threads = [threading.Thread(target=a.handle, args=("A1", "logs", "web")) for _ in range(agent.LOGS_PARALLEL)]
        for t in threads:
            t.start()
        try:
            for _ in range(200):
                if len(a.logs_run.calls) == agent.LOGS_PARALLEL:
                    break
                threading.Event().wait(0.01)
            with self.assertRaises(agent.ActionError) as ctx:
                a.handle("A1", "logs", "api")
            self.assertEqual(ctx.exception.status, 409)
        finally:
            gate.set()
            for t in threads:
                t.join(5)
        self.assertTrue(a.handle("A1", "logs", "api")["ok"])

    def test_viewing_again_soon_updates_one_history_entry(self):
        a = self.make(FakeRun(output="a\nb"))
        a.handle("A1", "refresh", None)
        a.handle("A1", "logs", "web")
        self.clock[0] = FIXED_NOW + timedelta(minutes=3)
        a.handle("A1", "logs", "web")
        a.handle("A1", "logs", "web")
        h = self.history()
        self.assertEqual([x["action"] for x in h], ["logs", "refresh"])
        self.assertEqual((h[0]["views"], h[0]["message"]), (3, "2 lines (viewed 3 times)"))
        a.handle("A1", "logs", "api")  # another container: its own entry
        self.clock[0] = FIXED_NOW + timedelta(minutes=30)
        a.handle("A1", "logs", "api")  # much later: its own entry
        self.assertEqual([(x["action"], x["target"]) for x in self.history()],
                         [("logs", "api"), ("logs", "api"), ("logs", "web"), ("refresh", None)])

    def test_forwarded_logs_are_redacted_again_and_not_collected(self):
        token_file = os.path.join(self.dir.name, "a2-token")
        with open(token_file, "w") as f:
            f.write("b" * 64)
        sent = []

        def fake_forward(url, token, action, target, timeout):
            sent.append((action, target, timeout))
            return {"ok": True, "message": "4 lines", "output": SECRET_LOG, "ms": 300}  # as an old agent would

        a = agent.Agent(make_cfg(self.dir.name, forward={"A2": {"url": "u", "token_file": token_file}}),
                        run=FakeRun(), collect_fn=lambda: self.collects.append(1), forward_fn=fake_forward,
                        now=lambda: FIXED_NOW)
        r = a.handle("A2", "logs", "video-vault")
        self.assertEqual(sent, [("logs", "video-vault", 45)])
        self.assertNotIn("hunter2", r["output"])
        self.assertEqual(len(r["output"].splitlines()), 4)  # not cut to the 1500-character tail of other actions
        self.assertEqual(self.collects, [])
        self.assertEqual(self.history()[0]["server"], "A2")
        self.assertNotIn("output", self.history()[0])


if __name__ == "__main__":
    unittest.main()
