#!/usr/bin/env python3
"""24-hour history for the ops page graphs and site uptime.

Called by collect.py after each collector pass (A1 only, config section "history"). For every server status file
it appends one compact sample when that file has a newer report than the last stored sample, drops samples older
than keep_hours, and writes status/history-<server>.json atomically. Python standard library only.

Config:  "history": {"servers": {"A1": "a1.json", "A2": "a2.json"}, "keep_hours": 24}

One sample (numbers rounded so a full day stays small):
  {"t": 1798783200, "mem": 41.2, "disk": 20.1, "load": 0.42, "cpu": 12.3, "sites": {"NeoCBS": 290, "Mirvo API": null}}
  t = report time in seconds, mem / disk = % used, load = 5-min load, cpu = sum of container cpu_pct,
  sites = answer time in ms, null when the site was down (no answer, error, or status 400 and up).
A reading the collector could not take is left out of the sample (the graph shows a gap, not a zero).
"""

import json
import os
import time

SCHEMA = 1
DEFAULT_KEEP_HOURS = 24


def load_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def site_ms(s):
    """Answer time in ms, or None when the site counts as down (same rule as rules.js siteLevel 'bad')."""
    if s.get("error") or s.get("status") is None or s.get("status") >= 400:
        return None
    return s.get("ms")


def sample(st):
    """One status JSON -> one compact sample, or None if it has no usable report time."""
    at = st.get("collected_at_ms") if isinstance(st, dict) else None
    if not isinstance(at, (int, float)):
        return None
    out = {"t": int(at // 1000)}
    mem = st.get("memory") or {}
    if mem.get("total_mb"):
        out["mem"] = round(100 - mem.get("available_mb", 0) * 100 / mem["total_mb"], 1)
    disk = st.get("disk") or {}
    if isinstance(disk.get("used_pct"), (int, float)):
        out["disk"] = round(disk["used_pct"], 1)
    load = st.get("load")
    if isinstance(load, list) and len(load) >= 2:
        out["load"] = round(load[1], 2)
    cpus = [c.get("cpu_pct") for c in st.get("containers") or [] if isinstance(c.get("cpu_pct"), (int, float))]
    if cpus:
        out["cpu"] = round(sum(cpus), 1)
    out["sites"] = {s["name"]: site_ms(s) for s in st.get("sites") or [] if s.get("name")}
    return out


def write_atomic(path, data):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w") as f:
        json.dump(data, f, separators=(",", ":"))
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def update(hist, st, now, keep_hours):
    """Pure step: old history (or None) + one status -> (new history, appended?)."""
    samples = []
    if isinstance(hist, dict) and hist.get("schema") == SCHEMA and isinstance(hist.get("samples"), list):
        samples = [s for s in hist["samples"] if isinstance(s, dict) and isinstance(s.get("t"), (int, float))]
    new = sample(st) if st is not None else None
    appended = False
    if new is not None and (not samples or new["t"] > samples[-1]["t"]):
        samples.append(new)
        appended = True
    cutoff = now - keep_hours * 3600
    samples = [s for s in samples if s["t"] >= cutoff]
    return {"schema": SCHEMA, "keep_hours": keep_hours, "samples": samples}, appended


def record(cfg, now=None):
    """One pass over the configured servers. Returns a short note (for logs and tests)."""
    hcfg = cfg["history"]
    now = now if now is not None else time.time()
    keep = hcfg.get("keep_hours", DEFAULT_KEEP_HOURS)
    status_dir = cfg["status_dir"]
    notes = []
    for server, fname in sorted(hcfg.get("servers", {}).items()):
        path = os.path.join(status_dir, "history-%s.json" % server.lower())
        old = load_json(path)
        st = load_json(os.path.join(status_dir, fname))
        hist, appended = update(old, st, now, keep)
        hist["server"] = server
        old_count = len(old["samples"]) if isinstance(old, dict) and isinstance(old.get("samples"), list) else -1
        if appended or old_count != len(hist["samples"]) or not isinstance(old, dict):
            write_atomic(path, hist)
        notes.append("%s %s (%d)" % (server, "+1" if appended else "same", len(hist["samples"])))
    return ", ".join(notes)
