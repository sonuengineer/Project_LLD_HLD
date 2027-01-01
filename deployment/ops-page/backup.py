#!/usr/bin/env python3
"""Database backups for the ops page (A1: the Mirvo Postgres databases).

For each configured database: `docker exec <container> pg_dump -U <user> -Fc <db>` streams straight into a
temp file in the backup folder (the dump is never held in memory), `pg_restore --list` reads that file back
through `docker exec -i` and must exit 0 and list entries, and only then the file gets its final name
`<db>-YYYYmmdd-HHMMSS.dump` (UTC). Only verified dumps ever carry that name, so every such file is a good one.
After a good dump the oldest are removed until `keep` are left; a failed run removes nothing, so the newest
good dump always stays.

A database is skipped (and the run reports an error) when the free disk is below `min_free_gb` or below
twice the size of its last dump. One run at a time (a lock file in the backup folder). Fixed argument lists,
no shell. The summary goes to <status_dir>/backups.json (no secrets, file names and sizes only); the dumps
stay in the backup folder, which is not under the web root.

Config (in /srv/ops/config.json):
  "backups": {"dir": "/srv/ops/backups", "keep": 3, "min_free_gb": 5, "timeout_s": 600,
              "postgres": [{"container": "mirvo-postgres-1", "user": "postgres", "databases": ["mirvo"]}]}

Usage: python3 backup.py /srv/ops/config.json      (exit 0 = every database backed up and verified)
Python standard library only.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone

import collect
from rules import format_bytes

SCHEMA = 1
SUMMARY_FILE = "backups.json"
LOCK_FILE = ".backup.lock"
NAME_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$")  # container / user / database: never an option
STAMP_FMT = "%Y%m%d-%H%M%S"


class Busy(Exception):
    """Another backup run holds the lock."""


def dump_re(db):
    return re.compile(r"^%s-(\d{8}-\d{6})\.dump$" % re.escape(db))


def dump_name(db, when):
    return "%s-%s.dump" % (db, when.strftime(STAMP_FMT))


def list_dumps(folder, db):
    """Good dumps of one database, newest first: [{file, bytes, at}]."""
    pattern = dump_re(db)
    out = []
    try:
        names = os.listdir(folder)
    except FileNotFoundError:
        return out
    for name in names:
        m = pattern.match(name)
        if not m:
            continue
        at = datetime.strptime(m.group(1), STAMP_FMT).replace(tzinfo=timezone.utc)
        out.append({"file": name, "bytes": os.path.getsize(os.path.join(folder, name)),
                    "at": at.isoformat(timespec="seconds")})
    out.sort(key=lambda d: d["file"], reverse=True)
    return out


def prune(folder, db, keep):
    """Remove the oldest good dumps until `keep` are left. Returns the removed file names."""
    removed = []
    for d in list_dumps(folder, db)[max(1, keep):]:
        os.remove(os.path.join(folder, d["file"]))
        removed.append(d["file"])
    return removed


class Lock:
    """An exclusive lock on a file in the backup folder. Released by the OS if the process dies."""

    def __init__(self, path):
        self.path = path
        self.f = None

    def __enter__(self):
        self.f = open(self.path, "a+b")
        try:
            if os.name == "nt":
                import msvcrt
                self.f.seek(0)
                msvcrt.locking(self.f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self.f.close()
            self.f = None
            raise Busy("another backup is already running")
        return self

    def __exit__(self, *exc):
        if os.name == "nt":
            import msvcrt
            self.f.seek(0)
            msvcrt.locking(self.f.fileno(), msvcrt.LK_UNLCK, 1)
        self.f.close()
        self.f = None


def _popen(args, **kw):
    return subprocess.Popen(args, **kw)


def _finish(proc, timeout):
    """Wait for a process; kill it on timeout. Returns (stdout bytes or None, stderr text)."""
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        raise
    return out, (err or b"").decode("utf-8", "replace").strip()


def _why(label, code, err):
    last = err.splitlines()[-1][:200] if err else ""
    return "%s exit %d%s" % (label, code, (": " + last) if last else "")


def backup_one(folder, container, user, db, when, popen, timeout):
    """Dump + verify one database into `folder`. Returns {file, bytes, entries}; raises RuntimeError."""
    final = os.path.join(folder, dump_name(db, when))
    tmp = os.path.join(folder, ".%s.%d.tmp" % (dump_name(db, when), os.getpid()))
    try:
        with open(tmp, "wb") as f:
            os.chmod(tmp, 0o600)
            proc = popen(["docker", "exec", container, "pg_dump", "-U", user, "-Fc", db],
                         stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.PIPE)
            _, err = _finish(proc, timeout)
        if proc.returncode != 0:
            raise RuntimeError(_why("pg_dump", proc.returncode, err))
        size = os.path.getsize(tmp)
        if size == 0:
            raise RuntimeError("pg_dump wrote nothing")
        with open(tmp, "rb") as f:
            proc = popen(["docker", "exec", "-i", container, "pg_restore", "--list"],
                         stdin=f, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            out, err = _finish(proc, timeout)
        if proc.returncode != 0:
            raise RuntimeError("verify: " + _why("pg_restore --list", proc.returncode, err))
        entries = [ln for ln in (out or b"").decode("utf-8", "replace").splitlines()
                   if ln.strip() and not ln.startswith(";")]
        if not entries:
            raise RuntimeError("verify: pg_restore --list found no entries")
        os.replace(tmp, final)
        return {"file": os.path.basename(final), "bytes": size, "entries": len(entries)}
    except subprocess.TimeoutExpired:
        raise RuntimeError("timed out after %d s" % timeout)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def _free_bytes(path):
    return shutil.disk_usage(path).free


def run(cfg, popen=_popen, now=None, free_bytes=_free_bytes):
    """One backup run over every configured database. Returns the summary (also written to backups.json).
    Raises Busy when another run holds the lock (nothing is written then)."""
    now = now or (lambda: datetime.now(timezone.utc))
    bcfg = cfg["backups"]
    folder = bcfg["dir"]
    keep = max(1, int(bcfg.get("keep", 3)))
    min_free = float(bcfg.get("min_free_gb", 5)) * 1000 ** 3
    timeout = int(bcfg.get("timeout_s", 600))
    os.makedirs(folder, mode=0o700, exist_ok=True)

    with Lock(os.path.join(folder, LOCK_FILE)):
        # we hold the lock, so any temp file left here is from a run that was killed
        for name in os.listdir(folder):
            if name.startswith(".") and name.endswith(".tmp"):
                os.remove(os.path.join(folder, name))

        t0 = time.monotonic()
        started = now()
        results = {}
        errors = []
        for pg in bcfg.get("postgres", []):
            container, user = pg["container"], pg["user"]
            for db in pg.get("databases", []):
                at = now()
                res = {"container": container, "last_attempt_at": at.isoformat(timespec="seconds"),
                       "last_error": None, "new": None}
                try:
                    for v in (container, user, db):
                        if not isinstance(v, str) or not NAME_RE.match(v):
                            raise RuntimeError("bad name in the config: %r" % (v,))
                    previous = list_dumps(folder, db)
                    free = free_bytes(folder)
                    need = max(min_free, 2 * previous[0]["bytes"] if previous else 0)
                    if free < need:
                        raise RuntimeError("not enough free disk: %s free, need %s"
                                           % (format_bytes(free), format_bytes(need)))
                    res["new"] = backup_one(folder, container, user, db, at, popen, timeout)
                    prune(folder, db, keep)
                except Exception as e:
                    res["last_error"] = str(e)[:300]
                    errors.append("%s: %s" % (db, res["last_error"]))
                results[db] = res

        databases = {}
        for db, res in results.items():
            kept = list_dumps(folder, db)
            last = dict(kept[0], verified=True) if kept else None
            databases[db] = {"container": res["container"], "last_good": last, "kept": kept,
                             "last_attempt_at": res["last_attempt_at"], "last_error": res["last_error"]}
        summary = {
            "schema": SCHEMA,
            "dir": folder,
            "keep": keep,
            "last_run": {"started_at": started.isoformat(timespec="seconds"),
                         "finished_at": now().isoformat(timespec="seconds"),
                         "ms": int((time.monotonic() - t0) * 1000),
                         "ok": not errors, "error": "; ".join(errors) or None},
            "databases": databases,
        }
        collect.write_atomic(os.path.join(cfg["status_dir"], SUMMARY_FILE), summary)
        summary["_new"] = {db: r["new"] for db, r in results.items()}
        return summary


def message(summary):
    """'mirvo 152 MB, payments 38 MB' -- failures first, with their reason."""
    failed, done = [], []
    for db, d in summary["databases"].items():
        new = summary.get("_new", {}).get(db)
        if d["last_error"]:
            failed.append("%s failed: %s" % (db, d["last_error"]))
        elif new:
            done.append("%s %s" % (db, format_bytes(new["bytes"])))
    return ", ".join(failed + done) or "no databases configured"


def run_now(cfg, **kw):
    """For the agent button: (ok, message)."""
    if not cfg.get("backups"):
        return False, "backups are not configured on " + cfg["server"]
    try:
        summary = run(cfg, **kw)
    except Busy as e:
        return False, str(e)
    return summary["last_run"]["ok"], message(summary)


def status_summary(cfg):
    """The small part of backups.json that goes into the server status (for the rules and the page).
    Every configured database is listed; one that was never backed up has at = None."""
    try:
        with open(os.path.join(cfg["status_dir"], SUMMARY_FILE)) as f:
            data = json.load(f)
    except FileNotFoundError:
        data = {}
    known = data.get("databases") or {}
    out = []
    for pg in cfg["backups"].get("postgres", []):
        for db in pg.get("databases", []):
            d = known.get(db) or {}
            last = d.get("last_good") or {}
            out.append({"name": db, "at": last.get("at"), "bytes": last.get("bytes"),
                        "verified": bool(last.get("verified")), "kept": len(d.get("kept") or []),
                        "error": d.get("last_error")})
    run_info = data.get("last_run") or {}
    return {"last_run_at": run_info.get("finished_at"), "error": run_info.get("error"), "databases": out}


def main(argv):
    if len(argv) != 2:
        print("usage: backup.py CONFIG.json", file=sys.stderr)
        return 2
    with open(argv[1]) as f:
        cfg = json.load(f)
    if not cfg.get("backups"):
        print("backup: no backups section in the config", file=sys.stderr)
        return 2
    ok, msg = run_now(cfg)
    print("backup: " + msg, file=sys.stderr)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
