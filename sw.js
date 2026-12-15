// Offline cache for the shell files only. Repository data never passes
// through this cache: it lives in the page's own storage.
const CACHE = "pocket-shell-v4";
const FILES = ["./", "index.html", "shell.js?v=4", "shell.css?v=4", "manifest.webmanifest", "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
// Network first so updates land, but never wait more than 1.5 s on a weak
// signal: after that the saved copy opens and the network copy, when it
// arrives, is kept for next time.
const WAIT_MS = 1500;
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  const net = fetch(e.request, { cache: "no-store" }).then((r) => {
    if (r && r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy))); }
    return r;
  });
  const cached = () => caches.match(e.request, { ignoreSearch: true }).then((m) => m || caches.match("index.html"));
  e.respondWith(new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done && r) { done = true; resolve(r); } };
    const timer = setTimeout(() => cached().then((m) => { if (m) finish(m); }), WAIT_MS);
    net.then((r) => { clearTimeout(timer); finish(r); }, () => { clearTimeout(timer); cached().then((m) => finish(m || Response.error())); });
  }));
});
