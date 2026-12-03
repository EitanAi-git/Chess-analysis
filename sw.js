// Service worker: offline app shell, cached Maia model, and the
// cross-origin-isolation headers that let ONNX Runtime use several threads.
const VERSION = 'v3';
const SHELL = `shell-${VERSION}`;
const ASSETS = 'assets-v2'; // model + runtime: large, kept across app updates

const SHELL_FILES = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest',
  'js/app.js', 'js/board.js', 'js/import.js', 'js/maia.js', 'js/analysis.js', 'js/worker.js', 'js/store.js',
  'vendor/chess.js', 'data/all_moves_maia3.json', 'data/openings.json', 'data/gpu-check.json',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  ...['w', 'b'].flatMap((c) => ['K', 'Q', 'R', 'B', 'N', 'P'].map((p) => `pieces/${c}${p}.svg`)),
];
const BIG = /\/(models\/|vendor\/ort\/)/;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL && k !== ASSETS) await caches.delete(k);
    await self.clients.claim();
  })());
});

function isolate(res) {
  if (!res || res.status === 0 || res.type === 'opaque') return res;
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;

  if (BIG.test(url.pathname)) {
    // Cache first: the model and runtime only change with a new file name.
    // The response is handed over straight away (so the page sees download
    // progress) and stored in the background; a failed store never breaks it.
    e.respondWith((async () => {
      let cache = null;
      try {
        cache = await caches.open(ASSETS);
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return isolate(hit);
      } catch { /* cache unavailable: just use the network */ }
      const res = await fetch(req);
      if (res.ok && cache) e.waitUntil(cache.put(req, res.clone()).catch(() => {}));
      return isolate(res);
    })());
    return;
  }

  // App shell: network first (fresh when online), cache when offline.
  e.respondWith((async () => {
    const cache = await caches.open(SHELL);
    try {
      const res = await fetch(req);
      if (res.ok) e.waitUntil(cache.put(req, res.clone()).catch(() => {}));
      return isolate(res);
    } catch {
      const hit = await cache.match(req, { ignoreSearch: true })
        || (req.mode === 'navigate' ? await cache.match('index.html') : null);
      return hit ? isolate(hit) : Response.error();
    }
  })());
});
