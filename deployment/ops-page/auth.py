#!/usr/bin/env python3
"""Login for the ops page: scrypt password hash, signed session cookie, and a login rate limit.

Used by agent.py on the A1. Caddy asks the agent (/auth/check, forward_auth) before it serves anything but
the login page, so without a valid session cookie nothing else is reachable.

- Password: scrypt (n=2^14, r=8, p=1) with a random salt, in a file only the agent reads (mode 600).
- Session: "<payload>.<HMAC-SHA256>" in an HttpOnly, Secure, SameSite=Strict cookie. The payload holds the
  user and the expiry; nothing is stored on the server. Changing the secret file logs everybody out.
- Rate limit: 5 wrong tries per IP in 15 minutes, and 30 for all IPs together, then login waits.
- Change password (signed in, current password needed): new hash written, new signing secret, so every
  other session ends; the device that changed it gets a fresh cookie.

Command line (on the server):
  python3 auth.py set-password /srv/ops/login.json USERNAME   (password on stdin)
  python3 auth.py new-secret /srv/ops/session-secret
"""

import base64
import hashlib
import hmac
import json
import os
import secrets
import sys
import threading
import time
from http.cookies import CookieError, SimpleCookie

COOKIE = "ops_session"
SCRYPT = {"n": 2 ** 14, "r": 8, "p": 1, "dklen": 32}
SESSION_SECONDS = 12 * 3600
REMEMBER_SECONDS = 30 * 24 * 3600


def hash_password(password, salt=None):
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, maxmem=64 * 1024 * 1024, **SCRYPT)
    return {"salt": salt.hex(), "hash": digest.hex(), **SCRYPT}


def verify_password(password, rec):
    params = {k: rec[k] for k in ("n", "r", "p", "dklen")}
    digest = hashlib.scrypt(password.encode(), salt=bytes.fromhex(rec["salt"]), maxmem=64 * 1024 * 1024, **params)
    return hmac.compare_digest(digest.hex(), rec["hash"])


def _b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


class Sessions:
    def __init__(self, secret, clock=time.time):
        if len(secret) < 32:
            raise ValueError("session secret too short")
        self.secret = secret
        self.clock = clock

    def _sign(self, payload):
        return _b64(hmac.new(self.secret, payload.encode(), hashlib.sha256).digest())

    def issue(self, user, seconds):
        payload = _b64(json.dumps({"u": user, "exp": int(self.clock()) + seconds}, separators=(",", ":")).encode())
        return payload + "." + self._sign(payload)

    def check(self, token):
        """The user name if the token is genuine and not expired, else None."""
        full = self.check_full(token)
        return full[0] if full else None

    def check_full(self, token):
        """(user, expiry) if the token is genuine and not expired, else None."""
        if not token or token.count(".") != 1:
            return None
        payload, sig = token.split(".")
        if not hmac.compare_digest(sig, self._sign(payload)):
            return None
        try:
            data = json.loads(_unb64(payload))
        except ValueError:
            return None
        if not isinstance(data, dict) or not isinstance(data.get("exp"), int) or data["exp"] <= self.clock():
            return None
        return data.get("u"), data["exp"]


class Limiter:
    def __init__(self, per_ip=5, total=30, window=900, clock=time.time):
        self.per_ip, self.total, self.window, self.clock = per_ip, total, window, clock
        self.fails = {}  # ip -> [times]
        self.lock = threading.Lock()

    def _recent(self, times, now):
        return [t for t in times if now - t < self.window]

    def wait_seconds(self, ip):
        """0 if this IP may try now, else how long it has to wait."""
        now = self.clock()
        with self.lock:
            for key in list(self.fails):
                self.fails[key] = self._recent(self.fails[key], now)
                if not self.fails[key]:
                    del self.fails[key]
            mine = self.fails.get(ip, [])
            everyone = sorted(t for ts in self.fails.values() for t in ts)
            waits = []
            if len(mine) >= self.per_ip:
                waits.append(mine[-self.per_ip] + self.window - now)
            if len(everyone) >= self.total:
                waits.append(everyone[-self.total] + self.window - now)
            return int(max(waits)) + 1 if waits else 0

    def fail(self, ip):
        with self.lock:
            self.fails.setdefault(ip, []).append(self.clock())

    def success(self, ip):
        with self.lock:
            self.fails.pop(ip, None)


def safe_next(value):
    """Where to go after login: only a path on this site, never another site or the login page itself."""
    if not isinstance(value, str) or not value.startswith("/") or value.startswith("//") or "\\" in value:
        return "/"
    if any(c in value for c in "\r\n\t") or value.startswith("/login") or value.startswith("/auth/"):
        return "/"
    return value[:500]


MIN_PASSWORD = 12


