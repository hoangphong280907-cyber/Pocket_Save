const CACHE_NAME = "pocket-save-v7-mobile-nav";
const SUPABASE_SDK_URL = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0";

const urlsToCache = [
  "./?v=7",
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
  const isSameOrigin = requestUrl.origin === self.location.origin;
  const isAuthSdk = requestUrl.href === SUPABASE_SDK_URL;

  // Never intercept non-GET requests or Supabase API traffic.
  if (request.method !== "GET" || (!isSameOrigin && !isAuthSdk)) return;

  // Always ask the network for page navigations so a deployed HTML/CSS update
  // cannot remain hidden behind an old cache. Fall back to cache when offline.
  if (request.mode === "navigate" && isSameOrigin) {
    event.respondWith(
      fetch(request).then(networkResponse => {
        if (networkResponse && networkResponse.ok) {
          const copy = networkResponse.clone();
          caches.open(CACHE_NAME)
            .then(cache => cache.put(request, copy))
            .catch(() => {});
        }
        return networkResponse;
      }).catch(async () => {
        return (await caches.match(request))
          || (await caches.match(new URL("./index.html", self.registration.scope).href))
          || Response.error();
      })
    );
    return;
  }

  // Static same-origin resources and the pinned Auth SDK remain cache-first.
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
