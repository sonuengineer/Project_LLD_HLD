#!/usr/bin/env python3
"""Simulator day schedule (A1): started every 5 minutes by ops-sim-schedule.timer.

Edge-triggered. It remembers in status/sim-schedule-state.json which side of the window it last applied
("inside" / "outside") and for which schedule. Only when that changes does it act:

- the window is entered -> paused = false (the simulator runs)
- the window is left    -> paused = true
- otherwise             -> nothing; so an On / Off pressed on the page holds until the next boundary.

A saved schedule that differs from the one in the state file (new times, just enabled) counts as a change and
is applied once at the next pass. The first run after install applies the current window once. A disabled
schedule changes nothing. A failed call keeps the old state, so the next pass (5 min later) tries again.

Usage: python3 sim_schedule.py /srv/ops/config.json      (exit 0 = nothing to do or applied, 1 = error)
Python standard library only.
"""

import json
import os
import sys
from datetime import datetime, timezone

import collect
import simulator
from backup import Busy, Lock

LOCK_FILE = ".sim-schedule.lock"  # in status_dir


def window_side(sched, local_now):
    return "inside" if simulator.in_window(local_now.hour * 60 + local_now.minute, sched["start"], sched["end"]) \
        else "outside"


def decide(sched, state, local_now):
    """Pure: (schedule, stored state or None, local time) -> (side or None, paused to set or None).
    side None = schedule disabled."""
    if not sched["enabled"]:
        return None, None
    side = window_side(sched, local_now)
    key = {k: sched[k] for k in ("enabled", "start", "end")}
    if state and state.get("window") == side and state.get("schedule") == key:
        return side, None
    return side, side == "outside"


def read_state(path):
    try:
        with open(path) as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def run(cfg, run_exec=simulator.run_exec, now=None):
    """One pass. Returns (ok, message). Raises Busy when another pass holds the lock."""
    sim = simulator.settings(cfg)
    if not sim:
        return False, "simulator is not configured on " + cfg["server"]
    now = now or datetime.now(timezone.utc)
    tz, note = simulator.zone(sim.get("tz", "Asia/Kolkata"))
    status_dir = cfg["status_dir"]
    state_path = os.path.join(status_dir, simulator.STATE_FILE)
    with Lock(os.path.join(status_dir, LOCK_FILE)):
        try:
            sched = simulator.read_schedule(sim.get("schedule_file") or os.path.join(status_dir, "sim-schedule.json"))
        except (OSError, ValueError) as e:
            return False, "schedule file unreadable, nothing changed: %s" % str(e)[:200]
        state = read_state(state_path)
        local = now.astimezone(tz)
        side, paused = decide(sched, state, local)
        key = {k: sched[k] for k in ("enabled", "start", "end")}
        prefix = (note + "; ") if note else ""
        if side is None:
            if not state or state.get("schedule") != key:
                collect.write_atomic(state_path, {"schema": 1, "window": None, "schedule": key,
                                                  "last_applied": (state or {}).get("last_applied")})
            return True, prefix + "schedule is off, nothing changed"
        if paused is None:
            return True, prefix + "%s the window %s-%s, nothing to change" % (side, sched["start"], sched["end"])
        try:
            simulator.call(sim, {"paused": paused}, run_exec)
        except simulator.SimError as e:
            # keep the old state: the next pass tries again
            return False, prefix + "could not %s the simulator: %s" % ("pause" if paused else "start", e)
        applied = {"at": now.isoformat(timespec="seconds"), "paused": paused,
                   "local": local.strftime("%H:%M")}
        collect.write_atomic(state_path, {"schema": 1, "window": side, "schedule": key, "last_applied": applied})
        return True, prefix + "%s the window %s-%s: simulator %s" % (
            side, sched["start"], sched["end"], "paused" if paused else "started")


def main(argv):
    if len(argv) != 2:
        print("usage: sim_schedule.py CONFIG.json", file=sys.stderr)
        return 2
    with open(argv[1]) as f:
        cfg = json.load(f)
    try:
        ok, msg = run(cfg)
    except Busy:
        ok, msg = True, "another schedule pass is running, skipped"
    print("sim-schedule: " + msg, file=sys.stderr)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
