const CACHE_NAME = "clean-tv-v15";
const SHELL_ASSETS = [
  "/",
  "/index.html",
  "/install.html",
  "/install.css",
  "/bug-report.css",
  "/bug-report.js",
  "/styles.css",
  "/js/install-hook.js",
  "/js/install-page.js",
  "/js/app.js",
  "/js/audio-sync.js",
  "/manifest.json",
  "/icons/icon-192.png",
  "/icons/icon-192-maskable.png",
  "/icons/icon-512.png",
  "/icons/icon-512-maskable.png",
  "/icons/logo-tv.png",
  "/icons/logo-suite.png",
];
const ALLOWED_ICONS = new Set([
  "/icons/icon-192.png",
  "/icons/icon-192-maskable.png",
  "/icons/icon-512.png",
  "/icons/icon-512-maskable.png",
  "/icons/logo-tv.png",
  "/icons/logo-suite.png",
]);
const BLOCKED_DESTINATIONS = new Set(["image", "video", "audio", "object", "embed", "frame", "iframe"]);

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  const isAllowedIcon = request.destination === "image" && ALLOWED_ICONS.has(url.pathname);
  if (BLOCKED_DESTINATIONS.has(request.destination) && !isAllowedIcon) {
    event.respondWith(new Response("Media blocked by Clean TV.", { status: 403 }));
    return;
  }

  if (request.method === "GET") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.match(request))
    );
  }
});
