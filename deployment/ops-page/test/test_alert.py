"""Alert tests: when a message goes out and when not (2 / 5 checks in a row), the "fixed" message, retry after a
failed send, the hourly cap, watching the other server, and the test button. Telegram is faked.
Run: python -m unittest discover -s deployment/ops-page/test"""

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import agent  # noqa: E402
import alert  # noqa: E402

T0 = 1_798_783_200.0  # 2027-01-01 06:00 UTC


def status(server="A1", at=T0, **over):
    st = {"schema": 1, "server": server, "collected_at_ms": int(at * 1000), "cpus": 2, "load": [0.1, 0.1, 0.1],
          "memory": {"total_mb": 1000, "available_mb": 800}, "disk": {"used_pct": 20},
          "containers": [{"name": "api", "state": "running", "health": "healthy", "restarts": 0,
                          "started_at": "2026-12-30T00:00:00Z", "mem_pct": 10}],
          "docker_df": [], "sites": [{"name": "Shop", "status": 200, "ms": 50, "error": None}], "errors": []}
    st.update(over)
    return st


class Sink:
    def __init__(self, fail=False):
        self.messages = []
        self.fail = fail

    def __call__(self, tel, text):
        if self.fail:
            raise RuntimeError("telegram: network down")
        self.messages.append(text)


