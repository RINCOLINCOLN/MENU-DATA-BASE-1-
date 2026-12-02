/* Lumenu TV Display — Service Worker
 * Cache-first strategy for video assets, network-first for data
 * Three-tier offline fallback with background sync retry
 */

// ── Cache naming ─────────────────────────────────────────────────────────
// CACHE_VERSION MUST be bumped whenever the app shell (index.html / app.js /
// app.css / layout-model.js) changes. The version is baked into the static
// cache name, so the browser sees a byte-different service-worker.js and
// re-precaches the shell; on activate, the previous version's static cache is
// purged. Without a bump, a kiosk/TV that loaded once would keep the stale
// shell forever (the exact bug that motivated this change).
//
// Video / image / data caches are intentionally UNversioned. A shell update
// must never force a large menu-board video to re-download, so those caches
// survive version bumps. The activate cleanup only deletes stale *-static*
// and legacy menuloop-* caches — never these stable names.
const CACHE_VERSION = 'lumenu-v10';
const STATIC_CACHE = `${CACHE_VERSION}-static`; // versioned → app shell freshness
const VIDEO_CACHE = 'lumenu-video';             // stable → keep cached video across updates
const IMAGE_CACHE = 'lumenu-images';            // stable → layout backgrounds survive
const DATA_CACHE = 'lumenu-data';               // stable → short-lived menu data

const TV_PREFIX = '/tv';
const PRECACHE_URLS = [
  TV_PREFIX + '/',
  TV_PREFIX + '/index.html',
  TV_PREFIX + '/app.css',
  TV_PREFIX + '/app.js',
  TV_PREFIX + '/layout-model.js',
  TV_PREFIX + '/manifest.json',
  TV_PREFIX + '/assets/fallback.svg',
];

/** Maximum age for cached data before we consider it stale (30 seconds) */
const DATA_STALE_MS = 30 * 1000;

// ── Install: precache app shell and video ────────────────────────────────
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const staticCache = await caches.open(STATIC_CACHE);
      await staticCache.addAll(PRECACHE_URLS);

      // Precache a placeholder data blob so we never start cold
      const dataCache = await caches.open(DATA_CACHE);
      const initData = {
        mode: 'failsafe',
        slug: '',
        template: { video_url: '', text_zones: [] },
        items: [],
        last_updated: null,
      };
      dataCache.put(
        '/api/screens/init/data',
        new Response(JSON.stringify(initData), {
          headers: { 'Content-Type': 'application/json' },
        })
      );

      return self.skipWaiting();
    })()
  );
});

// ── Activate: clean old caches ──────────────────────────────────────────
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys();
      const oldCaches = cacheNames.filter(
        (name) => (name.startsWith('lumenu-') || name.startsWith('menuloop-')) && name !== STATIC_CACHE && name !== VIDEO_CACHE && name !== IMAGE_CACHE && name !== DATA_CACHE
      );
      await Promise.all(oldCaches.map((name) => caches.delete(name)));
      return self.clients.claim();
    })()
  );
});

// ── Fetch Strategy ──────────────────────────────────────────────────────
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const path = url.pathname;

  // API data requests use network-first with cache fallback
  if (path.startsWith('/api/')) {
    event.respondWith(networkFirstWithFallback(event.request, DATA_CACHE));
    return;
  }

  // Video assets use cache-first (large files, never re-fetch if cached)
  if (path.match(/\.(mp4|webm|ogg)$/i)) {
    event.respondWith(cacheFirst(event.request, VIDEO_CACHE));
    return;
  }

  // Background/image assets (layout backgrounds, logos) use cache-first
  if (path.match(/\.(png|jpg|jpeg|webp|gif|avif)$/i)) {
    event.respondWith(cacheFirst(event.request, IMAGE_CACHE));
    return;
  }

  // HTML document (navigation) → network-first with cache fallback. The page
  // shell must always reflect the latest server version; on a kiosk/TV that
  // loads once and stays, stale-while-revalidate would keep serving an old
  // index.html forever. Offline still falls back to the cached shell.
  const isIndex = path === '/index.html' || path === TV_PREFIX + '/index.html' || path === '/' || path === TV_PREFIX + '/';
  if (event.request.mode === 'navigate' || isIndex) {
    event.respondWith(networkFirstForHTML(event.request, STATIC_CACHE));
    return;
  }

  // Static assets use stale-while-revalidate for freshness + speed. They are
  // re-precached fresh whenever CACHE_VERSION is bumped, so this stays fast
  // without ever pinning stale JS/CSS.
  if (path.match(/\.(css|js|json|svg|ico)$/i)) {
    event.respondWith(staleWhileRevalidate(event.request, STATIC_CACHE));
    return;
  }

  // Everything else: network, fallback to cache
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});

