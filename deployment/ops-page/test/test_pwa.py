"""Home-screen app (10.12): manifest fields, icon sizes (read from the PNG header), the head tags, the service
worker's safety rules, and that servers.caddy keeps forward_auth on everything except the listed public paths.
Run: python -m unittest discover -s deployment/ops-page/test"""

import json
import os
import re
import struct
import unittest

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
WWW = os.path.join(ROOT, "www")
CADDY = os.path.join(ROOT, "caddy", "servers.caddy")

PUBLIC_LOGIN = {"/login", "/login.js", "/login.css"}
PUBLIC_PWA = {"/manifest.webmanifest", "/sw.js", "/offline.html", "/offline.css", "/icons/*"}


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def png_size(path):
    with open(path, "rb") as f:
        head = f.read(33)
    assert head[:8] == b"\x89PNG\r\n\x1a\n", path
    assert head[12:16] == b"IHDR", path
    width, height, depth, color = struct.unpack(">IIBB", head[16:26])
    return width, height, depth, color


def caddy_blocks(text):
    """Top-level directives inside the site block: list of (header line, body text). Comments removed."""
    lines = [re.sub(r"(^|\s)#.*$", "", ln).rstrip() for ln in text.splitlines()]
    lines = [ln for ln in lines if ln.strip()]
    depth = 0
    out = []
    current = None
    for ln in lines:
        opens, closes = ln.count("{"), ln.count("}")
        if depth == 1 and current is None:
            header = ln.strip()
            if header == "}":  # end of the site block
                depth -= 1
                continue
            if opens > closes:
                current = [header, []]
            else:
                out.append((header, ""))
        elif current is not None:
            if depth + opens - closes == 1:
                out.append((current[0], "\n".join(current[1])))
                current = None
            else:
                current[1].append(ln)
        depth += opens - closes
    assert depth == 0, "unbalanced braces in servers.caddy"
    return out


class ManifestTest(unittest.TestCase):
    def setUp(self):
        self.m = json.loads(read(os.path.join(WWW, "manifest.webmanifest")))

    def test_required_fields(self):
        self.assertEqual(self.m["name"], "Server Control")
        self.assertEqual(self.m["short_name"], "Servers")
        self.assertEqual(self.m["start_url"], "/")
        self.assertEqual(self.m["scope"], "/")
        self.assertEqual(self.m["display"], "standalone")
        self.assertEqual(self.m["theme_color"], "#0c1117")
        self.assertEqual(self.m["background_color"], "#0c1117")
        self.assertFalse(self.m.get("prefer_related_applications", False))

    def test_icons_exist_with_declared_sizes(self):
        seen = set()
        for icon in self.m["icons"]:
            path = os.path.join(WWW, icon["src"].lstrip("/"))
            self.assertTrue(os.path.isfile(path), icon["src"])
            if icon["type"] == "image/png":
                w, h, depth, color = png_size(path)
                self.assertEqual(f"{w}x{h}", icon["sizes"], icon["src"])
                self.assertEqual((depth, color), (8, 6), "8-bit RGBA")
            else:
                self.assertEqual(icon["type"], "image/svg+xml")
                self.assertIn("<svg", read(path))
            seen.add((icon["sizes"], icon.get("purpose", "any")))
        # Chrome installability wants a 192 and a 512 icon; Android masks adaptive icons with the maskable one.
        self.assertIn(("192x192", "any"), seen)
        self.assertIn(("512x512", "any"), seen)
        self.assertIn(("512x512", "maskable"), seen)

    def test_apple_touch_icon_is_180(self):
        path = os.path.join(WWW, "icons", "apple-touch-icon.png")
        self.assertEqual(png_size(path)[:2], (180, 180))


class HeadTagsTest(unittest.TestCase):
    def test_both_pages(self):
        for page in ("index.html", "login.html"):
            html = read(os.path.join(WWW, page))
            with self.subTest(page=page):
                self.assertIn('<link rel="manifest" href="/manifest.webmanifest" />', html)
                self.assertIn('<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />', html)
                self.assertIn('<meta name="apple-mobile-web-app-capable" content="yes" />', html)
                self.assertIn('<meta name="mobile-web-app-capable" content="yes" />', html)
                self.assertIn('name="apple-mobile-web-app-status-bar-style"', html)
                self.assertIn('<meta name="apple-mobile-web-app-title" content="Servers" />', html)
                self.assertIn('<meta name="theme-color" content="#0c1117" />', html)
                self.assertIn("viewport-fit=cover", html)


