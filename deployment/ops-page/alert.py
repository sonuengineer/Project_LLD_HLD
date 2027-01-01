#!/usr/bin/env python3
"""Telegram alerts for the ops page.

Runs after every collector pass (every minute). It evaluates the status files with the page's rules
(rules.py = www/rules.js) and sends ONE Telegram message per minute at most, listing what went wrong and what
got fixed. A problem is announced only when it is still there on the next checks (bad: 2 in a row, warn: 5),
so one slow answer does not wake anybody. Fixed problems are announced once, with how long they lasted.
At most MAX_PER_HOUR messages an hour; the rest waits.

The A2 also runs it, only to watch the A1 from outside (if the A1 is down, the A1 can not send anything).

Setup (on the server, after messaging the bot once in Telegram):
  python3 alert.py setup TOKEN_FILE /srv/ops/auth/telegram.json
"""

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

import rules

NEED = {"bad": 2, "warn": 5}  # checks in a row before a problem is announced
MAX_PER_HOUR = 12
API = "https://api.telegram.org/bot%s/%s"


def load_json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data, mode=0o644):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=1)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def telegram_call(token, method, params, timeout=15):
    data = urllib.parse.urlencode(params).encode()
    req = urllib.request.Request(API % (token, method), data=data, headers={"User-Agent": "ops-alert/1"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = json.loads(resp.read(200_000))
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read(10_000))
        except ValueError:
            body = {"ok": False, "description": "HTTP %d" % e.code}
        finally:
            e.close()
    if not body.get("ok"):
        raise RuntimeError("telegram: " + str(body.get("description", "failed"))[:200])
    return body.get("result")


def send(tel, text):
    telegram_call(tel["token"], "sendMessage",
                  {"chat_id": tel["chat_id"], "text": text, "disable_web_page_preview": "true"})


def current_problems(acfg, status_dir, now_ms, check_site):
    """-> {id: {"server", "level", "text"}} for everything that is not ok right now."""
    out = {}
    for server, filename in acfg.get("servers", {}).items():
        st = load_json(os.path.join(status_dir, filename))
        for p in rules.evaluate(st, now_ms)["problems"]:
            out[server + "/" + p["key"]] = {"server": server, "level": p["level"], "text": p["text"]}
    for w in acfg.get("watch", []):
        r = check_site(w["name"], w["url"])
        if rules.site_level(r) == "bad":
            detail = r["status"] if r["status"] is not None else r["error"]
            out["watch/" + w["name"]] = {"server": w.get("server", "watch"), "level": "bad",
                                         "text": "%s unreachable (%s)" % (w["name"], detail)}
    return out


def plan(state, problems, now):
    """Pure: old state + what is wrong now -> (new state, events). Events are ("problem"|"resolved", id).
    The new state does not yet mark anything as sent; apply() does that once Telegram said ok."""
    old = state.get("active", {})
    waiting = state.get("resolved", {})  # fixed, but the "fixed" message has not gone out yet
    active, events = {}, []
    for pid, p in problems.items():
        rec = dict(old.get(pid) or waiting.get(pid) or {"first": now, "count": 0, "notified": None})
        rec.pop("ended", None)
        rec.update(server=p["server"], level=p["level"], text=p["text"], count=rec["count"] + 1)
        active[pid] = rec
        worse = rec["notified"] is None or rules.LEVELS.index(p["level"]) > rules.LEVELS.index(rec["notified"])
        if rec["count"] >= NEED[p["level"]] and worse:
            events.append(("problem", pid))
    pending = dict(state.get("resolved", {}))
    for pid, rec in old.items():
        if pid not in problems and rec.get("notified"):
            pending[pid] = dict(rec, ended=now)
    for pid in pending:
        if pid not in problems:
            events.append(("resolved", pid))
        # came back before the "fixed" message went out: it is simply still active
    pending = {k: v for k, v in pending.items() if k not in problems}
    new = dict(state, active=active, resolved=pending)
    return new, events


def apply(state, events):
    for kind, pid in events:
        if kind == "problem":
            state["active"][pid]["notified"] = state["active"][pid]["level"]
        else:
            state["resolved"].pop(pid, None)
    return state


def minutes(seconds):
    m = max(1, int(round(seconds / 60)))
    return "%d min" % m if m < 120 else "%.1f h" % (m / 60)


def message(state, events, link):
    groups = {}
    for kind, pid in events:
        rec = state["active"][pid] if kind == "problem" else state["resolved"][pid]
        groups.setdefault((rec["server"], kind), []).append(rec)
    parts = []
    for (server, kind) in sorted(groups, key=lambda k: (k[1] != "problem", k[0])):
        recs = groups[(server, kind)]
        if kind == "problem":
            head = "%s -- PROBLEM" % server if any(r["level"] == "bad" for r in recs) else "%s -- take a look" % server
            lines = ["- " + r["text"] for r in recs]
        else:
            head = "%s -- fixed" % server
            lines = ["- %s (lasted %s)" % (r["text"], minutes(r["ended"] - r["first"])) for r in recs]
        parts.append("\n".join([head] + lines))
    if link:
        parts.append(link)
    return "\n\n".join(parts)


def run(cfg, now=None, send_fn=send, check_site=None):
    """One pass. Returns a short note of what happened (for logs and tests)."""
    import collect
    acfg = cfg["alerts"]
    now = now if now is not None else time.time()
    tel = load_json(acfg["telegram_file"])
    state_path = os.path.join(cfg["status_dir"], acfg.get("state_file", "alert-state.json"))
    state = load_json(state_path, {}) or {}
    problems = current_problems(acfg, cfg["status_dir"], int(now * 1000), check_site or collect.check_site)
    state, events = plan(state, problems, now)
    state["enabled"] = bool(tel)
    state["checked_at"] = datetime.fromtimestamp(now, timezone.utc).isoformat(timespec="seconds")
    note = "nothing to send"
    if events and tel:
        sent = [t for t in state.get("sent", []) if now - t < 3600]
        if len(sent) >= MAX_PER_HOUR:
            note = "held back: %d messages in the last hour" % len(sent)
        else:
            try:
                send_fn(tel, message(state, events, acfg.get("link")))
                state = apply(state, events)
                sent.append(now)
                state["last_sent"] = state["checked_at"]
                state["last_error"] = None
                note = "sent %d change(s)" % len(events)
            except Exception as e:  # kept unsent: the next pass tries again
                state["last_error"] = str(e)[:200]
                note = "send failed: " + state["last_error"]
        state["sent"] = sent
    elif events:
        note = "telegram not set up"
    write_json(state_path, state)
    return note


def send_test(cfg):
    """For the page's "Send test alert" button. -> (ok, message)."""
    tel = load_json(cfg["alerts"]["telegram_file"])
    if not tel:
        return False, "Telegram is not set up yet"
    send(tel, "Test from Server Control (%s): alerts reach this chat." % cfg["server"])
    return True, "Test message sent"


def setup(token_file, out_file):
    with open(token_file) as f:
        token = f.read().strip()
    me = telegram_call(token, "getMe", {})
    updates = telegram_call(token, "getUpdates", {"limit": 50}) or []
    chats = [u["message"]["chat"] for u in updates if "message" in u and u["message"]["chat"].get("type") == "private"]
    if not chats:
        print("No message found. Open the bot @%s in Telegram, press Start, send 'hi', then run this again."
              % me.get("username"), file=sys.stderr)
        return 1
    chat = chats[-1]
    write_json(out_file, {"token": token, "chat_id": chat["id"], "bot": me.get("username")}, mode=0o600)
    send({"token": token, "chat_id": chat["id"]}, "Server Control is connected. Alerts for A1 and A2 come here.")
    print("connected: bot @%s -> chat of %s" % (me.get("username"), chat.get("first_name", "?")))
    return 0


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "setup":
        sys.exit(setup(sys.argv[2], sys.argv[3]))
    print(__doc__, file=sys.stderr)
    sys.exit(2)
