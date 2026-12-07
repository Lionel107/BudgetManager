// Service worker minimal : met en cache la coquille de l'app pour un chargement
// hors-ligne. Les données restent en réseau (online-first) — non mises en cache.
const CACHE = "budgetmanager-pwa-v9"; // v9 = clé Gemini par utilisateur
const SHELL = [
  "./", "./index.html", "./styles.css", "./app.js", "./config.js", "./manifest.webmanifest",
  "./js/api.js", "./js/ui.js",
  "./js/views/home.js", "./js/views/history.js", "./js/views/add.js", "./js/views/budget.js", "./js/views/copilot.js",
  "./icon.svg", "./icon-192.png", "./icon-512.png", "./icon-512-maskable.png"
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  // On ne gère que la coquille locale ; tout le reste (API Supabase, CDN) passe au réseau.
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  // Réseau d'abord (toujours la dernière version), cache en repli hors-ligne.
  e.respondWith(
    fetch(e.request)
      .then((resp) => {
        const copy = resp.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return resp;
      })
      .catch(() => caches.match(e.request))
  );
});