class Auth:
    def __init__(self, cfg, clock=time.time):
        self.users_file = cfg["users_file"]
        self.secret_file = cfg["secret_file"]
        self.clock = clock
        with open(self.users_file) as f:
            users = json.load(f)
        self.users = {u["username"]: u["password"] for u in users["users"]}
        with open(self.secret_file, "rb") as f:
            secret = f.read().strip()
        self.sessions = Sessions(secret, clock)
        self.limiter = Limiter(clock=clock)
        self.dummy = hash_password(secrets.token_hex(8))
        self.write_lock = threading.Lock()

    def change_password(self, cookie_header, current, new, ip):
        """Signed-in user changes their own password. -> (status, body, token or None, max_age).
        On success every other session ends (new signing secret); the caller gets a fresh cookie."""
        full = self.session_from_cookie_header(cookie_header)
        if not full:
            return 401, {"ok": False, "message": "Please sign in again."}, None, 0
        user, exp = full
        wait = self.limiter.wait_seconds(ip)
        if wait:
            return 429, {"ok": False, "message": "Too many tries. Try again in %d min." % max(1, round(wait / 60))}, \
                None, 0
        if not isinstance(current, str) or not isinstance(new, str):
            return 400, {"ok": False, "message": "Bad request."}, None, 0
        if not verify_password(current, self.users[user]):
            self.limiter.fail(ip)
            return 401, {"ok": False, "message": "Current password is wrong."}, None, 0
        if len(new) < MIN_PASSWORD:
            return 400, {"ok": False, "message": "New password needs at least %d characters." % MIN_PASSWORD}, \
                None, 0
        if new == current:
            return 400, {"ok": False, "message": "New password is the same as the old one."}, None, 0
        if user.lower() in new.lower():
            return 400, {"ok": False, "message": "New password must not contain the user name."}, None, 0
        with self.write_lock:
            rec = hash_password(new)
            users = dict(self.users)
            users[user] = rec
            _write_private(self.users_file, json.dumps(
                {"users": [{"username": u, "password": p} for u, p in users.items()]}, indent=2))
            secret = secrets.token_hex(32)
            _write_private(self.secret_file, secret)
            self.users = users
            self.sessions = Sessions(secret.encode(), self.clock)
        self.limiter.success(ip)
        max_age = max(60, int(exp - self.clock()))  # keep the time this device had left
        return 200, {"ok": True, "message": "Password changed. Other devices are signed out."}, \
            self.sessions.issue(user, max_age), max_age

    def login(self, username, password, ip, remember):
        """-> (status, body, token or None, max_age)."""
        wait = self.limiter.wait_seconds(ip)
        if wait:
            minutes = max(1, round(wait / 60))
            return 429, {"ok": False, "message": "Too many tries. Try again in %d min." % minutes}, None, 0
        rec = self.users.get(username) if isinstance(username, str) else None
        # unknown user: still spend the same scrypt time, so timing does not reveal which names exist
        good = verify_password(password if isinstance(password, str) else "", rec or self.dummy) and rec is not None
        if not good:
            self.limiter.fail(ip)
            return 401, {"ok": False, "message": "Wrong username or password."}, None, 0
        self.limiter.success(ip)
        max_age = REMEMBER_SECONDS if remember else SESSION_SECONDS
        return 200, {"ok": True, "user": username}, self.sessions.issue(username, max_age), max_age

    def user_from_cookie_header(self, header):
        full = self.session_from_cookie_header(header)
        return full[0] if full else None

    def session_from_cookie_header(self, header):
        if not header:
            return None
        try:
            jar = SimpleCookie()
            jar.load(header)
        except CookieError:
            return None
        morsel = jar.get(COOKIE)
        full = self.sessions.check_full(morsel.value) if morsel else None
        if full and full[0] not in self.users:
            return None
        return full


def set_cookie(token, max_age):
    return "%s=%s; Path=/; Max-Age=%d; HttpOnly; Secure; SameSite=Strict" % (COOKIE, token, max_age)


def clear_cookie():
    return "%s=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict" % COOKIE


def _write_private(path, text):
    fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(path + ".tmp", path)


def main(argv):
    if len(argv) == 4 and argv[1] == "set-password":
        password = sys.stdin.read().strip()
        if len(password) < MIN_PASSWORD:
            print("password must be at least 12 characters", file=sys.stderr)
            return 1
        try:
            with open(argv[2]) as f:
                data = json.load(f)
        except OSError:
            data = {"users": []}
        data["users"] = [u for u in data["users"] if u["username"] != argv[3]]
        data["users"].append({"username": argv[3], "password": hash_password(password)})
        _write_private(argv[2], json.dumps(data, indent=2))
        print("password set for " + argv[3])
        return 0
    if len(argv) == 3 and argv[1] == "new-secret":
        _write_private(argv[2], secrets.token_hex(32))
        print("new session secret written (everybody is logged out)")
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
