#!/usr/bin/env python3
"""Mirvo simulator controls for the ops page (A1 only): read and set the simulator knobs, and the day schedule.

How it talks to Mirvo: the Mirvo api container already has OPS_TOKEN in its environment, so the token never
leaves the container. A FIXED Node script (SCRIPT below) runs inside it with `docker exec`; it reads
process.env.OPS_TOKEN and process.env.SIM_PATCH and calls the api on 127.0.0.1:4290 from inside
(GET /api/v1/ops/simulator without a patch, PUT with one). The script prints one JSON line: {http, body} or
{http: 0, error}. The patch is built here with json.dumps from validated values only and handed over as an
environment variable; nothing is ever put into the script text. Argument list, no shell, 15 s timeout.

Knobs (Mirvo side, server/src/simulator/control.ts): {paused: bool, rate: 0..4, 2 decimals}. The ops page
allows a narrower speed range from the config (rate_min .. rate_max).

Schedule: {enabled, start "HH:MM", end "HH:MM"} in the time zone from the config, in schedule_file (written by
the agent, read by sim_schedule.py and the collector). A window may cross midnight (22:00-06:00).

Config (config.a1.json):
  "simulator": {"container": "mirvo-api-1", "rate_min": 0.05, "rate_max": 1.0, "presets": [0.05, 0.12, 0.25],
                "schedule_file": "/srv/ops/status/sim-schedule.json", "tz": "Asia/Kolkata"}
Python standard library only.
"""

import json
import math
import os
import re
import subprocess
from datetime import timedelta, timezone

import collect

API_URL = "http://127.0.0.1:4290/api/v1/ops/simulator"
TIMEOUT_S = 15
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")  # container name: never an option
HHMM_RE = re.compile(r"^([01][0-9]|2[0-3]):([0-5][0-9])$")
DEFAULT_SCHEDULE = {"enabled": True, "start": "09:00", "end": "23:00"}
IST = timezone(timedelta(hours=5, minutes=30), "IST")  # India has no daylight saving time
STATE_FILE = "sim-schedule-state.json"  # in status_dir, written by sim_schedule.py

# Runs inside the Mirvo api container (Node 20: global fetch, AbortSignal.timeout). Fixed text: the only inputs
# are the two environment variables. It always exits 0 after printing one JSON line, so a non-zero exit of
# `docker exec` means docker itself failed (no such container, docker down).
SCRIPT = (
    "const p=process.env.SIM_PATCH;const t=process.env.OPS_TOKEN;"
    "const out=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');"
    "if(!t){out({http:0,error:'OPS_TOKEN is not set in the container'});}else{"
    "const o={method:p?'PUT':'GET',headers:{'X-Ops-Token':t},signal:AbortSignal.timeout(10000)};"
    "if(p){o.headers['Content-Type']='application/json';o.body=p;}"
    "fetch('" + API_URL + "',o)"
    ".then(async(r)=>out({http:r.status,body:(await r.text()).slice(0,20000)}))"
    ".catch((e)=>out({http:0,error:String((e&&e.message)||e).slice(0,200)}));}"
)


class SimError(Exception):
    """The simulator could not be read or set; the message is safe to show on the page."""


def settings(cfg):
    """The config's simulator section, or None (A2: not configured)."""
    s = cfg.get("simulator")
    return s if isinstance(s, dict) and s.get("container") else None


def command(container, patch=None):
    """The fixed docker exec argument list. patch: a dict of validated knob values, or None to read."""
    if not isinstance(container, str) or not NAME_RE.match(container):
        raise SimError("bad container name in the config")
    args = ["docker", "exec"]
    if patch is not None:
        args += ["-e", "SIM_PATCH=" + json.dumps(patch, separators=(",", ":"))]
    return args + [container, "node", "-e", SCRIPT]


def run_exec(cmd, timeout):
    """Run the docker exec. Returns stdout; raises SimError with docker's last error line on failure."""
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise SimError("timed out after %d s" % timeout)
    except OSError as e:
        raise SimError("could not run docker: %s" % type(e).__name__)
    if out.returncode != 0:
        last = (out.stderr or "").strip().splitlines()
        raise SimError("docker exec exit %d%s" % (out.returncode, (": " + last[-1][:200]) if last else ""))
    return out.stdout


def _api_error(body):
    try:
        data = json.loads(body)
    except (TypeError, ValueError):
        return ""
    if not isinstance(data, dict):
        return ""
    err = data.get("error")
    msg = err.get("message") if isinstance(err, dict) else data.get("message")
    return (": " + str(msg)[:200]) if msg else ""