// ── Cache Strategies ────────────────────────────────────────────────────

/** Cache-first: respond from cache if available, fetch and store otherwise */
async function cacheFirst(request, cacheName) {
  const cached = await caches.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(cacheName);
      // Don't cache cross-origin videos in the same cache to avoid opaque responses
      if (request.url.startsWith(self.location.origin)) {
        cache.put(request, response.clone());
      }
    }
    return response;
  } catch (err) {
    // If we can't fetch and have no cache, return a fallback
    if (request.destination === 'video') {
      return new Response('', { status: 503 });
    }
    throw err;
  }
}

/** Network-first: try network, fall back to cache, save to cache on success */
async function networkFirstWithFallback(request, cacheName) {
  const cache = await caches.open(cacheName);

  try {
    const response = await fetch(request);
    if (response.ok) {
      cache.put(request, response.clone());
    }
    return response;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) return cached;
    // Ultimate fallback: return empty data in failsafe mode
    return new Response(
      JSON.stringify({
        mode: 'failsafe',
        slug: '',
        template: { video_url: '', text_zones: [] },
        items: [],
        last_updated: null,
      }),
      { headers: { 'Content-Type': 'application/json' } }
    );
  }
}

/** Stale-while-revalidate: serve cached instantly, update in background */
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);

  const fetchPromise = fetch(request)
    .then((response) => {
      if (response.ok) {
        cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => cached);

  return cached || fetchPromise;
}

/** Network-first for the HTML document: always prefer the live shell so a
 *  kiosk/TV never gets pinned to an old page; fall back to the cached shell
 *  (or a bare offline response) when the network is unavailable. */
async function networkFirstForHTML(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response.ok) {
      cache.put(request, response.clone());
      return response;
    }
    // Non-OK response (404/500) — prefer a previously cached shell over an
    // error page, so a transient server issue still shows the last good board.
    const cached = await cache.match(request);
    if (cached) return cached;
    return response;
  } catch (err) {
    // Offline — serve the last cached HTML shell if we have one.
    const cached =
      (await cache.match(request)) ||
      (await cache.match(TV_PREFIX + '/index.html')) ||
      (await cache.match(TV_PREFIX + '/'));
    if (cached) return cached;
    return new Response('Offline', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

// ── Background Sync ─────────────────────────────────────────────────────
self.addEventListener('sync', (event) => {
  if (event.tag === 'sync-menu-data') {
    event.waitUntil(syncMenuData());
  }
});

async function syncMenuData() {
  const clients = await self.clients.matchAll();
  if (clients.length === 0) return;

  try {
    const response = await fetch('/api/screens/current/data');
    if (response.ok) {
      const data = await response.json();
      const cache = await caches.open(DATA_CACHE);
      await cache.put('/api/screens/current/data', new Response(JSON.stringify(data), {
        headers: { 'Content-Type': 'application/json' },
      }));
      // Notify all clients of fresh data
      clients.forEach((client) => {
        client.postMessage({ type: 'DATA_UPDATED', payload: data });
      });
    }
  } catch (err) {
    // Will retry on next sync event
    console.warn('[SW] Background sync failed, will retry:', err);
  }
}

// Handle incoming messages from the app
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'REGISTER_SLUG') {
    // Store the screen slug for API calls
    self.__slug = event.data.slug;
  }
});