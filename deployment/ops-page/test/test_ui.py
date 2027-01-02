"""Views and sections (10.14): index.html has an accessible tab list with one panel per view, no inline script or
style (the CSP allows neither), no id that equals a view name (the browser would jump to it on #a1), and the page
files are ASCII. The logic itself is tested in ui.test.mjs.
Run: python -m unittest discover -s deployment/ops-page/test"""

import os
import re
import unittest
from html.parser import HTMLParser

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
WWW = os.path.join(ROOT, "www")
VIEWS = ["overview", "a1", "a2", "activity"]


def read(name):
    with open(os.path.join(WWW, name), encoding="utf-8") as f:
        return f.read()


class Collect(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags = []  # (tag, attrs dict)

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))

    handle_startendtag = handle_starttag


def parse(name):
    p = Collect()
    p.feed(read(name))
    return p.tags


class TabsMarkupTest(unittest.TestCase):
    def setUp(self):
        self.tags = parse("index.html")

    def by_role(self, role):
        return [a for t, a in self.tags if a.get("role") == role]

    def test_one_tablist_with_the_four_views_in_order(self):
        self.assertEqual(len(self.by_role("tablist")), 1)
        tabs = self.by_role("tab")
        self.assertEqual([t["href"] for t in tabs], [f"#{v}" for v in VIEWS])
        self.assertEqual([t["id"] for t in tabs], [f"tab-{v}" for v in VIEWS])
        # exactly one selected and reachable with Tab; the others use the arrow keys (roving tabindex)
        self.assertEqual([t["aria-selected"] for t in tabs], ["true", "false", "false", "false"])
        self.assertNotIn("tabindex", tabs[0])
        self.assertEqual([t.get("tabindex") for t in tabs[1:]], ["-1", "-1", "-1"])

    def test_each_tab_controls_its_panel(self):
        tabs = {t["id"]: t for t in self.by_role("tab")}
        panels = self.by_role("tabpanel")
        self.assertEqual([p["id"] for p in panels], [f"panel-{v}" for v in VIEWS])
        for p in panels:
            tab = tabs[p["aria-labelledby"]]
            self.assertEqual(tab["aria-controls"], p["id"])
        # only the default view is visible before the script runs
        self.assertEqual(["hidden" in p for p in panels], [False, True, True, True])

    def test_every_tab_has_a_status_badge(self):
        badges = [a["data-badge"] for t, a in self.tags if "data-badge" in a]
        self.assertEqual(badges, VIEWS)

    def test_no_id_equals_a_view_name(self):
        ids = {a["id"] for t, a in self.tags if "id" in a}
        for v in VIEWS:
            self.assertNotIn(v, ids)
        self.assertEqual(len(ids), len([1 for t, a in self.tags if "id" in a]), "duplicate id")

    def test_no_inline_script_or_style(self):
        html = read("index.html")
        scripts = [a for t, a in self.tags if t == "script"]
        self.assertTrue(scripts)
        for a in scripts:
            self.assertIn("src", a)  # no inline script body
        self.assertEqual(re.findall(r"<script(?![^>]*\bsrc=)[^>]*>", html), [])
        self.assertNotIn("<style", html)
        for t, a in self.tags:
            self.assertNotIn("style", a, t)
            for k in a:
                self.assertFalse(k.startswith("on"), f"inline handler {k} on <{t}>")
        self.assertNotIn("javascript:", html)


class ScriptTest(unittest.TestCase):
    def test_app_uses_view_module_and_hash_routing(self):
        app = read("app.js")
        self.assertIn('from "./view.js"', app)
        self.assertIn('addEventListener("hashchange"', app)
        self.assertIn("history.scrollRestoration", app)
        # page text still only goes in with textContent / append, never as HTML
        for bad in ("innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval("):
            self.assertFalse(bad in app, bad)
            self.assertFalse(bad in read("view.js"), bad)

    def test_view_module_has_no_dom(self):
        view = read("view.js")
        code = "\n".join(re.sub(r"//.*$", "", ln) for ln in view.splitlines())
        for word in ("document.", "window.", "localStorage", "location."):
            self.assertFalse(word in code, word)


class AsciiTest(unittest.TestCase):
    def test_page_files_are_ascii(self):
        for name in ("index.html", "app.js", "view.js", "style.css", "rules.js", "charts.js"):
            with self.subTest(name=name), open(os.path.join(WWW, name), "rb") as f:
                f.read().decode("ascii")


if __name__ == "__main__":
    unittest.main()
