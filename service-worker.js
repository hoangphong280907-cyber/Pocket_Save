const CACHE_NAME = "pocket-save-v8-cloud-sync";
const SUPABASE_SDK_URL = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0";

const urlsToCache = [
  "./?v=8",
  "./index.html",
  "./manifest.json",
  "./cloud-sync.js?v=8",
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
      Promise.all(keys.map(key => key !== CACHE_NAME ? caches.delete(key) : undefined))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const requestUrl = new URL(request.url);
  const isSameOrigin = requestUrl.origin === self.location.origin;
  const isAuthSdk = requestUrl.href === SUPABASE_SDK_URL;
  if (request.method !== "GET" || (!isSameOrigin && !isAuthSdk)) return;

  if (request.mode === "navigate" && isSameOrigin) {
    event.respondWith(
      fetch(request).then(networkResponse => {
        if (networkResponse && networkResponse.ok) {
          const copy = networkResponse.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(request, copy)).catch(() => {});
        }
        return networkResponse;
      }).catch(async () =>
        (await caches.match(request))
        || (await caches.match(new URL("./index.html", self.registration.scope).href))
        || Response.error()
      )
    );
    return;
  }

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