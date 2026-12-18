// Service worker minimal : met en cache la coquille de l'app pour un chargement
// hors-ligne. Les données restent en réseau (online-first) — non mises en cache.
const CACHE = "budgetmanager-pwa-v16"; // v16 = copilote plus rapide, mémoire des outils
const SHELL = [
  "./", "./index.html", "./styles.css", "./app.js", "./config.js", "./manifest.webmanifest", "./confidentialite.html",
  "./js/api.js", "./js/ui.js", "./js/cycle.js", "./js/bank.js", "./js/bank-match.js",
  "./js/views/home.js", "./js/views/history.js", "./js/views/add.js", "./js/views/budget.js", "./js/views/copilot.js", "./js/views/charts.js", "./js/views/recap.js", "./js/views/bank.js",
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
  // Retour de la banque : l'adresse contient un code à usage unique, jamais mis en cache.
  if (/\/banque(\.html)?$/.test(url.pathname)) return;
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

// ---- Notifications push du copilote (Edge Function « notify ») ----
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || "BudgetManager", {
    body: d.body || "",
    icon: "./icon-192.png",
    badge: "./icon-192.png",
    tag: d.tag,
    data: { url: d.url || "./" },
  }));
});

// Toucher la notification : ouvre (ou réveille) l'app au bon endroit.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "./", self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.registration.scope)) { await w.navigate(url).catch(() => {}); return w.focus(); }
    }
    return self.clients.openWindow(url);
  })());
});
