#!/usr/bin/env python3
"""Status collector for the ops page (read-only).

Runs every minute from a systemd timer on each Oracle server. It reads the
machine (memory, disk, load), Docker (containers, health, restarts, disk use),
the public sites and the Postgres database sizes, and writes one JSON file.
It never changes anything: every command here only reads.

On the A1 it also fetches the A2's JSON (pull), so the page reads both files
from one place. Python standard library only, so nothing to install.

Usage: python3 collect.py /srv/ops/config.json
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

SCHEMA = 1
USER_AGENT = "ops-collector/1"

_UNITS = {
    "B": 1,
    "kB": 1000, "KB": 1000, "k": 1000,
    "MB": 1000**2, "M": 1000**2,
    "GB": 1000**3, "G": 1000**3,
    "TB": 1000**4, "T": 1000**4,
    "KiB": 1024, "MiB": 1024**2, "GiB": 1024**3, "TiB": 1024**4,
}


def parse_size(text):
    """'2.466GB' / '320MiB' / '0B' -> bytes (int). Unknown text -> None."""
    m = re.match(r"^\s*([0-9.]+)\s*([A-Za-z]*)\s*$", text or "")
    if not m or m.group(2) not in _UNITS:
        return None
    return int(float(m.group(1)) * _UNITS[m.group(2)])


def parse_pct(text):
    """'31.25%' -> 31.25; '--' or '' -> None."""
    m = re.match(r"^\s*([0-9.]+)\s*%", text or "")
    return float(m.group(1)) if m else None


def parse_health(status):
    """Docker 'Status' text -> healthy / unhealthy / starting / None (no healthcheck)."""
    s = status or ""
    if "(unhealthy)" in s:
        return "unhealthy"
    if "(healthy)" in s:
        return "healthy"
    if "health: starting" in s:
        return "starting"
    return None


def parse_exit_code(status):
    """'Exited (0) 2 days ago' -> 0; a running container -> None."""
    m = re.match(r"^\s*Exited \((-?\d+)\)", status or "")
    return int(m.group(1)) if m else None


def json_lines(text):
    return [json.loads(line) for line in (text or "").splitlines() if line.strip()]


def run_cmd(args, timeout=25):
    out = subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=True)
    return out.stdout


def containers(run, errors):
    """docker ps + inspect + stats, merged by container name. A failed stats call keeps the rest."""
    rows = json_lines(run(["docker", "ps", "-a", "--no-trunc", "--format", "{{json .}}"]))
    result = {}
    for r in rows:
        name = r.get("Names", "")
        result[name] = {
            "name": name,
            "image": r.get("Image", ""),
            "state": r.get("State", ""),
            "status": r.get("Status", ""),
            "health": parse_health(r.get("Status", "")),
            "exit_code": parse_exit_code(r.get("Status", "")),
            "restarts": None,
            "started_at": None,
            "cpu_pct": None,
            "mem_usage": None,
            "mem_pct": None,
        }
    if result:
        fmt = "{{.Name}}|{{.RestartCount}}|{{.State.StartedAt}}"
        for line in run(["docker", "inspect", "--format", fmt, *result.keys()]).splitlines():
            parts = line.strip().lstrip("/").split("|")
            if len(parts) == 3 and parts[0] in result:
                result[parts[0]]["restarts"] = int(parts[1]) if parts[1].isdigit() else None
                result[parts[0]]["started_at"] = parts[2]
        stats = section(errors, "docker stats", lambda: json_lines(
            run(["docker", "stats", "--no-stream", "--format", "{{json .}}"], timeout=40)), [])
        for s in stats:
            c = result.get(s.get("Name", ""))
            if c:
                c["cpu_pct"] = parse_pct(s.get("CPUPerc"))
                c["mem_usage"] = s.get("MemUsage")
                c["mem_pct"] = parse_pct(s.get("MemPerc"))
    return sorted(result.values(), key=lambda c: c["name"])


def docker_df(run):
    """docker system df -> images / containers / volumes / build cache sizes."""
    out = []
    for r in json_lines(run(["docker", "system", "df", "--format", "{{json .}}"])):
        reclaim = (r.get("Reclaimable") or "").split(" ")[0]
        out.append({
            "type": r.get("Type", ""),
            "total": r.get("TotalCount"),
            "active": r.get("Active"),
            "size_bytes": parse_size(r.get("Size")),
            "reclaimable_bytes": parse_size(reclaim),
        })
    return out


def postgres_sizes(run, container, user):
    sql = ("select datname, pg_database_size(datname) from pg_database "
           "where not datistemplate order by 2 desc")
    out = []
    for line in run(["docker", "exec", container, "psql", "-U", user, "-Atc", sql]).splitlines():
        name, _, size = line.partition("|")
        if size.strip().isdigit():
            out.append({"container": container, "name": name, "bytes": int(size)})
    return out


def check_site(name, url, timeout=10):
    """GET the page; up means a status below 400. Reads at most 1 KB of the body."""
    start = time.monotonic()
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            resp.read(1024)
            code = resp.status
        error = None
    except urllib.error.HTTPError as e:
        code, error = e.code, None
        e.close()
    except Exception as e:  # DNS, TLS, refused, timeout
        code, error = None, type(e).__name__ + ": " + str(e)[:120]
    ms = int((time.monotonic() - start) * 1000)
    return {"name": name, "url": url, "status": code, "ms": ms, "error": error}


def memory(meminfo_path="/proc/meminfo"):
    vals = {}
    with open(meminfo_path) as f:
        for line in f:
            key, _, rest = line.partition(":")
            vals[key] = int(rest.split()[0])  # kB
    return {"total_mb": vals["MemTotal"] // 1024, "available_mb": vals["MemAvailable"] // 1024}


def disk(path="/"):
    u = shutil.disk_usage(path)
    gb = 1000**3
    return {
        "path": path,
        "total_gb": round(u.total / gb, 1),
        "used_gb": round(u.used / gb, 1),
        "free_gb": round(u.free / gb, 1),
        "used_pct": round(u.used * 100 / u.total, 1),
    }


def uptime_s(path="/proc/uptime"):
    with open(path) as f:
        return int(float(f.read().split()[0]))


def write_atomic(path, data):
    """Write JSON to a temp file then rename, so the page never reads half a file."""
    # unique per process: the timer and the ops agent may both write at the same moment
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w") as f:
        json.dump(data, f, separators=(",", ":"))
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def pull(url, token, dest, timeout=15):
    """Fetch another server's status JSON; write it only if it is a valid status."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Authorization": "Bearer " + token})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read(2_000_000)
    except urllib.error.HTTPError as e:
        e.close()
        raise
    data = json.loads(body)
    if not isinstance(data, dict) or data.get("schema") != SCHEMA or "server" not in data:
        raise ValueError("not a status file")
    write_atomic(dest, data)


