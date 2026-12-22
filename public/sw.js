// Sonora service worker — caches the app shell so the installed app opens
// instantly and works offline for anything already downloaded.
// API calls and audio streams are never cached here (they go straight to the
// local server, which owns the offline library on disk).
const VERSION = 'sonora-shell-v6';

const SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-180.png',
  '/js/app.js',
  '/js/api.js',
  '/js/store.js',
  '/js/player.js',
  '/js/icons.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      // Cache entries one by one so a single hiccup can't abort the install.
      await Promise.all(
        SHELL.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
        )
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // Never intercept API traffic (search, streams, downloads, lyrics, offline files).
  if (url.pathname.startsWith('/api/')) return;

  // App navigations: network first so updates land immediately, shell fallback offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(req);
          const cache = await caches.open(VERSION);
          cache.put('/index.html', fresh.clone()).catch(() => {});
          return fresh;
        } catch {
          const cache = await caches.open(VERSION);
          return (
            (await cache.match('/index.html')) ||
            (await cache.match('/')) ||
            new Response('Sonora is offline and the app shell is not cached yet.', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            })
          );
        }
      })()
    );
    return;
  }

  // Static assets: stale-while-revalidate — answer from cache instantly,
  // refresh the cached copy in the background so the next launch is current.
  event.respondWith(
    (async () => {
      const cache = await caches.open(VERSION);
      const hit = await cache.match(req);
      const refresh = fetch(req)
        .then((fresh) => {
          if (fresh && fresh.ok && fresh.type === 'basic') cache.put(req, fresh.clone()).catch(() => {});
          return fresh;
        })
        .catch(() => null);
      if (hit) {
        event.waitUntil(refresh.then(() => undefined));
        return hit;
      }
      const fresh = await refresh;
      if (fresh) return fresh;
      return new Response('', { status: 504, statusText: 'Offline' });
    })()
  );
});
