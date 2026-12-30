/* Cache image bytes, not just their remote addresses. No editor token is used. */
window.siteIconAssets = (() => {
  const cacheName = "banana-icon-bytes-v1";
  const repositoryBase = "https://raw.githubusercontent.com/huoshiyinggong/banana-nav/main/";
  const iconPathPattern = /^assets\/site-icons\/[a-f0-9]+\.(png|jpg|gif|webp|ico|svg)$/;
  let manifest = {};
  const bundledPaths = new Set();
  const pending = new Map();

  async function load() {
    try {
      manifest = JSON.parse(localStorage.getItem(cacheName) || "{}");
    } catch (_) { manifest = {}; }
    const hasCachedManifest = Object.keys(manifest).length > 0;
    Object.values(manifest).forEach(path => { if (path) bundledPaths.add(path); });
    async function refresh(url, merge) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
        if (!response.ok) return;
        const entries = await response.json();
        // "" is an intentional "no usable icon" mark, not a malformed path.
        const valid = Object.fromEntries(Object.entries(entries).filter(([, path]) =>
          path === "" || (typeof path === "string" && iconPathPattern.test(path))));
        if (merge) Object.values(valid).forEach(path => { if (path) bundledPaths.add(path); });
        // With merge (the bundled manifest), fresh entries win over cached ones.
        manifest = merge ? { ...manifest, ...valid } : valid;
        localStorage.setItem(cacheName, JSON.stringify(manifest));
      } catch (_) { /* The last successful manifest remains usable offline. */ }
    }
    // Use the bundled manifest for first paint. Actions updates are refreshed
    // independently, so a slow raw.githubusercontent.com never delays the grid.
    const localReady = refresh("data/icon-assets.json", true);
    void localReady.then(() => refresh(`${repositoryBase}data/icon-assets.json`, false));
    if (!hasCachedManifest) await localReady;
  }

  function archived(source) {
    const path = manifest[source];
    return path ? (bundledPaths.has(path) ? path : repositoryBase + path) : "";
  }

  function remote(source) {
    return manifest[source] ? repositoryBase + manifest[source] : "";
  }

  function blocked(source) {
    return manifest[source] === "";
  }

  function originKey(siteUrl) {
    try {
      const url = new URL(siteUrl);
      return /^https?:$/.test(url.protocol) ? `origin:${url.origin}` : "";
    } catch (_) {
      return "";
    }
  }

  // Archive entries keyed by site origin cover sites with no persisted icon
  // URL (or whose stored favicon source is unusable).
  function origin(siteUrl) {
    const path = manifest[originKey(siteUrl)];
    return path ? (bundledPaths.has(path) ? path : repositoryBase + path) : "";
  }

  function originBlocked(siteUrl) {
    return manifest[originKey(siteUrl)] === "";
  }

  async function cached(source) {
    if (!window.caches || !source || source.startsWith("data:")) return "";
    try {
      const response = await (await caches.open(cacheName)).match(source);
      return response ? URL.createObjectURL(await response.blob()) : "";
    } catch (_) { return ""; }
  }

  function remember(source) {
    if (!window.caches || !/^https?:/.test(source) || pending.has(source)) return;
    const task = (async () => {
      try {
        const cache = await caches.open(cacheName);
        if (await cache.match(source)) return;
        const response = await fetch(source, {
          mode: "cors", credentials: "omit", cache: "force-cache",
          signal: AbortSignal.timeout(4000),
        });
        if (!response.ok || response.type === "opaque") return;
        const blob = await response.blob();
        if (!blob.type.startsWith("image/") || blob.size > 262144) return;
        await cache.put(source, new Response(blob, { headers: { "Content-Type": blob.type } }));
      } catch (_) { /* CORS/storage failures must not interrupt visible icons. */ }
    })();
    pending.set(source, task);
  }

  return { load, archived, remote, blocked, origin, originBlocked, cached, remember };
})();