def section(errors, label, fn, default):
    """Run one part of the collection; a failure is recorded and the rest still runs."""
    try:
        return fn()
    except Exception as e:
        errors.append(label + ": " + type(e).__name__ + ": " + str(e)[:200])
        return default


def collect(cfg, run=run_cmd, now=None):
    t0 = time.monotonic()
    now = now or datetime.now(timezone.utc)
    errors = []
    status_dir = cfg["status_dir"]

    for p in cfg.get("pull", []):
        def do_pull(p=p):
            with open(p["token_file"]) as f:
                token = f.read().strip()
            pull(p["url"], token, os.path.join(status_dir, p["output"]))
        section(errors, "pull " + p["output"], do_pull, None)

    dbs = []
    for pg in cfg.get("postgres", []):
        dbs += section(errors, "postgres " + pg["container"],
                       lambda pg=pg: postgres_sizes(run, pg["container"], pg["user"]), [])

    data = {
        "schema": SCHEMA,
        "server": cfg["server"],
        "label": cfg.get("label", ""),
        "collected_at": now.isoformat(timespec="seconds"),
        "collected_at_ms": int(now.timestamp() * 1000),
        "uptime_s": section(errors, "uptime", uptime_s, None),
        "cpus": os.cpu_count(),
        "load": section(errors, "load", lambda: [round(x, 2) for x in os.getloadavg()], None),
        "memory": section(errors, "memory", memory, None),
        "disk": section(errors, "disk", disk, None),
        "containers": section(errors, "docker ps", lambda: containers(run, errors), []),
        "docker_df": section(errors, "docker df", lambda: docker_df(run), []),
        "sites": [dict(check_site(s["name"], s["url"]), open=s.get("open"), about=s.get("about"))
                  for s in cfg.get("sites", [])],
        "databases": dbs,
        # which buttons the page may show for this server (the agent checks the same list again)
        "actions": {"enabled": bool(cfg.get("agent")),
                    "restart": sorted(cfg.get("agent", {}).get("restart_allow", []))},
        "errors": errors,
    }
    if cfg.get("backups"):  # database backups (A1): small summary of status/backups.json for the rules
        import backup
        data["backups"] = section(errors, "backups", lambda: backup.status_summary(cfg), None)
    data["duration_ms"] = int((time.monotonic() - t0) * 1000)
    write_atomic(os.path.join(status_dir, cfg["output"]), data)
    return data


def main(argv):
    if len(argv) != 2:
        print("usage: collect.py CONFIG.json", file=sys.stderr)
        return 2
    with open(argv[1]) as f:
        cfg = json.load(f)
    data = collect(cfg)
    for e in data["errors"]:
        print("collector: " + e, file=sys.stderr)
    if cfg.get("history"):
        # 24-hour graphs (A1); like the alerts, a history problem never breaks the collection
        try:
            import history
            history.record(cfg)
        except Exception as e:
            print("history: %s: %s" % (type(e).__name__, e), file=sys.stderr)
    if cfg.get("alerts"):
        # after the status files are written; an alert problem never breaks the collection itself
        try:
            import alert
            note = alert.run(cfg)
            if note != "nothing to send":
                print("alerts: " + note, file=sys.stderr)
        except Exception as e:
            print("alerts: %s: %s" % (type(e).__name__, e), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
