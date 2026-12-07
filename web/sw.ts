/// <reference lib="webworker" />
export {};
declare const self: ServiceWorkerGlobalScope;
const CACHE = "tabs-shell-v1";
const ASSETS: string[] = ["__APP_ASSETS__"];
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ASSETS)));
  void self.skipWaiting();
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)),
          ),
        ),
      self.clients.claim(),
    ]),
  );
});
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Only static app files are eligible. Credentials, API data and terminals are never cached.
  if (
    event.request.method !== "GET" ||
    url.origin !== self.location.origin ||
    /^\/(?:app|auth|machines|devices|ws|v2|account|subscription)(?:\/|$)/.test(
      url.pathname,
    ) ||
    (!ASSETS.includes(url.pathname) && event.request.mode !== "navigate")
  )
    return;
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request).catch(
        async () => (await caches.match("/")) ?? Response.error(),
      ),
    );
    return;
  }
  event.respondWith(
    caches.match(url.pathname).then((cached) => cached ?? fetch(event.request)),
  );
});
