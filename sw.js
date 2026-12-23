const CACHE_NAME = "garment-production-v94";
const APP_FILES = [
  "./", "./index.html", "./manifest.json", "./icon.svg", "./db.js", "./labels.js",
  "./settings.html", "./materials-purchases.html", "./vendor-performance.html", "./production.html", "./materials.html", "./purchases.html", "./stock.html", "./stock-history.html", "./finished-stock.html", "./finished-stock-history.html", "./costing.html", "./reports.html", "./approvals.html", "./backup.html", "./activity.html", "./pending.html", "./exports.html", "./search.html", "./data-health.html"
];
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(names => Promise.all(names.filter(name => name.startsWith("garment-production-") && name !== CACHE_NAME).map(name => caches.delete(name)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  event.respondWith(fetch(event.request).then(response => {
    if (response && response.ok && new URL(event.request.url).origin === self.location.origin) {
      const copy = response.clone(); caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
    }
    return response;
  }).catch(() => caches.match(event.request).then(cached => cached || (event.request.mode === "navigate" ? caches.match("./index.html") : Response.error()))));
});