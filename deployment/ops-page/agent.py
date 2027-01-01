#!/usr/bin/env python3
"""Ops agent: runs a FIXED list of maintenance actions for the ops page.

Listens on 127.0.0.1 only; Caddy is the only way in. There is no free command: an action is a name from
ACTIONS, and the only argument any action takes is a container name that must be on the server's
restart_allow list. Each action runs as a fixed argument list (no shell). One action at a time per server.

On the A1 the agent also forwards actions meant for the A2 to the A2 agent (HTTPS, Bearer token), keeps
the action history that the page shows, and handles the login (auth.py: /auth/login, /auth/logout, and
/auth/check which Caddy asks before serving anything else). After every action the collector runs, so the page sees the result
at once.

Usage: python3 agent.py /srv/ops/config.json
"""

import hmac
import json
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import collect
from auth import Auth, clear_cookie, safe_next, set_cookie

ACTIONS = {
    "refresh": {"label": "Refresh now", "cmd": None, "timeout": 90},
    "prune-build-cache": {"label": "Clean build cache", "cmd": ["docker", "builder", "prune", "-f"], "timeout": 600},
    "prune-build-cache-all": {"label": "Deep clean build cache",
                              "cmd": ["docker", "builder", "prune", "-a", "-f"], "timeout": 900},
    # dangling images only: tagged images (the rollback backups) are never touched
    "prune-images": {"label": "Remove unused images", "cmd": ["docker", "image", "prune", "-f"], "timeout": 600},
    "restart": {"label": "Restart container", "cmd": ["docker", "restart", "--timeout", "30"], "target": True,
                "timeout": 180},
    # sends one Telegram message; runs no command
    "test-alert": {"label": "Send test alert", "cmd": None, "timeout": 30, "alert_test": True},
    # dumps + verifies the configured databases (backup.py, in-process); runs no command of its own
    "backup-now": {"label": "Back up databases now", "cmd": None, "timeout": 900, "backup": True},
}
HISTORY_KEEP = 50
MAX_BODY = 4096
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")


class ActionError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def build_command(action, target, allow):
    """Action name (+ container) -> argument list, or None for refresh. Anything else is refused."""
    spec = ACTIONS.get(action)
    if spec is None:
        raise ActionError("unknown action")
    if spec.get("target"):
        if not isinstance(target, str) or not NAME_RE.match(target):
            raise ActionError("a container name is needed")
        if target not in allow:
            raise ActionError("this container is not on the restart list", 403)
        return spec["cmd"] + [target]
    if target:
        raise ActionError("this action takes no container")
    return spec["cmd"]


def summarize(action, target, output):
    if action == "refresh":
        return "Status updated"
    if action == "restart":
        return "Restarted " + target
    m = re.search(r"Total(?: reclaimed space)?:\s*([0-9.]+\s*[A-Za-z]+)", output or "")
    return "Freed " + m.group(1) if m else "Done"


def tail(text, n=1500):
    text = text or ""
    return text[-n:]


def run_docker(cmd, timeout):
    """Run one fixed command. Returns its output; raises CalledProcessError on a non-zero exit."""
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    text = (out.stdout or "") + (out.stderr or "")
    if out.returncode != 0:
        raise subprocess.CalledProcessError(out.returncode, cmd, output=text)
    return text


def read_token(path):
    with open(path) as f:
        token = f.read().strip()
    if len(token) < 32:
        raise ValueError("token in %s is too short" % path)
    return token


