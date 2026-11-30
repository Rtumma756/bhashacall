/* BhashaCall service worker — cache-first for static assets so the
   installed app opens fast. Calls themselves are live and never
   cached; no call audio or data is stored. */
const CACHE = "bhashacall-v2";
const SHELL = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  // Never cache API calls or the PeerJS/WebSocket traffic.
  if (url.pathname.startsWith("/api/")) return;
  if (url.protocol === "ws:" || url.protocol === "wss:") return;
  // Navigations (the document itself) are NETWORK-FIRST (round 5):
  // a cached document from an older deploy references chunk hashes
  // that no longer exist, which leaves the page dead ("nothing
  // opens") after a redeploy. The cache is only the offline fallback.
  // Static assets stay cache-first — their names are content hashes.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok && url.origin === self.location.origin) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return res;
        })
        .catch(() => caches.match(request)),
    );
    return;
  }
  event.respondWith(
    caches.match(request).then(
      (cached) =>
        cached ??
        fetch(request).then((res) => {
          if (res.ok && url.origin === self.location.origin) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return res;
        }),
    ),
  );
});