class Runner(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        d = self.dir.name
        self.tel = os.path.join(d, "telegram.json")
        with open(self.tel, "w") as f:
            json.dump({"token": "t", "chat_id": 1}, f)
        self.cfg = {"server": "A1", "status_dir": d,
                    "alerts": {"telegram_file": self.tel, "servers": {"A1": "a1.json"}, "link": "https://ops.test"}}
        self.sink = Sink()
        self.now = T0

    def tearDown(self):
        self.dir.cleanup()

    def tick(self, st, sink=None, minutes=1, **kw):
        """One collector minute: write the status, run the alerts."""
        self.now += 60 * minutes
        if st is not None:
            st = dict(st, collected_at_ms=int(self.now * 1000))
            with open(os.path.join(self.dir.name, "a1.json"), "w") as f:
                json.dump(st, f)
        return alert.run(self.cfg, now=self.now, send_fn=sink or self.sink, **kw)

    def state(self):
        with open(os.path.join(self.dir.name, "alert-state.json")) as f:
            return json.load(f)


class WhenToSend(Runner):
    def test_healthy_sends_nothing(self):
        for _ in range(10):
            self.assertEqual(self.tick(status()), "nothing to send")
        self.assertEqual(self.sink.messages, [])
        self.assertTrue(self.state()["enabled"])

    def test_a_down_site_is_sent_on_the_second_check_once(self):
        down = status(sites=[{"name": "Shop", "status": 502, "ms": 40, "error": None}])
        self.tick(down)
        self.assertEqual(self.sink.messages, [])  # one bad check is not enough
        self.tick(down)
        self.assertEqual(len(self.sink.messages), 1)
        self.assertIn("A1 -- PROBLEM", self.sink.messages[0])
        self.assertIn("- Shop down (502)", self.sink.messages[0])
        self.assertIn("https://ops.test", self.sink.messages[0])
        for _ in range(5):
            self.tick(down)
        self.assertEqual(len(self.sink.messages), 1)  # not repeated while it stays down

    def test_fixed_is_sent_with_how_long_it_lasted(self):
        down = status(sites=[{"name": "Shop", "status": 502, "ms": 40, "error": None}])
        for _ in range(6):
            self.tick(down)
        self.tick(status())
        self.assertEqual(len(self.sink.messages), 2)
        self.assertIn("A1 -- fixed", self.sink.messages[1])
        self.assertIn("- Shop down (502) (lasted 6 min)", self.sink.messages[1])
        self.tick(status())
        self.assertEqual(len(self.sink.messages), 2)

    def test_a_blip_is_never_sent(self):
        self.tick(status(sites=[{"name": "Shop", "status": 502, "ms": 40, "error": None}]))
        self.tick(status())
        self.tick(status())
        self.assertEqual(self.sink.messages, [])

    def test_a_warning_needs_five_checks(self):
        full = status(disk={"used_pct": 85})
        for _ in range(4):
            self.tick(full)
        self.assertEqual(self.sink.messages, [])
        self.tick(full)
        self.assertEqual(len(self.sink.messages), 1)
        self.assertIn("A1 -- take a look", self.sink.messages[0])

    def test_warning_that_gets_worse_is_sent_again(self):
        for _ in range(5):
            self.tick(status(disk={"used_pct": 85}))
        for _ in range(2):
            self.tick(status(disk={"used_pct": 95}))
        self.assertEqual(len(self.sink.messages), 2)
        self.assertIn("Disk 95% full", self.sink.messages[1])
        self.assertIn("PROBLEM", self.sink.messages[1])

    def test_one_message_lists_several_changes(self):
        bad = status(disk={"used_pct": 95}, containers=[{"name": "api", "state": "exited", "exit_code": 1}])
        self.tick(bad)
        self.tick(bad)
        self.assertEqual(len(self.sink.messages), 1)
        self.assertIn("Disk 95% full", self.sink.messages[0])
        self.assertIn("api: exited (code 1)", self.sink.messages[0])

    def test_a_certificate_near_its_end_is_announced_like_any_problem(self):
        def shop(days):
            return status(sites=[{"name": "Shop", "status": 200, "ms": 50, "error": None,
                                  "cert_host": "shop.test", "cert_days": days, "cert_error": None}])
        for _ in range(5):
            self.tick(shop(12.5))  # warn: needs 5 checks
        self.assertEqual(len(self.sink.messages), 1)
        self.assertIn("A1 -- take a look", self.sink.messages[0])
        self.assertIn("- Certificate for shop.test expires in 12 days", self.sink.messages[0])
        for _ in range(2):
            self.tick(shop(4.9))  # worse: bad, sent again after 2 checks
        self.assertEqual(len(self.sink.messages), 2)
        self.assertIn("A1 -- PROBLEM", self.sink.messages[1])
        self.assertIn("A1/cert:shop.test", self.state()["active"])
        self.tick(shop(89.9))  # renewed
        self.assertIn("A1 -- fixed", self.sink.messages[2])

    def test_a_server_that_stops_reporting_is_a_problem(self):
        self.tick(status())
        self.tick(None, minutes=4)  # no new status file for 4 minutes
        self.tick(None)
        self.assertIn("No report for", self.sink.messages[0])


class Failures(Runner):
    def test_failed_send_is_retried_next_minute(self):
        down = status(sites=[{"name": "Shop", "status": 502, "ms": 40, "error": None}])
        self.tick(down)
        note = self.tick(down, sink=Sink(fail=True))
        self.assertIn("send failed", note)
        self.assertIn("network down", self.state()["last_error"])
        self.tick(down)
        self.assertEqual(len(self.sink.messages), 1)
        self.assertIsNone(self.state()["last_error"])

    def test_fixed_message_is_retried_too(self):
        down = status(sites=[{"name": "Shop", "status": 502, "ms": 40, "error": None}])
        self.tick(down)
        self.tick(down)
        self.tick(status(), sink=Sink(fail=True))
        self.tick(status())
        self.assertEqual(len(self.sink.messages), 2)
        self.assertIn("fixed", self.sink.messages[1])

    def test_comes_back_before_the_fixed_message_went_out(self):
        down = status(sites=[{"name": "Shop", "status": 502, "ms": 40, "error": None}])
        self.tick(down)
        self.tick(down)
        self.tick(status(), sink=Sink(fail=True))  # fixed, but the message failed
        self.tick(down)  # down again: still the same problem, nothing new to say
        self.tick(down)
        self.assertEqual(len(self.sink.messages), 1)

    def test_hourly_cap(self):
        flappy_down = status(sites=[{"name": "Shop", "status": 502, "ms": 40, "error": None}])
        notes = []
        for _ in range(15):  # 45 minutes of down / down / up: 30 changes, all inside one hour
            notes += [self.tick(flappy_down), self.tick(flappy_down), self.tick(status())]
        self.assertEqual(len(self.sink.messages), alert.MAX_PER_HOUR)
        self.assertIn("held back: 12 messages in the last hour", notes)
        # 12 messages = 6 problem + 6 fixed: nothing announced is left open; flaps never announced are dropped
        self.assertEqual(self.state()["resolved"], {})
        self.tick(status(), minutes=60)
        self.tick(flappy_down)
        self.tick(flappy_down)  # an hour later the cap is free again
        self.assertEqual(len(self.sink.messages), alert.MAX_PER_HOUR + 1)

    def test_not_set_up_sends_nothing_but_keeps_state(self):
        os.remove(self.tel)
        down = status(sites=[{"name": "Shop", "status": 502, "ms": 40, "error": None}])
        self.tick(down)
        self.assertEqual(self.tick(down), "telegram not set up")
        self.assertFalse(self.state()["enabled"])


class Watch(Runner):
    def test_the_a2_watches_the_a1_from_outside(self):
        self.cfg["alerts"] = {"telegram_file": self.tel, "servers": {},
                              "watch": [{"name": "A1 ops page", "server": "A1", "url": "https://a1.test/login"}]}
        answers = iter([{"status": None, "error": "URLError: refused"}] * 2 + [{"status": 200, "error": None}])

        def check(name, url):
            return dict(next(answers), name=name, url=url, ms=10)

        self.tick(None, check_site=check)
        self.tick(None, check_site=check)
        self.tick(None, check_site=check)
        self.assertEqual(len(self.sink.messages), 2)
        self.assertIn("A1 ops page unreachable (URLError: refused)", self.sink.messages[0])
        self.assertIn("A1 -- fixed", self.sink.messages[1])


class TestButton(unittest.TestCase):
    def test_agent_action_uses_the_alert_test(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = {"server": "A1", "status_dir": d, "output": "a1.json", "agent": {"restart_allow": []}}
            a = agent.Agent(cfg, run=lambda c, t: self.fail("no command for a test alert"), collect_fn=lambda: None)
            a.alert_test = lambda: (True, "Test message sent")
            self.assertEqual(a.handle("A1", "test-alert", None)["message"], "Test message sent")
            self.assertIsNone(agent.build_command("test-alert", None, set()))
            a2 = agent.Agent(cfg, run=lambda c, t: "", collect_fn=lambda: None)
            r = a2.handle("A1", "test-alert", None)
            self.assertEqual((r["ok"], r["message"]), (False, "alerts are not configured on A1"))


if __name__ == "__main__":
    unittest.main()
