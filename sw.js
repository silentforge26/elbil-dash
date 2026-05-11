// Service Worker for ELBil Dashboard
// Cache-versjonen byttes ved deploy (deploy-frontend.sh injiserer timestamp).
// Eksterne CDN-hosts og api-base injiseres også fra frontendconfig.json.
// Strategi: HTML/CDN-ressurser cache-first, API-kall network-only (live data).
const CACHE_VERSION = 'v__BUILD_TIMESTAMP__';
const CACHE_NAME = `elbil-${CACHE_VERSION}`;
const API_BASE = '__API_BASE__';
const OAUTH_BASE = '__OAUTH_BASE__';
const CACHED_CDN_HOSTS = __CACHED_CDN_HOSTS__;

const STATIC_ASSETS = ['/ELBil/', '/ELBil/index.html'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS).catch(() => {}))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME && k.startsWith('elbil-')).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const sameOrigin = url.origin === location.origin;

  // API + OAuth: alltid frisk data, aldri cache
  if (sameOrigin && (url.pathname.startsWith(API_BASE + '/') || url.pathname.startsWith(OAUTH_BASE))) {
    return; // default network behavior
  }

  // HTML-navigation: network-first, fallback cache (offline-resilient)
  if (sameOrigin && (event.request.mode === 'navigate' ||
                     url.pathname === '/ELBil/' ||
                     url.pathname.endsWith('/index.html'))) {
    event.respondWith(
      fetch(event.request).then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, clone));
        }
        return res;
      }).catch(() => caches.match(event.request).then((m) => m || caches.match('/ELBil/')))
    );
    return;
  }

  // Eksterne CDN-ressurser (Leaflet, OSM tiles, fotoboks): cache-first
  if (CACHED_CDN_HOSTS.some((h) => url.host.includes(h))) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((res) => {
          if (res.ok && (res.type === 'basic' || res.type === 'cors')) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, clone).catch(() => {}));
          }
          return res;
        });
      })
    );
    return;
  }

  // Default: la nettleseren håndtere normalt
});
