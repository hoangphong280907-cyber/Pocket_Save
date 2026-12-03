const CACHE_NAME = "pocket-save-v6-auth-sw-fix";
const SUPABASE_SDK_URL = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0";

const urlsToCache = [
  "./?v=6",
  "./index.html",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
];

self.addEventListener("install", event => {
  self.skipWaiting();

  event.waitUntil(
    caches.open(CACHE_NAME).then(async cache => {
      await cache.addAll(urlsToCache);

      // Cache only the static Auth SDK as an optional offline asset.
      // A CDN outage must not prevent the service worker from installing.
      try {
        await cache.add(SUPABASE_SDK_URL);
      } catch (error) {
        console.warn("Pocket Save: Auth SDK was not precached.", error);
      }
    })
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys.map(key => {
          if (key !== CACHE_NAME) return caches.delete(key);
          return undefined;
        })
      )
    )
  );

  self.clients.claim();
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const requestUrl = new URL(request.url);

  // Auth and other API calls must always reach their origin unchanged.
  // Cache Storage only accepts GET requests; never cache POST/PUT/PATCH/DELETE.
  const isSameOrigin = requestUrl.origin === self.location.origin;
  const isAuthSdk = requestUrl.href === SUPABASE_SDK_URL;
  if (request.method !== "GET" || (!isSameOrigin && !isAuthSdk)) return;

  event.respondWith(
    caches.match(request).then(cachedResponse => {
      if (cachedResponse) return cachedResponse;

      return fetch(request).then(networkResponse => {
        if (!networkResponse.ok) return networkResponse;

        return caches.open(CACHE_NAME)
          .then(cache => cache.put(request, networkResponse.clone()))
          .then(() => networkResponse)
          .catch(() => networkResponse);
      });
    })
  );
});
