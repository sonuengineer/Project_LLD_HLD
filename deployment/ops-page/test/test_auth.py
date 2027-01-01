"""Login tests: password hash, session cookie (forged, tampered, expired), rate limit, safe redirects, and the
/auth/* routes of the agent as Caddy calls them. Run: python -m unittest discover -s deployment/ops-page/test"""

import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import agent  # noqa: E402
import auth  # noqa: E402

TOKEN = "a" * 64
ORIGIN = "https://servers.example.test"
PASSWORD = "correct-horse-battery"


class Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class Passwords(unittest.TestCase):
    def test_hash_and_verify(self):
        rec = auth.hash_password(PASSWORD)
        self.assertTrue(auth.verify_password(PASSWORD, rec))
        self.assertFalse(auth.verify_password(PASSWORD + "x", rec))
        self.assertNotIn(PASSWORD, json.dumps(rec))
        self.assertNotEqual(auth.hash_password(PASSWORD)["salt"], rec["salt"])


class SessionTokens(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.s = auth.Sessions(b"k" * 64, self.clock)

    def test_round_trip(self):
        self.assertEqual(self.s.check(self.s.issue("sonuengineer", 60)), "sonuengineer")

    def test_expired(self):
        t = self.s.issue("sonuengineer", 60)
        self.clock.t += 60
        self.assertIsNone(self.s.check(t))

    def test_tampered_payload_or_other_secret(self):
        t = self.s.issue("sonuengineer", 60)
        payload, sig = t.split(".")
        forged = auth._b64(json.dumps({"u": "sonuengineer", "exp": 9_999_999_999}).encode())
        self.assertIsNone(self.s.check(forged + "." + sig))
        self.assertIsNone(auth.Sessions(b"z" * 64, self.clock).check(t))
        for junk in ["", "abc", "a.b.c", payload + ".", "." + sig, None]:
            self.assertIsNone(self.s.check(junk))

    def test_short_secret_refused(self):
        with self.assertRaises(ValueError):
            auth.Sessions(b"short")


class RateLimit(unittest.TestCase):
    def test_five_wrong_tries_per_ip_then_wait_15_minutes(self):
        clock = Clock()
        lim = auth.Limiter(clock=clock)
        for _ in range(4):
            lim.fail("1.1.1.1")
        self.assertEqual(lim.wait_seconds("1.1.1.1"), 0)
        lim.fail("1.1.1.1")
        self.assertGreater(lim.wait_seconds("1.1.1.1"), 800)
        self.assertEqual(lim.wait_seconds("2.2.2.2"), 0)  # other IPs still fine
        clock.t += 901
        self.assertEqual(lim.wait_seconds("1.1.1.1"), 0)

    def test_success_clears_the_ip(self):
        lim = auth.Limiter(clock=Clock())
        for _ in range(4):
            lim.fail("1.1.1.1")
        lim.success("1.1.1.1")
        lim.fail("1.1.1.1")
        self.assertEqual(lim.wait_seconds("1.1.1.1"), 0)

    def test_many_ips_together_hit_the_total_limit(self):
        lim = auth.Limiter(clock=Clock())
        for i in range(30):
            lim.fail("10.0.0.%d" % i)
        self.assertGreater(lim.wait_seconds("9.9.9.9"), 0)


class Next(unittest.TestCase):
    def test_only_local_paths(self):
        self.assertEqual(auth.safe_next("/#card-A2"), "/#card-A2")
        self.assertEqual(auth.safe_next("/status/a1.json"), "/status/a1.json")
        for bad in ["https://evil.test/", "//evil.test", "/\\evil.test", "javascript:alert(1)", "",
                    None, 5, "/login", "/login?next=/", "/auth/check", "/x\r\nSet-Cookie: a=b"]:
            with self.subTest(bad=bad):
                self.assertEqual(auth.safe_next(bad), "/")


def make_auth(d, clock):
    users = os.path.join(d, "login.json")
    secret = os.path.join(d, "secret")
    with open(users, "w") as f:
        json.dump({"users": [{"username": "sonuengineer", "password": auth.hash_password(PASSWORD)}]}, f)
    with open(secret, "w") as f:
        f.write("s" * 64)
    return auth.Auth({"users_file": users, "secret_file": secret}, clock=clock)


class AuthLogin(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.clock = Clock()
        self.a = make_auth(self.dir.name, self.clock)

    def tearDown(self):
        self.dir.cleanup()

    def test_good_login_gives_a_session(self):
        status, body, token, max_age = self.a.login("sonuengineer", PASSWORD, "1.1.1.1", False)
        self.assertEqual((status, body["ok"], max_age), (200, True, auth.SESSION_SECONDS))
        self.assertEqual(self.a.user_from_cookie_header("x=1; ops_session=" + token), "sonuengineer")

    def test_remember_me_lasts_30_days(self):
        _, _, token, max_age = self.a.login("sonuengineer", PASSWORD, "1.1.1.1", True)
        self.assertEqual(max_age, 30 * 24 * 3600)
        self.clock.t += 29 * 24 * 3600
        self.assertEqual(self.a.user_from_cookie_header("ops_session=" + token), "sonuengineer")

    def test_wrong_password_and_unknown_user_look_the_same(self):
        r1 = self.a.login("sonuengineer", "nope", "1.1.1.1", False)
        r2 = self.a.login("someone", PASSWORD, "1.1.1.2", False)
        self.assertEqual(r1[:3], r2[:3])
        self.assertEqual(r1[0], 401)
        self.assertIsNone(r1[2])

    def test_locked_after_five_even_with_the_right_password(self):
        for _ in range(5):
            self.a.login("sonuengineer", "nope", "1.1.1.1", False)
        status, body, token, _ = self.a.login("sonuengineer", PASSWORD, "1.1.1.1", False)
        self.assertEqual((status, token), (429, None))
        self.assertIn("Try again in 15 min", body["message"])

    def test_bad_cookie_headers(self):
        for h in [None, "", "ops_session=", "ops_session=abc.def", "garbage;;;=="]:
            self.assertIsNone(self.a.user_from_cookie_header(h))

    def test_cookie_flags(self):
        c = auth.set_cookie("t", 60)
        for part in ["ops_session=t", "Path=/", "Max-Age=60", "HttpOnly", "Secure", "SameSite=Strict"]:
            self.assertIn(part, c)
        self.assertIn("Max-Age=0", auth.clear_cookie())


class ChangePassword(unittest.TestCase):
    NEW = "a-brand-new-secret-phrase"

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.clock = Clock()
        self.a = make_auth(self.dir.name, self.clock)
        _, _, token, _ = self.a.login("sonuengineer", PASSWORD, "1.1.1.1", True)
        self.cookie = "ops_session=" + token

    def tearDown(self):
        self.dir.cleanup()

    def test_change_then_only_the_new_password_works_and_other_sessions_end(self):
        _, _, other_device, _ = self.a.login("sonuengineer", PASSWORD, "2.2.2.2", False)
        self.clock.t += 3600
        status, body, token, max_age = self.a.change_password(self.cookie, PASSWORD, self.NEW, "1.1.1.1")
        self.assertEqual(status, 200, body)
        self.assertEqual(max_age, 30 * 24 * 3600 - 3600)  # this device keeps the time it had left
        self.assertEqual(self.a.user_from_cookie_header("ops_session=" + token), "sonuengineer")
        self.assertIsNone(self.a.user_from_cookie_header(self.cookie))
        self.assertIsNone(self.a.user_from_cookie_header("ops_session=" + other_device))
        self.assertEqual(self.a.login("sonuengineer", PASSWORD, "3.3.3.3", False)[0], 401)
        self.assertEqual(self.a.login("sonuengineer", self.NEW, "3.3.3.3", False)[0], 200)
        # survives a restart: a new Auth reads the files
        again = auth.Auth({"users_file": self.a.users_file, "secret_file": self.a.secret_file}, clock=self.clock)
        self.assertEqual(again.login("sonuengineer", self.NEW, "4.4.4.4", False)[0], 200)
        self.assertEqual(again.user_from_cookie_header("ops_session=" + token), "sonuengineer")
        with open(self.a.users_file) as f:
            self.assertNotIn(self.NEW, f.read())

    def test_refusals_change_nothing(self):
        cases = [
            (None, PASSWORD, self.NEW, 401),  # not signed in
            (self.cookie, "wrong", self.NEW, 401),
            (self.cookie, PASSWORD, "short", 400),
            (self.cookie, PASSWORD, PASSWORD, 400),
            (self.cookie, PASSWORD, "my-SonuEngineer-phrase", 400),
            (self.cookie, PASSWORD, 12345678901234, 400),
        ]
        for cookie, cur, new, status in cases:
            with self.subTest(new=new, cur=cur):
                self.assertEqual(self.a.change_password(cookie, cur, new, "1.1.1.9")[0], status)
        self.assertEqual(self.a.user_from_cookie_header(self.cookie), "sonuengineer")
        self.assertEqual(self.a.login("sonuengineer", PASSWORD, "5.5.5.5", False)[0], 200)

    def test_wrong_current_password_counts_toward_the_lock(self):
        for _ in range(5):
            self.a.change_password(self.cookie, "wrong", self.NEW, "6.6.6.6")
        self.assertEqual(self.a.change_password(self.cookie, PASSWORD, self.NEW, "6.6.6.6")[0], 429)


class AuthRoutes(unittest.TestCase):
    """The agent's /auth/* routes, called the way Caddy calls them."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.a = make_auth(self.dir.name, Clock(__import__("time").time()))
        cfg = {"server": "A1", "status_dir": self.dir.name, "output": "a1.json",
               "agent": {"port": 0, "path": "/api/run", "restart_allow": []}}
        ag = agent.Agent(cfg, run=lambda c, t: "", collect_fn=lambda: None)
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), agent.make_handler(ag, TOKEN, "/api/run", ORIGIN, self.a))
        self.base = "http://127.0.0.1:%d" % self.httpd.server_port
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.dir.cleanup()

    def call(self, method, path, body=None, headers=None):
        h = {"Authorization": "Bearer " + TOKEN}
        if method == "POST":
            h.update({"Origin": ORIGIN, "X-Ops-Request": "1", "Content-Type": "application/json"})
        h.update(headers or {})
        h = {k: v for k, v in h.items() if v is not None}
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a, **k):
                return None

        opener = urllib.request.build_opener(NoRedirect)
        try:
            with opener.open(req, timeout=10) as resp:
                return resp.status, dict(resp.headers), json.loads(resp.read())
        except urllib.error.HTTPError as e:
            try:
                return e.code, dict(e.headers), json.loads(e.read())
            finally:
                e.close()

    def login(self, password=PASSWORD, **extra):
        return self.call("POST", "/auth/login", {"username": "sonuengineer", "password": password, **extra},
                         {"X-Forwarded-For": "203.0.113.7"})

    def test_login_sets_the_cookie_and_check_lets_it_through(self):
        status, headers, body = self.login(next="/#card-A2")
        self.assertEqual((status, body["next"]), (200, "/#card-A2"))
        cookie = headers["Set-Cookie"].split(";")[0]
        status, headers, _ = self.call("GET", "/auth/check", headers={"Cookie": cookie, "X-Forwarded-Uri": "/"})
        self.assertEqual((status, headers.get("X-Ops-User")), (200, "sonuengineer"))

    def test_login_next_to_another_site_is_replaced(self):
        self.assertEqual(self.login(next="https://evil.test/")[2]["next"], "/")

    def test_wrong_password(self):
        status, headers, body = self.login("nope")
        self.assertEqual(status, 401)
        self.assertNotIn("Set-Cookie", headers)

    def test_no_cookie_page_redirects_to_login_and_data_gets_401(self):
        status, headers, _ = self.call("GET", "/auth/check", headers={"X-Forwarded-Uri": "/"})
        self.assertEqual((status, headers["Location"]), (302, "/login"))
        status, headers, _ = self.call("GET", "/auth/check", headers={"X-Forwarded-Uri": "/#card-A2"})
        self.assertEqual(headers["Location"], "/login?next=%2F%23card-A2")
        for uri in ["/status/a1.json", "/api/run"]:
            self.assertEqual(self.call("GET", "/auth/check", headers={"X-Forwarded-Uri": uri})[0], 401)

    def test_login_needs_the_page_origin_and_the_agent_token(self):
        self.assertEqual(self.call("POST", "/auth/login", {"username": "sonuengineer", "password": PASSWORD},
                                   {"Origin": "https://evil.test"})[0], 403)
        self.assertEqual(self.call("POST", "/auth/login", {"username": "sonuengineer", "password": PASSWORD},
                                   {"Authorization": None})[0], 401)
        self.assertEqual(self.call("GET", "/auth/check", headers={"Authorization": None})[0], 401)

    def test_change_password_route(self):
        cookie = self.login()[1]["Set-Cookie"].split(";")[0]
        status, headers, body = self.call("POST", "/auth/password",
                                          {"current": PASSWORD, "new": "another-long-phrase"},
                                          {"Cookie": cookie, "X-Forwarded-For": "203.0.113.7"})
        self.assertEqual(status, 200, body)
        new_cookie = headers["Set-Cookie"].split(";")[0]
        self.assertNotEqual(new_cookie, cookie)
        self.assertEqual(self.call("GET", "/auth/check", headers={"Cookie": cookie, "X-Forwarded-Uri": "/"})[0], 302)
        self.assertEqual(self.call("GET", "/auth/check", headers={"Cookie": new_cookie})[0], 200)
        self.assertEqual(self.call("POST", "/auth/password", {"current": "x", "new": "y" * 20},
                                   {"Cookie": new_cookie, "Origin": "https://evil.test"})[0], 403)

    def test_logout_clears_the_cookie(self):
        status, headers, _ = self.call("POST", "/auth/logout", {})
        self.assertEqual(status, 200)
        self.assertIn("Max-Age=0", headers["Set-Cookie"])

    def test_rate_limit_uses_the_forwarded_client_ip(self):
        for _ in range(5):
            self.login("nope")
        self.assertEqual(self.login()[0], 429)
        other = self.call("POST", "/auth/login", {"username": "sonuengineer", "password": PASSWORD},
                          {"X-Forwarded-For": "198.51.100.1"})
        self.assertEqual(other[0], 200)


class CommandLine(unittest.TestCase):
    def test_set_password_and_new_secret(self):
        import io
        from unittest import mock
        with tempfile.TemporaryDirectory() as d:
            users = os.path.join(d, "login.json")
            with mock.patch("sys.stdin", io.StringIO(PASSWORD + "\n")):
                self.assertEqual(auth.main(["auth.py", "set-password", users, "sonuengineer"]), 0)
            with mock.patch("sys.stdin", io.StringIO("short\n")):
                self.assertEqual(auth.main(["auth.py", "set-password", users, "x"]), 1)
            self.assertEqual(auth.main(["auth.py", "new-secret", os.path.join(d, "secret")]), 0)
            with open(users) as f:
                data = json.load(f)
            self.assertEqual([u["username"] for u in data["users"]], ["sonuengineer"])
            self.assertTrue(auth.verify_password(PASSWORD, data["users"][0]["password"]))
            with open(os.path.join(d, "secret")) as f:
                self.assertEqual(len(f.read()), 64)


if __name__ == "__main__":
    unittest.main()
