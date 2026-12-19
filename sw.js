const VERSION = "kurdstan-v5.9";
const SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
  "./og-image.png",
  "./icon-maskable-512.png"
];
const API_HOSTS = [
  "api.rss2json.com",
  "api.allorigins.win",
  "open.er-api.com",
  "api.gold-api.com",
  "api.open-meteo.com",
  "air-quality-api.open-meteo.com",
  "earthquake.usgs.gov",
  "translate.googleapis.com"
];

self.addEventListener("install", e => {
  e.waitUntil(
    caches.open(VERSION)
      .then(c => c.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Skip caching for server API routes so news/widgets/translations stay fresh
  if (url.origin === location.origin && url.pathname.startsWith("/api/")) {
    return;
  }

  // External news/weather APIs: network first, fallback to cache
  if (API_HOSTS.includes(url.hostname)) {
    e.respondWith(
      fetch(req).then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then(c => c.put(req, copy));
        }
        return res;
      }).catch(() => caches.match(req).then(r => r || new Response("{}", { status: 503 })))
    );
    return;
  }

  // Navigation / index.html: network first so updates appear immediately
  if (url.origin === location.origin && (req.mode === "navigate" || url.pathname === "/" || url.pathname === "/index.html")) {
    e.respondWith(
      fetch(req).then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then(c => c.put(req, copy));
        }
        return res;
      }).catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match("./index.html")))
    );
    return;
  }

  // Other same-origin static assets (icons, manifest): stale-while-revalidate
  if (url.origin === location.origin) {
    e.respondWith(
      caches.match(req, { ignoreSearch: true }).then(cached => {
        const net = fetch(req).then(res => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then(c => c.put(req, copy));
          }
          return res;
        }).catch(() => cached);
        return cached || net;
      })
    );
  }
});
