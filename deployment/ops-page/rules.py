"""Same rules as www/rules.js, in Python, for the Telegram alerts.

test/fixtures/rules-cases.json is run by both test suites (node and python) and checks that both give the
same level and the same problem keys for the same status. Change one side -> change the other and the cases.
"""

from datetime import datetime

LIMITS = {
    "stale_ms": 3 * 60 * 1000,
    "disk_warn_pct": 80,
    "disk_bad_pct": 90,
    "mem_warn_pct": 10,
    "mem_bad_pct": 5,
    "load_warn_per_cpu": 2,
    "container_mem_warn_pct": 90,
    "site_slow_ms": 3000,
    "build_cache_warn_bytes": 5 * 1000 ** 3,
    "recent_restart_ms": 60 * 60 * 1000,
    "backup_warn_ms": 26 * 60 * 60 * 1000,  # daily backup: one missed run + slack
    "backup_bad_ms": 50 * 60 * 60 * 1000,
    "cert_warn_days": 14,  # Caddy renews at about 30 days left, so under 14 means renewal keeps failing
    "cert_bad_days": 5,
}
LEVELS = ["ok", "warn", "bad"]


def _worst(a, b):
    return b if LEVELS.index(b) > LEVELS.index(a) else a


def _num(x):
    """85.0 -> '85', 85.5 -> '85.5' (how JavaScript prints numbers)."""
    return str(int(x)) if isinstance(x, float) and x.is_integer() else str(x)


def _round(x):
    """JavaScript Math.round (halves go up)."""
    import math
    return int(math.floor(x + 0.5))


def _parse_ms(text):
    try:
        return datetime.fromisoformat((text or "").replace("Z", "+00:00")).timestamp() * 1000
    except ValueError:
        return None


def is_finished_job(c):
    return c.get("state") == "exited" and c.get("exit_code") == 0


def container_level(c, now_ms, limits=LIMITS):
    if is_finished_job(c):
        return "ok"
    if c.get("state") != "running":
        return "bad"
    if c.get("health") == "unhealthy":
        return "bad"
    if c.get("health") == "starting":
        return "warn"
    if c.get("mem_pct") is not None and c["mem_pct"] >= limits["container_mem_warn_pct"]:
        return "warn"
    started = _parse_ms(c.get("started_at"))
    if started is not None and now_ms - started < limits["recent_restart_ms"] and (c.get("restarts") or 0) > 0:
        return "warn"
    return "ok"


def site_level(s, limits=LIMITS):
    if s.get("error") or s.get("status") is None or s["status"] >= 400:
        return "bad"
    if s.get("ms", 0) > limits["site_slow_ms"]:
        return "warn"
    return "ok"


def backup_level(b, now_ms, limits=LIMITS):
    """One database's backup entry -> ok / warn (missing or over 26 h old) / bad (over 50 h)."""
    at = _parse_ms(b.get("at"))
    if at is None:
        return "warn"
    if now_ms - at > limits["backup_bad_ms"]:
        return "bad"
    if now_ms - at > limits["backup_warn_ms"]:
        return "warn"
    return "ok"


def cert_level(days, limits=LIMITS):
    """Days left on a site's TLS certificate -> ok / warn (under 14) / bad (under 5); not a number -> None."""
    if isinstance(days, bool) or not isinstance(days, (int, float)) or days != days:  # days != days: NaN
        return None
    if days < limits["cert_bad_days"]:
        return "bad"
    if days < limits["cert_warn_days"]:
        return "warn"
    return "ok"


def cert_text(host, days):
    import math
    if days <= 0:
        return "Certificate for %s has expired" % host
    n = int(math.floor(days))
    if n < 1:
        return "Certificate for %s expires within a day" % host
    return "Certificate for %s expires in %d day%s" % (host, n, "" if n == 1 else "s")


def format_bytes(n):
    if n is None:
        return "-"
    units = ["B", "KB", "MB", "GB", "TB"]
    i, v = 0, float(n)
    while v >= 1000 and i < len(units) - 1:
        v /= 1000
        i += 1
    return ("%d" % _round(v) if v >= 100 or i == 0 else "%.1f" % v) + " " + units[i]


