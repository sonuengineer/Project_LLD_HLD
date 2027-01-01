"""Collector tests: parsing, section isolation, site checks and the pull, with fake Docker output and a local
HTTP server. Run: python -m unittest discover -s deployment/ops-page/test"""

import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import collect  # noqa: E402

PS = "\n".join([
    json.dumps({"Names": "api", "Image": "app:1", "State": "running", "Status": "Up 2 hours (healthy)"}),
    json.dumps({"Names": "db", "Image": "postgres:17", "State": "running", "Status": "Up 3 days (unhealthy)"}),
    json.dumps({"Names": "old", "Image": "x:1", "State": "exited", "Status": "Exited (1) 2 days ago"}),
])
INSPECT = "/api|0|2027-01-01T04:00:00.1Z\n/db|3|2026-12-29T10:00:00Z\n/old|0|2026-12-30T00:00:00Z\n"
STATS = "\n".join([
    json.dumps({"Name": "api", "CPUPerc": "1.50%", "MemUsage": "100MiB / 1GiB", "MemPerc": "9.77%"}),
    json.dumps({"Name": "db", "CPUPerc": "0.10%", "MemUsage": "300MiB / 320MiB", "MemPerc": "93.75%"}),
])
DF = "\n".join([
    json.dumps({"Type": "Images", "TotalCount": "7", "Active": "4", "Size": "13.59GB", "Reclaimable": "3.229MB (0%)"}),
    json.dumps({"Type": "Build Cache", "TotalCount": "38", "Active": "0", "Size": "1.594GB", "Reclaimable": "0B"}),
])
PSQL = "mirvo|553000000\npostgres|7500000\n"


def fake_run(outputs, fail=()):
    calls = []

    def run(args, timeout=25):
        calls.append(args)
        key = args[1] if args[1] != "system" else "df"
        if key in fail:
            raise RuntimeError(key + " broke")
        return outputs[key]

    run.calls = calls
    return run


DOCKER = {"ps": PS, "inspect": INSPECT, "stats": STATS, "df": DF, "exec": PSQL}


class Parsing(unittest.TestCase):
    def test_sizes(self):
        self.assertEqual(collect.parse_size("2.466GB"), 2_466_000_000)
        self.assertEqual(collect.parse_size("320MiB"), 320 * 1024**2)
        self.assertEqual(collect.parse_size("0B"), 0)
        self.assertEqual(collect.parse_size("12kB"), 12_000)
        self.assertIsNone(collect.parse_size("N/A"))
        self.assertIsNone(collect.parse_size(None))

    def test_exit_code(self):
        self.assertEqual(collect.parse_exit_code("Exited (0) 47 hours ago"), 0)
        self.assertEqual(collect.parse_exit_code("Exited (137) 2 days ago"), 137)
        self.assertIsNone(collect.parse_exit_code("Up 2 hours (healthy)"))

    def test_pct(self):
        self.assertEqual(collect.parse_pct("93.75%"), 93.75)
        self.assertIsNone(collect.parse_pct("--"))

    def test_health(self):
        self.assertEqual(collect.parse_health("Up 2 hours (healthy)"), "healthy")
        self.assertEqual(collect.parse_health("Up 1 second (health: starting)"), "starting")
        self.assertEqual(collect.parse_health("Up 3 days (unhealthy)"), "unhealthy")
        self.assertIsNone(collect.parse_health("Up 4 weeks"))


class Docker(unittest.TestCase):
    def test_containers_are_merged_by_name(self):
        errors = []
        rows = collect.containers(fake_run(DOCKER), errors)
        self.assertEqual([r["name"] for r in rows], ["api", "db", "old"])
        db = rows[1]
        self.assertEqual(db["health"], "unhealthy")
        self.assertEqual(db["restarts"], 3)
        self.assertEqual(db["mem_pct"], 93.75)
        self.assertEqual(db["started_at"], "2026-12-29T10:00:00Z")
        self.assertIsNone(rows[2]["cpu_pct"])  # exited: no stats row
        self.assertEqual(rows[2]["exit_code"], 1)
        self.assertIsNone(rows[0]["exit_code"])
        self.assertEqual(errors, [])

    def test_failed_stats_keeps_the_container_list(self):
        errors = []
        rows = collect.containers(fake_run(DOCKER, fail={"stats"}), errors)
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[0]["restarts"], 0)
        self.assertEqual(len(errors), 1)
        self.assertIn("docker stats", errors[0])

    def test_docker_df(self):
        rows = collect.docker_df(fake_run(DOCKER))
        cache = [r for r in rows if r["type"] == "Build Cache"][0]
        self.assertEqual(cache["size_bytes"], 1_594_000_000)
        self.assertEqual(cache["reclaimable_bytes"], 0)
        self.assertEqual(rows[0]["reclaimable_bytes"], 3_229_000)

    def test_postgres_sizes(self):
        run = fake_run(DOCKER)
        rows = collect.postgres_sizes(run, "mirvo-postgres-1", "postgres")
        self.assertEqual(rows[0], {"container": "mirvo-postgres-1", "name": "mirvo", "bytes": 553000000})
        self.assertEqual(run.calls[0][:5], ["docker", "exec", "mirvo-postgres-1", "psql", "-U"])

    def test_only_read_commands_are_run(self):
        run = fake_run(DOCKER)
        with tempfile.TemporaryDirectory() as d:
            collect.collect({"server": "T", "status_dir": d, "output": "t.json",
                             "postgres": [{"container": "pg", "user": "postgres"}]}, run=run)
        verbs = {tuple(a[1:3]) if a[1] == "system" else a[1] for a in run.calls}
        self.assertEqual(verbs, {"ps", "inspect", "stats", ("system", "df"), "exec"})
        exec_call = [a for a in run.calls if a[1] == "exec"][0]
        self.assertTrue(exec_call[-1].lower().startswith("select "))