def call(sim_cfg, patch=None, run=run_exec):
    """GET (patch None) or PUT the knobs. Returns {"knobs": {paused, rate}, "status": {...} or None}."""
    text = run(command(sim_cfg["container"], patch), TIMEOUT_S)
    lines = [ln for ln in (text or "").splitlines() if ln.strip()]
    try:
        data = json.loads(lines[-1])
        if not isinstance(data, dict):
            raise ValueError
    except (IndexError, ValueError):
        raise SimError("no answer from the script in the container")
    if data.get("error") or not data.get("http"):
        raise SimError("simulator API not reachable: %s" % str(data.get("error") or "unknown")[:200])
    if data["http"] != 200:
        raise SimError("simulator API answered %s%s" % (data["http"], _api_error(data.get("body"))))
    try:
        body = json.loads(data.get("body") or "")
        knobs = body["knobs"]
        paused, rate = knobs["paused"], knobs["rate"]
    except (ValueError, TypeError, KeyError):
        raise SimError("simulator API answer has no knobs")
    if not isinstance(paused, bool) or isinstance(rate, bool) or not isinstance(rate, (int, float)):
        raise SimError("simulator API answer has no knobs")
    status = body.get("status")
    return {"knobs": {"paused": paused, "rate": rate}, "status": status if isinstance(status, dict) else None}


# ---------- validation (the agent runs these on every request value) ----------

def check_rate(value, sim_cfg):
    """A speed from the page -> float rounded to 2 decimals within [rate_min, rate_max]; else ValueError."""
    lo, hi = float(sim_cfg.get("rate_min", 0.05)), float(sim_cfg.get("rate_max", 1.0))
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError("speed must be a number")
    if not lo <= value <= hi:
        raise ValueError("speed must be between %g and %g" % (lo, hi))
    return round(float(value), 2)


def check_schedule(value):
    """{enabled: bool, start: "HH:MM", end: "HH:MM"} exactly (24 h, start != end); else ValueError."""
    if not isinstance(value, dict) or set(value) != {"enabled", "start", "end"}:
        raise ValueError("schedule needs exactly enabled, start and end")
    if not isinstance(value["enabled"], bool):
        raise ValueError("enabled must be true or false")
    for k in ("start", "end"):
        if not isinstance(value[k], str) or not HHMM_RE.match(value[k]):
            raise ValueError("%s must be a 24-hour time HH:MM" % k)
    if value["start"] == value["end"]:
        raise ValueError("start and end must be different")
    return {"enabled": value["enabled"], "start": value["start"], "end": value["end"]}


# ---------- schedule file ----------

def read_schedule(path):
    """The saved schedule; DEFAULT_SCHEDULE when the file does not exist. A broken file raises ValueError
    (the runner then changes nothing)."""
    try:
        with open(path) as f:
            data = json.load(f)
    except FileNotFoundError:
        return dict(DEFAULT_SCHEDULE)
    if not isinstance(data, dict):
        raise ValueError("schedule file is not an object")
    sched = check_schedule({k: data.get(k) for k in ("enabled", "start", "end")})
    if isinstance(data.get("updated_at"), str):
        sched["updated_at"] = data["updated_at"]
    return sched


def write_schedule(path, sched, now):
    collect.write_atomic(path, {"schema": 1, **check_schedule(sched), "updated_at": now.isoformat(timespec="seconds")})


def minutes(hhmm):
    m = HHMM_RE.match(hhmm)
    return int(m.group(1)) * 60 + int(m.group(2))


def in_window(minute_of_day, start, end):
    """Is this minute inside [start, end)? A window with end before start crosses midnight."""
    s, e = minutes(start), minutes(end)
    if s < e:
        return s <= minute_of_day < e
    return minute_of_day >= s or minute_of_day < e


def zone(name):
    """(tzinfo, note). zoneinfo when its data is there, else a fixed +05:30 (IST, no daylight saving)."""
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo(name), None
    except Exception as e:  # ImportError (old Python), ZoneInfoNotFoundError (no tzdata), bad name
        return IST, "time zone %r not available (%s), using fixed +05:30" % (name, type(e).__name__)


# ---------- collector section ----------

def status_section(cfg, run=None):
    """For a1.json: {paused, rate, reporting, limits, tz, schedule, schedule_state, error}. Only reads (a GET
    through the fixed script). A failure goes into "error"; it never raises."""
    run = run or run_exec
    sim = settings(cfg)
    out = {"paused": None, "rate": None, "reporting": False,
           "limits": {"min": sim.get("rate_min", 0.05), "max": sim.get("rate_max", 1.0),
                      "presets": sim.get("presets", [])},
           "tz": sim.get("tz", "Asia/Kolkata"), "schedule": None, "schedule_state": None, "error": None}
    errors = []
    try:
        r = call(sim, None, run)
        out.update(paused=r["knobs"]["paused"], rate=r["knobs"]["rate"], reporting=r["status"] is not None)
    except SimError as e:
        errors.append(str(e))
    except Exception as e:
        errors.append("%s: %s" % (type(e).__name__, str(e)[:200]))
    try:
        out["schedule"] = read_schedule(sim.get("schedule_file") or os.path.join(cfg["status_dir"], "sim-schedule.json"))
    except (OSError, ValueError) as e:
        errors.append("schedule file: %s" % str(e)[:200])
    try:
        with open(os.path.join(cfg["status_dir"], STATE_FILE)) as f:
            st = json.load(f)
        out["schedule_state"] = {k: st.get(k) for k in ("window", "last_applied")} if isinstance(st, dict) else None
    except (OSError, ValueError):
        pass
    out["error"] = "; ".join(errors) or None
    return out