def forward(url, token, action, target, timeout):
    """Send an action to another server's agent; returns its JSON answer (also for its refusals)."""
    body = json.dumps({"action": action, "target": target}).encode()
    req = urllib.request.Request(url, data=body, method="POST", headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json", "User-Agent": "ops-agent/1"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read(100_000))
    except urllib.error.HTTPError as e:
        try:
            data = json.loads(e.read(100_000))
        except ValueError:
            data = {"ok": False, "message": "other server answered %d" % e.code}
        finally:
            e.close()
        if not isinstance(data, dict):
            data = {"ok": False, "message": "other server answered %d" % e.code}
        data.setdefault("ok", False)
        data["status"] = e.code
        return data


class Agent:
    def __init__(self, cfg, run=run_docker, collect_fn=None, forward_fn=forward, now=None, backup_fn=None):
        self.cfg = cfg
        self.acfg = cfg["agent"]
        self.name = cfg["server"]
        self.allow = set(self.acfg.get("restart_allow", []))
        self.run = run
        self.collect_fn = collect_fn or (lambda: collect.collect(cfg))
        self.alert_test = lambda: __import__("alert").send_test(cfg) if cfg.get("alerts") else (
            False, "alerts are not configured on " + cfg["server"])
        self.backup_fn = backup_fn or (lambda: __import__("backup").run_now(cfg))
        self.forward_fn = forward_fn
        self.now = now or (lambda: datetime.now(timezone.utc))
        self.busy = threading.Lock()
        self.history_lock = threading.Lock()

    def execute(self, action, target):
        """Run one action on this server. Busy -> 409."""
        cmd = build_command(action, target, self.allow)
        if not self.busy.acquire(blocking=False):
            raise ActionError("another action is still running on " + self.name, 409)
        t0 = time.monotonic()
        try:
            if ACTIONS[action].get("alert_test"):
                try:
                    ok, msg = self.alert_test()
                except Exception as e:
                    ok, msg = False, "failed: %s" % str(e)[:200]
                return {"ok": ok, "message": msg, "output": "", "ms": int((time.monotonic() - t0) * 1000)}
            if ACTIONS[action].get("backup"):
                if not self.cfg.get("backups"):
                    return {"ok": False, "message": "backups are not configured on " + self.name, "output": "",
                            "ms": 0}
                try:
                    ok, msg = self.backup_fn()
                    result = {"ok": ok, "message": msg, "output": ""}
                except Exception as e:
                    result = {"ok": False, "message": "failed: %s: %s" % (type(e).__name__, str(e)[:200]),
                              "output": ""}
                try:
                    self.collect_fn()  # the page sees the new backup at once
                except Exception as e:
                    result["message"] += " (status not refreshed: %s)" % type(e).__name__
                result["ms"] = int((time.monotonic() - t0) * 1000)
                return result
            try:
                output = self.run(cmd, ACTIONS[action]["timeout"]) if cmd else ""
                result = {"ok": True, "message": summarize(action, target, output), "output": tail(output)}
            except subprocess.CalledProcessError as e:
                result = {"ok": False, "message": "failed (exit %d)" % e.returncode, "output": tail(e.output)}
            except subprocess.TimeoutExpired:
                result = {"ok": False, "message": "timed out", "output": ""}
            try:
                self.collect_fn()
            except Exception as e:  # the action itself is done; say the status may be old
                result["message"] += " (status not refreshed: %s)" % type(e).__name__
        finally:
            self.busy.release()
        result["ms"] = int((time.monotonic() - t0) * 1000)
        return result

    def handle(self, server, action, target):
        """Entry point for a page request: run here, or forward to the named server."""
        if action not in ACTIONS:
            raise ActionError("unknown action")
        if server == self.name:
            result = self.execute(action, target)
        elif server in self.acfg.get("forward", {}):
            build_command(action, target, _AnyList())  # shape check here; the other server checks its own list
            fwd = self.acfg["forward"][server]
            t0 = time.monotonic()
            result = self.forward_fn(fwd["url"], read_token(fwd["token_file"]), action, target,
                                     ACTIONS[action]["timeout"] + 30)
            result = {"ok": bool(result.get("ok")), "message": str(result.get("message", ""))[:300],
                      "output": tail(str(result.get("output", ""))), "ms": int((time.monotonic() - t0) * 1000),
                      **({"status": result["status"]} if "status" in result else {})}
            try:
                self.collect_fn()  # pulls the other server's fresh status
            except Exception:
                pass
        else:
            raise ActionError("unknown server")
        self.record(server, action, target, result)
        return result

    def record(self, server, action, target, result):
        path = self.acfg.get("history")
        if not path:
            return
        entry = {"at": self.now().isoformat(timespec="seconds"), "server": server, "action": action,
                 "label": ACTIONS[action]["label"], "target": target or None, "ok": result["ok"],
                 "message": result["message"], "ms": result.get("ms")}
        with self.history_lock:
            try:
                with open(path) as f:
                    items = json.load(f).get("items", [])
            except (OSError, ValueError):
                items = []
            items = ([entry] + items)[:HISTORY_KEEP]
            collect.write_atomic(path, {"schema": 1, "items": items})


class _AnyList:
    """Stands in for the allow list when only the request's shape is checked."""

    def __contains__(self, item):
        return True


def make_handler(agent, token, path, origin, auth=None):
    """HTTP front of the agent. auth (A1 only) adds /auth/login, /auth/logout and /auth/check."""
    expected = "Bearer " + token

    class Handler(BaseHTTPRequestHandler):
        server_version = "ops-agent"
        sys_version = ""

        body_read = False

        def drain(self):
            """Read the request body we are not going to use, so refusing early does not reset the connection."""
            if self.body_read:
                return
            self.body_read = True
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                return
            if 0 < length <= MAX_BODY:
                self.rfile.read(length)

        def reply(self, status, data, headers=()):
            self.drain()
            body = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            for k, v in headers:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def token_ok(self):
            if hmac.compare_digest(self.headers.get("Authorization", ""), expected):
                return True
            self.reply(401, {"ok": False, "message": "not allowed"})
            return False

        def from_page(self):
            """The browser adds cookies by itself, so a page on another site could post here; a custom header
            forces a CORS preflight (which nobody answers) and Origin names the caller."""
            if origin is None:
                return True
            if self.headers.get("Origin") == origin and self.headers.get("X-Ops-Request") == "1":
                return True
            self.reply(403, {"ok": False, "message": "request not from the ops page"})
            return False

        def json_body(self):
            if not (self.headers.get("Content-Type") or "").startswith("application/json"):
                self.reply(415, {"ok": False, "message": "JSON only"})
                return None
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = -1
            if length <= 0 or length > MAX_BODY:
                self.reply(400, {"ok": False, "message": "bad body"})
                return None
            self.body_read = True
            try:
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict):
                    raise ValueError
            except ValueError:
                self.reply(400, {"ok": False, "message": "bad JSON"})
                return None
            return data

        def client_ip(self):
            # Caddy sets X-Forwarded-For to the real client address (incoming values are not trusted)
            return (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()

        def do_GET(self):
            if auth is not None and self.path == "/auth/check":
                if not self.token_ok():
                    return
                return self.auth_check()
            self.reply(405, {"ok": False, "message": "POST only"})

        def auth_check(self):
            """Caddy forward_auth: 200 lets the request through; anything else goes back to the browser."""
            user = auth.user_from_cookie_header(self.headers.get("Cookie"))
            if user:
                return self.reply(200, {"ok": True}, [("X-Ops-User", user)])
            uri = self.headers.get("X-Forwarded-Uri") or "/"
            if uri.startswith("/api/") or uri.startswith("/status/"):
                return self.reply(401, {"ok": False, "message": "login needed"})
            target = "/login"
            nxt = safe_next(uri)
            if nxt != "/":
                target += "?next=" + urllib.parse.quote(nxt, safe="")
            self.reply(302, {"ok": False, "message": "login needed"}, [("Location", target)])

        def do_POST(self):
            if auth is not None and self.path in ("/auth/login", "/auth/logout", "/auth/password"):
                if not (self.token_ok() and self.from_page()):
                    return
                if self.path == "/auth/logout":
                    return self.reply(200, {"ok": True}, [("Set-Cookie", clear_cookie())])
                if self.path == "/auth/password":
                    data = self.json_body()
                    if data is None:
                        return
                    status, body, session, max_age = auth.change_password(
                        self.headers.get("Cookie"), data.get("current"), data.get("new"), self.client_ip())
                    sys.stderr.write("ops-agent: password change %s from %s\n" % (
                        "ok" if session else "refused (%d)" % status, self.client_ip()))
                    headers = [("Set-Cookie", set_cookie(session, max_age))] if session else []
                    return self.reply(status, body, headers)
                data = self.json_body()
                if data is None:
                    return
                status, body, session, max_age = auth.login(
                    data.get("username"), data.get("password"), self.client_ip(), bool(data.get("remember")))
                headers = [("Set-Cookie", set_cookie(session, max_age))] if session else []
                if session:
                    body["next"] = safe_next(data.get("next"))
                sys.stderr.write("ops-agent: login %s for %r from %s\n" % (
                    "ok" if session else "refused (%d)" % status, str(data.get("username"))[:40], self.client_ip()))
                return self.reply(status, body, headers)
            if self.path != path:
                return self.reply(404, {"ok": False, "message": "not found"})
            if not (self.token_ok() and self.from_page()):
                return
            data = self.json_body()
            if data is None:
                return
            server = data.get("server", agent.name)
            action = data.get("action")
            target = data.get("target") or None
            if not isinstance(server, str) or not isinstance(action, str):
                return self.reply(400, {"ok": False, "message": "bad request"})
            try:
                result = agent.handle(server, action, target)
            except ActionError as e:
                return self.reply(e.status, {"ok": False, "message": str(e)})
            except Exception as e:
                return self.reply(500, {"ok": False, "message": "agent error: " + type(e).__name__})
            status = result.pop("status", None) or (200 if result["ok"] else 500)
            self.reply(status, result)

        def log_message(self, fmt, *args):
            sys.stderr.write("ops-agent: %s\n" % (fmt % args))

    return Handler


def main(argv):
    if len(argv) != 2:
        print("usage: agent.py CONFIG.json", file=sys.stderr)
        return 2
    with open(argv[1]) as f:
        cfg = json.load(f)
    acfg = cfg["agent"]
    agent = Agent(cfg)
    auth = Auth(acfg["auth"]) if acfg.get("auth") else None
    handler = make_handler(agent, read_token(acfg["token_file"]), acfg["path"], acfg.get("origin"), auth)
    httpd = ThreadingHTTPServer(("127.0.0.1", acfg["port"]), handler)
    print("ops-agent: %s listening on 127.0.0.1:%d%s" % (cfg["server"], acfg["port"], acfg["path"]),
          file=sys.stderr)
    httpd.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
