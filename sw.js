const CACHE_VERSION = 'wimb-sw-v2';

self.addEventListener('install', (e) => {
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames
          .filter((cacheName) => cacheName !== CACHE_VERSION)
          .map((cacheName) => caches.delete(cacheName))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'KEEP_ALIVE' && e.ports && e.ports[0]) {
    e.ports[0].postMessage({ type: 'ALIVE', ts: Date.now() });
  }
});

self.addEventListener('fetch', (e) => {
  // Always fetch from network so dynamic API & live GPS requests stay fresh
  e.respondWith(fetch(e.request));
});
