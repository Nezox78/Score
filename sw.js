// Met en cache uniquement les fichiers de l'app (pas les scores, qui doivent rester frais).
const CACHE = 'score-v14';
const FILES = ['./', './index.html', './manifest.json', './favicon-32.png', './apple-touch-icon.png', './icon-192.png', './icon-512.png'];
self.addEventListener('install', e => {
  self.skipWaiting();
  // cache: 'reload' : on prend les fichiers sur le serveur, jamais dans le cache du navigateur
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(FILES.map(f =>
    fetch(new Request(f, { cache: 'reload' })).then(r => r.ok && c.put(f, r)).catch(() => {})))));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  // Réseau d'abord (pour recevoir les mises à jour), cache seulement si hors ligne.
  // On refait la requête à partir de l'adresse (Safari refuse parfois de recopier une requête de navigation),
  // et 'no-store' ignore le cache HTTP du navigateur, sinon une ancienne version peut rester affichée.
  const net = fetch(url.href, { cache: 'no-store', credentials: 'same-origin' }).catch(() => fetch(e.request));
  e.respondWith(net.then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('./index.html'))));
});