class Handler(BaseHTTPRequestHandler):
    token = "t0ken"
    body = b""

    def do_GET(self):
        if self.path == "/boom":
            self.send_response(500)
            self.end_headers()
            return
        if self.path == "/status.json":
            if self.headers.get("Authorization") != "Bearer " + self.token:
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(Handler.body)
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *a):
        pass


class Http(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Handler)
        cls.base = "http://127.0.0.1:%d" % cls.server.server_port
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_site_up(self):
        r = collect.check_site("home", self.base + "/")
        self.assertEqual(r["status"], 200)
        self.assertIsNone(r["error"])

    def test_site_500_is_a_status_not_an_error(self):
        r = collect.check_site("boom", self.base + "/boom")
        self.assertEqual(r["status"], 500)
        self.assertIsNone(r["error"])

    def test_site_refused_is_an_error(self):
        r = collect.check_site("none", "http://127.0.0.1:1/", timeout=2)
        self.assertIsNone(r["status"])
        self.assertIn("Error", r["error"])

    def test_pull_writes_a_valid_status(self):
        Handler.body = json.dumps({"schema": 1, "server": "A2"}).encode()
        with tempfile.TemporaryDirectory() as d:
            dest = os.path.join(d, "a2.json")
            collect.pull(self.base + "/status.json", "t0ken", dest)
            with open(dest) as f:
                self.assertEqual(json.load(f)["server"], "A2")

    def test_pull_with_a_wrong_token_keeps_the_old_file(self):
        with tempfile.TemporaryDirectory() as d:
            dest = os.path.join(d, "a2.json")
            with open(dest, "w") as f:
                f.write('{"old": true}')
            with self.assertRaises(Exception):
                collect.pull(self.base + "/status.json", "wrong", dest)
            with open(dest) as f:
                self.assertEqual(json.load(f), {"old": True})

    def test_pull_refuses_something_that_is_not_a_status(self):
        Handler.body = b'{"hello": 1}'
        with tempfile.TemporaryDirectory() as d:
            dest = os.path.join(d, "a2.json")
            with self.assertRaises(ValueError):
                collect.pull(self.base + "/status.json", "t0ken", dest)
            self.assertFalse(os.path.exists(dest))


