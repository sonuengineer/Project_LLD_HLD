"""Python rules (rules.py) against the shared cases, plus the texts the Telegram messages use.
Run: python -m unittest discover -s deployment/ops-page/test"""

import json
import os
import sys
import unittest

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, ".."))
import rules  # noqa: E402

with open(os.path.join(HERE, "fixtures", "rules-cases.json")) as f:
    CASES = json.load(f)["cases"]


class SharedCases(unittest.TestCase):
    def test_same_answers_as_the_page(self):
        for case in CASES:
            with self.subTest(case["name"]):
                r = rules.evaluate(case["status"], case["now_ms"])
                self.assertEqual(r["level"], case["level"])
                self.assertEqual([[p["level"], p["key"]] for p in r["problems"]], case["problems"])


class Texts(unittest.TestCase):
    NOW = CASES[0]["now_ms"]

    def text(self, **over):
        st = dict(CASES[0]["status"], **over)
        return [p["text"] for p in rules.evaluate(st, self.NOW)["problems"]]

    def test_numbers_print_like_the_page(self):
        self.assertEqual(self.text(disk={"used_pct": 85.0}), ["Disk 85% full"])
        self.assertEqual(self.text(disk={"used_pct": 91.5}), ["Disk 91.5% full"])
        self.assertEqual(self.text(collected_at_ms=self.NOW - 330000), ["No report for 6 min"])  # 5.5 -> 6
        self.assertEqual(self.text(docker_df=[{"type": "Build Cache", "size_bytes": 5_600_000_000}]),
                         ["Build cache 5.6 GB"])

    def test_site_and_container_texts(self):
        self.assertEqual(self.text(sites=[{"name": "Voice", "status": 502, "ms": 4, "error": None}]),
                         ["Voice down (502)"])
        self.assertEqual(self.text(sites=[{"name": "V", "status": None, "ms": 9, "error": "URLError: x"}]),
                         ["V down (URLError: x)"])
        self.assertEqual(self.text(containers=[{"name": "old", "state": "exited", "exit_code": 137}]),
                         ["old: exited (code 137)"])

    def test_certificate_texts_match_the_page(self):
        def cert(days):
            return self.text(sites=[{"name": "Shop", "status": 200, "ms": 5, "error": None,
                                     "cert_host": "shop.test", "cert_days": days}])
        self.assertEqual(cert(9.7), ["Certificate for shop.test expires in 9 days"])
        self.assertEqual(cert(1.2), ["Certificate for shop.test expires in 1 day"])
        self.assertEqual(cert(0.4), ["Certificate for shop.test expires within a day"])
        self.assertEqual(cert(-2), ["Certificate for shop.test has expired"])
        self.assertEqual(cert(None), [])
        self.assertIsNone(rules.cert_level(True))  # JSON true is not a number of days
        self.assertEqual((rules.cert_level(14), rules.cert_level(13.9), rules.cert_level(4.99)), ("ok", "warn", "bad"))

    def test_format_bytes(self):
        self.assertEqual(rules.format_bytes(None), "-")
        self.assertEqual(rules.format_bytes(999), "999 B")
        self.assertEqual(rules.format_bytes(1_594_000_000), "1.6 GB")
        self.assertEqual(rules.format_bytes(553_000_000), "553 MB")


if __name__ == "__main__":
    unittest.main()
