// Service worker for the home-screen app. Its ONLY job: show /offline.html when a page can not be loaded.
//
// Safety rules (checked in test/test_pwa.py):
// - It never answers data requests: /status/*, /api/*, /auth/* and every other non-navigation request are
//   not intercepted at all (no respondWith), so the browser fetches them exactly as without a worker.
// - It never stores a response from the network. The cache holds only the public static files below
//   (offline page, its CSS, icons), fetched at install time without cookies.
// - Pages are network-first: the live page (or the 302 to /login) always wins; the cache is used only when
//   the network fails.
// Change CACHE when the offline files change; old caches are deleted on activate.

const CACHE = "ops-offline-v1";
const OFFLINE_URL = "/offline.html";
const PRECACHE = [OFFLINE_URL, "/offline.css", "/icons/icon-192.png", "/icons/icon.svg"];
const NEVER = ["/status/", "/api/", "/auth/"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { credentials: "omit" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("ops-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.mode !== "navigate" || req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (NEVER.some((prefix) => url.pathname.startsWith(prefix))) return;
  event.respondWith(
    fetch(req).catch(async () => {
      const cached = await caches.match(OFFLINE_URL, { cacheName: CACHE });
      return cached || new Response("You are offline.", { status: 503, headers: { "Content-Type": "text/plain" } });
    }),
  );
});