class Collect(unittest.TestCase):
    def test_a_broken_section_is_recorded_and_the_file_is_still_written(self):
        now = datetime(2027, 1, 1, 6, 0, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as d:
            cfg = {"server": "A9", "label": "test", "status_dir": d, "output": "a9.json",
                   "pull": [{"output": "x.json", "url": "http://127.0.0.1:1/", "token_file": os.path.join(d, "none")}]}
            data = collect.collect(cfg, run=fake_run(DOCKER, fail={"df"}), now=now)
            with open(os.path.join(d, "a9.json")) as f:
                on_disk = json.load(f)
            left_over = [f for f in os.listdir(d) if f.endswith(".tmp")]
        self.assertEqual(left_over, [])
        self.assertEqual(on_disk["server"], "A9")
        self.assertEqual(on_disk["collected_at_ms"], int(now.timestamp() * 1000))
        self.assertEqual(len(on_disk["containers"]), 3)
        self.assertEqual(on_disk["docker_df"], [])
        labels = [e.split(":")[0] for e in data["errors"]]
        # /proc and getloadavg only exist on Linux, so on Windows those sections add their own errors
        linux_only = {"uptime", "load", "memory"}
        self.assertEqual([x for x in labels if x not in linux_only], ["pull x.json", "docker df"])
        self.assertEqual(on_disk["actions"], {"enabled": False, "restart": []})

    def test_the_restart_allow_list_is_published_for_the_page(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = {"server": "A9", "status_dir": d, "output": "a9.json",
                   "agent": {"restart_allow": ["web", "api"]}}
            data = collect.collect(cfg, run=fake_run(DOCKER))
        self.assertEqual(data["actions"], {"enabled": True, "restart": ["api", "web"]})


DAY = 86400
T_NOW = datetime(2027, 1, 1, 6, 0, tzinfo=timezone.utc).timestamp()


class FakeFetch:
    """Stands in for the TLS handshake: notAfter per host, or an exception."""

    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def __call__(self, host, port):
        self.calls.append((host, port))
        a = self.answers[host]
        if isinstance(a, Exception):
            raise a
        return a


SITES = [{"name": "Shop", "url": "https://shop.test/"}, {"name": "Shop API", "url": "https://shop.test/api/health"},
         {"name": "Admin", "url": "https://admin.test:8443/"}, {"name": "Plain", "url": "http://plain.test/"}]


class Certificates(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.state = os.path.join(self.dir.name, collect.CERT_STATE)

    def tearDown(self):
        self.dir.cleanup()

    def test_targets(self):
        self.assertEqual(collect.cert_target("https://shop.test/x"), ("shop.test", "shop.test", 443))
        self.assertEqual(collect.cert_target("https://a.test:8443/"), ("a.test:8443", "a.test", 8443))
        self.assertIsNone(collect.cert_target("http://shop.test/"))
        self.assertIsNone(collect.cert_target("https://a.test:99999/"))  # bad port
        self.assertIsNone(collect.cert_target(None))

    def test_one_handshake_per_host_and_days_left(self):
        fetch = FakeFetch({"shop.test": T_NOW + 62.5 * DAY, "admin.test": T_NOW + 3 * DAY})
        out = collect.cert_checks(SITES, self.state, T_NOW, fetch)
        self.assertEqual(fetch.calls, [("shop.test", 443), ("admin.test", 8443)])  # shop.test once, http none
        self.assertEqual(out["shop.test"], {"host": "shop.test", "days": 62.5, "error": None})
        self.assertEqual(out["admin.test:8443"]["days"], 3.0)
        self.assertNotIn("plain.test", out)

    def test_the_result_is_reused_for_six_hours_and_days_keep_counting_down(self):
        fetch = FakeFetch({"shop.test": T_NOW + 10 * DAY, "admin.test": T_NOW + 10 * DAY})
        collect.cert_checks(SITES, self.state, T_NOW, fetch)
        later = T_NOW + collect.CERT_RECHECK_S - 60
        out = collect.cert_checks(SITES, self.state, later, fetch)
        self.assertEqual(len(fetch.calls), 2)  # no new handshake
        self.assertEqual(out["shop.test"]["days"], round(10 - (collect.CERT_RECHECK_S - 60) / DAY, 2))
        collect.cert_checks(SITES, self.state, T_NOW + collect.CERT_RECHECK_S, fetch)
        self.assertEqual(len(fetch.calls), 4)  # six hours on: checked again

    def test_a_failed_handshake_is_per_host_and_retried_after_ten_minutes(self):
        fetch = FakeFetch({"shop.test": ssl.SSLError("handshake failed"), "admin.test": T_NOW + 40 * DAY})
        out = collect.cert_checks(SITES, self.state, T_NOW, fetch)
        self.assertIsNone(out["shop.test"]["days"])
        self.assertIn("SSLError", out["shop.test"]["error"])
        self.assertEqual(out["admin.test:8443"]["days"], 40.0)
        collect.cert_checks(SITES, self.state, T_NOW + 60, fetch)
        self.assertEqual(len(fetch.calls), 2)  # not every minute
        fetch.answers["shop.test"] = T_NOW + 80 * DAY
        out = collect.cert_checks(SITES, self.state, T_NOW + collect.CERT_RETRY_S, fetch)
        self.assertEqual(fetch.calls[-1], ("shop.test", 443))
        self.assertEqual(out["shop.test"]["days"], round(80 - collect.CERT_RETRY_S / DAY, 2))

    def test_a_broken_state_file_is_ignored(self):
        with open(self.state, "w") as f:
            f.write("not json")
        fetch = FakeFetch({"shop.test": T_NOW + DAY, "admin.test": T_NOW + DAY})
        self.assertEqual(collect.cert_checks(SITES, self.state, T_NOW, fetch)["shop.test"]["days"], 1.0)
        with open(self.state) as f:
            self.assertEqual(set(json.load(f)["hosts"]), {"shop.test", "admin.test:8443"})

    def test_site_entries_get_the_certificate_and_a_failure_breaks_nothing(self):
        def check(name, url):
            return {"name": name, "url": url, "status": 200, "ms": 5, "error": None}

        fetch = FakeFetch({"shop.test": T_NOW + 20 * DAY, "admin.test": OSError("refused")})
        cfg = {"status_dir": self.dir.name, "sites": SITES}
        errors = []
        now = datetime.fromtimestamp(T_NOW, timezone.utc)
        rows = collect.site_entries(cfg, errors, now, check=check, fetch=fetch)
        self.assertEqual(errors, [])
        self.assertEqual([r["cert_days"] for r in rows[:3]], [20.0, 20.0, None])
        self.assertEqual(rows[1]["cert_host"], "shop.test")
        self.assertEqual(rows[2]["cert_error"], "OSError: refused")
        self.assertNotIn("cert_days", rows[3])  # http: nothing to check
        self.assertEqual(rows[2]["status"], 200)  # the site check itself is untouched

    def test_an_unwritable_state_file_is_a_collector_warning_not_a_crash(self):
        def check(name, url):
            return {"name": name, "url": url, "status": 200, "ms": 5, "error": None}

        cfg = {"status_dir": os.path.join(self.dir.name, "missing-dir"), "sites": SITES[:1]}
        errors = []
        rows = collect.site_entries(cfg, errors, datetime.fromtimestamp(T_NOW, timezone.utc), check=check,
                                    fetch=FakeFetch({"shop.test": T_NOW + DAY}))
        self.assertEqual(len(errors), 1)
        self.assertTrue(errors[0].startswith("certs: "))
        self.assertEqual((rows[0]["status"], rows[0]["cert_days"]), (200, None))

    def test_collect_passes_the_handshake_through(self):
        cfg = {"server": "A9", "status_dir": self.dir.name, "output": "a9.json",
               "sites": [{"name": "Down", "url": "https://127.0.0.1:1/"}]}
        fetch = FakeFetch({"127.0.0.1": T_NOW + 30 * DAY})
        data = collect.collect(cfg, run=fake_run(DOCKER), now=datetime.fromtimestamp(T_NOW, timezone.utc),
                               fetch_cert=fetch)
        site = data["sites"][0]
        self.assertIsNotNone(site["error"])  # nothing listens there: the HTTP check fails as before
        self.assertEqual((site["cert_host"], site["cert_days"]), ("127.0.0.1:1", 30.0))
        self.assertEqual(fetch.calls, [("127.0.0.1", 1)])


class RealHandshake(unittest.TestCase):
    """fetch_cert_expiry against a local TLS server (certificate made by openssl for this test only)."""

    def serve_once(self, wrap):
        lsock = socket.socket()
        lsock.bind(("127.0.0.1", 0))
        lsock.listen(1)
        self.addCleanup(lsock.close)

        def accept():
            try:
                conn, _ = lsock.accept()
            except OSError:
                return
            with conn:
                try:
                    with wrap(conn) as tls:
                        tls.recv(1)
                except (OSError, ssl.SSLError):
                    pass

        t = threading.Thread(target=accept, daemon=True)
        t.start()
        self.addCleanup(t.join, 5)
        return lsock.getsockname()[1]

    @unittest.skipUnless(shutil.which("openssl"), "openssl not installed")
    def test_reads_not_after_from_a_verified_certificate(self):
        with tempfile.TemporaryDirectory() as d:
            key, crt = os.path.join(d, "k.pem"), os.path.join(d, "c.pem")
            subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                            "-nodes", "-keyout", key, "-out", crt, "-days", "30", "-subj", "/CN=127.0.0.1",
                            "-addext", "subjectAltName=IP:127.0.0.1"], check=True, capture_output=True)
            server_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            server_ctx.load_cert_chain(crt, key)
            client_ctx = ssl.create_default_context(cafile=crt)
            port = self.serve_once(lambda c: server_ctx.wrap_socket(c, server_side=True))
            not_after = collect.fetch_cert_expiry("127.0.0.1", port, timeout=5, context=client_ctx)
        days = (not_after - datetime.now(timezone.utc).timestamp()) / DAY
        self.assertTrue(29 < days <= 30.01, days)

    def test_a_server_without_tls_raises(self):
        port = self.serve_once(lambda c: _Plain(c))
        with self.assertRaises((ssl.SSLError, OSError)):
            collect.fetch_cert_expiry("127.0.0.1", port, timeout=3)

    def test_nothing_listening_raises(self):
        with self.assertRaises(OSError):
            collect.fetch_cert_expiry("127.0.0.1", 1, timeout=2)


class _Plain:
    """A non-TLS server: answers the TLS hello with plain HTTP text."""

    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        self.conn.recv(1024)
        self.conn.sendall(b"HTTP/1.0 400 Bad Request\r\n\r\n")
        return self

    def __exit__(self, *a):
        return False

    def recv(self, n):
        return b""


if __name__ == "__main__":
    unittest.main()
