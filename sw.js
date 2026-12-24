// Keeps Vectra opening with no signal. Bump the build stamp in index.html with every release.
const CACHE = 'vectra-2', FILES = ['./', './manifest.webmanifest', './world.json', './icon-180.png', './icon-192.png', './icon-512.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n.startsWith('vectra-') && n !== CACHE).map(n => caches.delete(n)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET' || new URL(r.url).origin !== location.origin) return;       // GPS place lookups go straight out
  const page = r.mode === 'navigate', key = page ? './' : r;
  if (r.url.endsWith('/world.json')) return e.respondWith(caches.match(r).then(s => s || fetch(r)));   // big, and only changes with a new version
  // plane and hotel wifi can answer with a sign-in page: never save one of those over the app
  const ours = res => res.ok && !res.redirected && (!page || (res.headers.get('content-type') || '').includes('html'));
  const net = fetch(r).then(async res => { if (ours(res)) await (await caches.open(CACHE)).put(key, res.clone()).catch(() => {}); return res; });
  const saved = () => caches.match(key);
  if (!page) return e.respondWith(saved().then(s => { if (s) { net.catch(() => {}); return s; } return net; }));
  // The app opens from the saved copy straight away, then checks for a newer build behind it
  const build = async res => ((await res.text()).match(/name="build" content="([^"]+)"/) || [])[1];
  e.respondWith(saved().then(s => {
    if (!s) return net;
    const old = s.clone();
    e.waitUntil(net.then(async res => {
      if (!ours(res)) return;
      const now = await build(res); if (!now || now === await build(old)) return;
      for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) c.postMessage('new');
    }).catch(() => {}));
    return s;
  }));
});
