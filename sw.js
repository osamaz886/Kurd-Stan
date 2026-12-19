const VERSION = "kurdstan-v4.6";
const SHELL = ["./", "./index.html", "./manifest.webmanifest",
  "./icon-192.png", "./icon-512.png", "./icon-maskable-512.png"];
const API_HOSTS = ["api.rss2json.com", "api.allorigins.win", "open.er-api.com", "api.open-meteo.com", "air-quality-api.open-meteo.com", "earthquake.usgs.gov", "translate.googleapis.com", "corsproxy.io", "api.codetabs.com"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // هەواڵ و API: سەرەتا ئینتەرنێت، ئەگەر نەبوو دوایین کۆپی پاشەکەوتکراو
  if (API_HOSTS.includes(url.hostname)) {
    e.respondWith(fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req).then(r => r || new Response("{}", {status: 503}))));
    return;
  }
  // فایلەکانی خودی ئەپ: خێرا لە کاش، لە پاشخانەوە نوێ دەکرێتەوە
  if (url.origin === location.origin) {
    e.respondWith(caches.match(req, {ignoreSearch: true}).then(cached => {
      const net = fetch(req).then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
        return res;
      }).catch(() => cached || (req.mode === "navigate" ? caches.match("./index.html") : undefined));
      return cached || net;
    }));
  }
});
