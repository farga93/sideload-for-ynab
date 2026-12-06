// Service worker: receives the files shared from another Android app (Web Share Target),
// stores them in a local cache, then opens the page that processes them. The files never
// leave the device; the page deletes them from the cache as soon as it has read them.
const SHARE_CACHE = "share";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "POST" || url.pathname !== "/share") return;

  event.respondWith(
    (async () => {
      const form = await event.request.formData();
      const files = form.getAll("file").filter((f) => f instanceof File);
      // Files of an earlier share that was never opened are replaced.
      await caches.delete(SHARE_CACHE);
      const cache = await caches.open(SHARE_CACHE);
      for (const [i, file] of files.entries()) {
        await cache.put(
          `/shared-file/${i}`,
          new Response(file, { headers: { "X-Filename": encodeURIComponent(file.name) } }),
        );
      }
      return Response.redirect("/?shared=1", 303);
    })(),
  );
});