class ServiceWorkerTest(unittest.TestCase):
    def setUp(self):
        self.sw = read(os.path.join(WWW, "sw.js"))

    def test_only_navigations_are_answered(self):
        self.assertIn('req.mode !== "navigate"', self.sw)
        self.assertEqual(self.sw.count("respondWith("), 1)
        for prefix in ("/status/", "/api/", "/auth/"):
            self.assertIn(f'"{prefix}"', self.sw)

    def test_never_stores_network_responses(self):
        # The only write to the cache is addAll of the fixed public list at install time.
        self.assertNotIn("cache.put", self.sw)
        self.assertNotIn(".put(", self.sw)
        precache = re.search(r"const PRECACHE = \[(.*?)\];", self.sw).group(1)
        for url in re.findall(r'"([^"]+)"', precache):
            self.assertTrue(os.path.isfile(os.path.join(WWW, url.lstrip("/"))), url)
        urls = re.findall(r'"([^"]+)"', precache) + ["/offline.html"]
        for url in urls:
            self.assertFalse(url.startswith(("/status", "/api", "/auth")), url)

    def test_versioned_cache_and_cleanup(self):
        self.assertRegex(self.sw, r'const CACHE = "ops-offline-v\d+";')
        self.assertIn("caches.delete", self.sw)

    def test_registered_from_app_js(self):
        app = read(os.path.join(WWW, "app.js"))
        self.assertIn("// ---------- pwa ----------", app)
        self.assertIn('navigator.serviceWorker.register("/sw.js", { scope: "/" })', app)


class CaddyTest(unittest.TestCase):
    def setUp(self):
        self.text = read(CADDY)
        self.blocks = caddy_blocks(self.text)

    def matcher_paths(self, name):
        m = re.search(rf"^\s*{re.escape(name)} path (.+)$", self.text, re.M)
        self.assertIsNotNone(m, name)
        return set(m.group(1).split())

    def test_public_paths_are_exactly_the_listed_ones(self):
        self.assertEqual(self.matcher_paths("@loginfiles"), PUBLIC_LOGIN)
        self.assertEqual(self.matcher_paths("@pwafiles"), PUBLIC_PWA)

    def test_forward_auth_on_everything_else(self):
        handles = [(h, body) for h, body in self.blocks if h.startswith("handle")]
        headers = [h for h, _ in handles]
        self.assertEqual(headers, ["handle @loginfiles {", "handle @pwafiles {", "handle /auth/* {", "handle {"])
        for h, body in handles:
            if h == "handle {":
                # the catch-all starts with forward_auth, and the data routes live inside it
                self.assertTrue(body.strip().startswith("forward_auth 127.0.0.1:8790 {"), body[:80])
                self.assertIn("handle_path /status/*", body)
                self.assertIn("handle /api/*", body)
            else:
                self.assertNotIn("forward_auth", body)
        # nothing else at the top level can serve files or proxy around forward_auth
        for h, body in self.blocks:
            first = h.split()[0]
            self.assertIn(first, {"encode", "@loginfiles", "@pwafiles", "handle", "header", "log"}, h)

    def test_public_blocks_serve_static_files_only(self):
        for h, body in self.blocks:
            if h in ("handle @loginfiles {", "handle @pwafiles {"):
                self.assertIn("root * /srv/ops/www", body)
                self.assertIn("file_server", body)
                self.assertNotIn("reverse_proxy", body)
                self.assertNotIn("/srv/ops/status", body)

    def test_csp_is_as_strict_as_before_plus_manifest_and_worker(self):
        m = re.search(r'Content-Security-Policy "([^"]+)"', self.text)
        parts = {p.strip().split()[0]: p.strip().split()[1:] for p in m.group(1).split(";")}
        self.assertEqual(parts, {
            "default-src": ["'none'"], "script-src": ["'self'"], "style-src": ["'self'"],
            "img-src": ["'self'", "data:"], "connect-src": ["'self'"], "manifest-src": ["'self'"],
            "worker-src": ["'self'"], "frame-ancestors": ["'none'"], "base-uri": ["'none'"],
            "form-action": ["'self'"],
        })

    def test_no_service_worker_allowed_header(self):
        code = "\n".join(re.sub(r"(^|\s)#.*$", "", ln) for ln in self.text.splitlines())
        self.assertNotIn("Service-Worker-Allowed", code)


class AsciiTest(unittest.TestCase):
    def test_new_text_files_are_ascii(self):
        files = ["manifest.webmanifest", "sw.js", "offline.html", "offline.css", "icons/icon.svg"]
        for name in files:
            with open(os.path.join(WWW, name), "rb") as f:
                f.read().decode("ascii")


if __name__ == "__main__":
    unittest.main()