def evaluate(st, now_ms, limits=LIMITS):
    """One server's status -> {"level", "problems": [{"level", "key", "text"}]}."""
    problems = []

    def add(level, key, text):
        problems.append({"level": level, "key": key, "text": text})

    if not st:
        return {"level": "bad", "problems": [{"level": "bad", "key": "missing", "text": "No status file yet"}]}

    age = now_ms - st["collected_at_ms"]
    if age > limits["stale_ms"]:
        add("bad", "stale", "No report for %d min" % _round(age / 60000))

    d = st.get("disk")
    if d:
        if d["used_pct"] >= limits["disk_bad_pct"]:
            add("bad", "disk", "Disk %s%% full" % _num(d["used_pct"]))
        elif d["used_pct"] >= limits["disk_warn_pct"]:
            add("warn", "disk", "Disk %s%% full" % _num(d["used_pct"]))

    m = st.get("memory")
    if m and m.get("total_mb", 0) > 0:
        avail = m["available_mb"] * 100 / m["total_mb"]
        if avail < limits["mem_bad_pct"]:
            add("bad", "memory", "Only %d%% memory free" % _round(avail))
        elif avail < limits["mem_warn_pct"]:
            add("warn", "memory", "Only %d%% memory free" % _round(avail))

    if st.get("load") and st.get("cpus") and st["load"][1] / st["cpus"] > limits["load_warn_per_cpu"]:
        add("warn", "load", "High load %s on %s CPUs" % (_num(st["load"][1]), st["cpus"]))

    for c in st.get("containers") or []:
        lvl = container_level(c, now_ms, limits)
        if lvl == "ok":
            continue
        if c.get("state") != "running":
            why = "%s (code %s)" % (c.get("state"), c["exit_code"]) if c.get("exit_code") is not None else c.get("state")
        elif c.get("health") in ("unhealthy", "starting"):
            why = c["health"]
        elif c.get("mem_pct") is not None and c["mem_pct"] >= limits["container_mem_warn_pct"]:
            why = "memory %s%% of limit" % _num(c["mem_pct"])
        else:
            why = "restarted recently"
        add(lvl, "container:" + c["name"], "%s: %s" % (c["name"], why))

    for s in st.get("sites") or []:
        lvl = site_level(s, limits)
        if lvl == "bad":
            detail = s.get("status") if s.get("status") is not None else s.get("error")
            add("bad", "site:" + s["name"], "%s down (%s)" % (s["name"], detail))
        elif lvl == "warn":
            add("warn", "site:" + s["name"], "%s slow (%s ms)" % (s["name"], s["ms"]))

    cert_hosts = set()  # two sites on one host share one certificate: one problem per host
    for s in st.get("sites") or []:
        lvl = cert_level(s.get("cert_days"), limits)
        if lvl is None or not s.get("cert_host") or s["cert_host"] in cert_hosts:
            continue
        cert_hosts.add(s["cert_host"])
        if lvl != "ok":
            add(lvl, "cert:" + s["cert_host"], cert_text(s["cert_host"], s["cert_days"]))

    cache = next((r for r in st.get("docker_df") or [] if r.get("type") == "Build Cache"), None)
    if cache and (cache.get("size_bytes") or 0) >= limits["build_cache_warn_bytes"]:
        add("warn", "build-cache", "Build cache " + format_bytes(cache["size_bytes"]))

    b = st.get("backups")
    if b:
        for db in b.get("databases") or []:
            lvl = backup_level(db, now_ms, limits)
            if lvl == "ok":
                continue
            at = _parse_ms(db.get("at"))
            text = ("No backup of %s yet" % db["name"] if at is None
                    else "Backup of %s is %d h old" % (db["name"], _round((now_ms - at) / 3600000)))
            add(lvl, "backup:" + db["name"], text)
        if b.get("error"):
            add("warn", "backup-error", "Last backup run failed: " + b["error"])

    for e in st.get("errors") or []:
        add("warn", "collector:" + e.split(":")[0], "Collector: " + e)

    level = "ok"
    for p in problems:
        level = _worst(level, p["level"])
    return {"level": level, "problems": problems}
