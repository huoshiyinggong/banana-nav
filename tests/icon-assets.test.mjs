import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import {
  imageExtension,
  imageDimensions,
  isPlaceholderIcon,
  iconAcceptable,
  parseIconLinks,
  manifestIconCandidates,
  buildIconCandidates,
  publicAddress,
  originKey,
} from "../scripts/cache-icons.mjs";

function pngHeader(width, height) {
  const header = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a", "hex").copy(header, 0);
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

const faviconImPlaceholder = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">\n' +
  '  <circle cx="50" cy="50" r="40" fill="#808080" />\n' +
  '  <text x="50" y="65" font-family="Times New Roman, serif" font-size="50" fill="white" text-anchor="middle" font-style="italic">f</text>\n' +
  "</svg>\n",
);

test("archive rejects favicon.im placeholder SVG and tiny rasters", () => {
  assert.equal(imageExtension(faviconImPlaceholder), "svg");
  assert.equal(isPlaceholderIcon(faviconImPlaceholder), true);
  assert.equal(iconAcceptable(faviconImPlaceholder), false);

  const realSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#e33"/></svg>');
  assert.equal(isPlaceholderIcon(realSvg), false);
  assert.equal(iconAcceptable(realSvg), true);

  assert.deepEqual(imageDimensions(pngHeader(180, 180)), { width: 180, height: 180 });
  assert.equal(imageDimensions(pngHeader(24, 24)).width, 24);
  assert.equal(iconAcceptable(pngHeader(180, 180)), true);
  assert.equal(iconAcceptable(pngHeader(48, 48)), true);
  assert.equal(iconAcceptable(pngHeader(32, 32)), false);
  assert.equal(iconAcceptable(pngHeader(16, 16)), false);
});

test("HTML icon links prefer declared high-resolution icons and manifests", () => {
  const html = `
    <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
    <link rel="icon" sizes="32x32" href="/favicon-32.png">
    <link rel="icon" href="/favicon.svg" type="image/svg+xml">
    <link rel="shortcut icon" href="/favicon.ico">
    <link rel="manifest" href="/site.webmanifest">
  `;
  const links = parseIconLinks(html, "https://example.com/page");
  assert.deepEqual(links.apple, [{ url: "https://example.com/apple-touch-icon.png", edge: 180 }]);
  assert.deepEqual(links.manifests, ["https://example.com/site.webmanifest"]);
  assert.deepEqual(links.icons.map(icon => icon.url), [
    "https://example.com/favicon-32.png",
    "https://example.com/favicon.svg",
    "https://example.com/favicon.ico",
  ]);

  const manifestIcons = manifestIconCandidates({
    icons: [
      { src: "/pwa-192.png", sizes: "192x192" },
      { src: "/pwa-512.png", sizes: "512x512", purpose: "any maskable" },
      { src: "/mono.png", sizes: "512x512", purpose: "monochrome" },
    ],
  }, "https://example.com/site.webmanifest");
  assert.deepEqual(manifestIcons.map(icon => icon.url), [
    "https://example.com/pwa-192.png",
    "https://example.com/pwa-512.png",
  ]);
});

test("icon candidate order puts official high-res assets before providers", () => {
  const candidates = buildIconCandidates({
    siteUrl: "https://www.example.com/",
    html: '<link rel="apple-touch-icon" sizes="180x180" href="/touch.png">',
    manifestEntries: [{
      url: "https://www.example.com/site.webmanifest",
      manifest: { icons: [{ src: "/pwa-512.png", sizes: "512x512" }] },
    }],
    persistedIcon: "https://a.favicon.im/www.example.com?larger=true",
  });
  assert.equal(candidates[0], "https://www.example.com/pwa-512.png");
  assert.equal(candidates[1], "https://www.example.com/touch.png");
  assert.equal(candidates[2], "https://www.example.com/apple-touch-icon.png");
  assert.ok(candidates.indexOf("https://www.example.com/favicon.ico") <
    candidates.indexOf("https://a.favicon.im/www.example.com?larger=true"));
  assert.ok(candidates.indexOf("https://www.example.com/favicon.ico") <
    candidates.indexOf("https://a.favicon.im/example.com?larger=true"));
  assert.equal(candidates.at(-1), "https://a.favicon.im/example.com?larger=true");
});

test("archive creates origin keys for sites without a usable icon source", () => {
  assert.equal(originKey("https://muuuuu.org/"), "origin:https://muuuuu.org");
  assert.equal(originKey("http://example.com:8080/path"), "origin:http://example.com:8080");
  assert.equal(originKey("data:image/png;base64,AAAA"), "");
  assert.equal(originKey("not a url"), "");
});

test("manifest resolves origin archives and reports blocked origins", async () => {
  const storage = new Map();
  const context = {
    window: {}, AbortSignal, URL,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    fetch: async () => ({ ok: true, json: async () => ({
      "origin:https://muuuuu.org": "assets/site-icons/cccc3333.png",
      "origin:https://tiny.example": "",
    }) }),
  };
  vm.runInNewContext(await readFile(new URL("../icon-assets.js", import.meta.url), "utf8"), context);
  await context.window.siteIconAssets.load();
  assert.equal(context.window.siteIconAssets.origin("https://muuuuu.org/some/page"), "assets/site-icons/cccc3333.png");
  assert.equal(context.window.siteIconAssets.origin("https://other.example/"), "");
  assert.equal(context.window.siteIconAssets.originBlocked("https://tiny.example/"), true);
  assert.equal(context.window.siteIconAssets.originBlocked("https://muuuuu.org/"), false);
});

test("archive accepts image signatures, not HTML error pages", () => {
  assert.equal(imageExtension(Buffer.from("89504e470d0a1a0a00000000", "hex")), "png");
  assert.equal(imageExtension(Buffer.from("ffd8ffe00000000000000000", "hex")), "jpg");
  assert.equal(imageExtension(Buffer.from("<html>not an icon</html>")), "");
});

test("archive rejects private and local addresses", () => {
  for (const address of ["127.0.0.1", "10.1.1.1", "192.168.1.2", "172.16.1.1", "169.254.169.254", "::1", "100.64.1.1"]) {
    assert.equal(publicAddress(address), false);
  }
  assert.equal(publicAddress("8.8.8.8"), true);
});

test("manifest only resolves archived safe paths and keeps source-specific matches", async () => {
  const storage = new Map();
  const context = {
    window: {}, AbortSignal,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    fetch: async () => ({ ok: true, json: async () => ({
      "https://example.com/icon.png": "assets/site-icons/abcdef.png",
      "https://bad.test/icon.png": "https://another.test/track.png",
    }) }),
  };
  vm.runInNewContext(await readFile(new URL("../icon-assets.js", import.meta.url), "utf8"), context);
  await context.window.siteIconAssets.load();
  assert.equal(context.window.siteIconAssets.archived("https://example.com/icon.png"), "assets/site-icons/abcdef.png");
  assert.equal(context.window.siteIconAssets.archived("https://bad.test/icon.png"), "");
  assert.equal(context.window.siteIconAssets.archived("https://example.com/new.png"), "");
});

test("image byte cache returns a local blob without fetching the source", async () => {
  let networkCalls = 0;
  const cache = { match: async () => ({ blob: async () => new Blob(["image"]) }) };
  const context = { window: { caches: true }, caches: { open: async () => cache },
    URL: { createObjectURL: () => "blob:cached-image" },
    fetch: async () => { networkCalls++; },
  };
  vm.runInNewContext(await readFile(new URL("../icon-assets.js", import.meta.url), "utf8"), context);
  assert.equal(await context.window.siteIconAssets.cached("https://example.com/icon.png"), "blob:cached-image");
  assert.equal(networkCalls, 0);
});

test("cached manifest does not wait for a slow network refresh", async () => {
  const context = {
    window: {}, AbortSignal,
    localStorage: {
      getItem: () => JSON.stringify({ "https://example.com/icon.png": "assets/site-icons/abcdef.png" }),
      setItem() {},
    },
    fetch: () => new Promise(() => {}),
  };
  vm.runInNewContext(await readFile(new URL("../icon-assets.js", import.meta.url), "utf8"), context);
  const result = await Promise.race([
    context.window.siteIconAssets.load().then(() => "ready"),
    new Promise(resolve => setTimeout(() => resolve("blocked"), 50)),
  ]);
  assert.equal(result, "ready");
  assert.equal(context.window.siteIconAssets.archived("https://example.com/icon.png"), "assets/site-icons/abcdef.png");
});

test("blocked sources are marked and fresh bundled entries beat cached ones", async () => {
  const storage = new Map([["banana-icon-bytes-v1", JSON.stringify({
    "https://example.com/icon.png": "assets/site-icons/aaaa1111.png",
  })]]);
  const context = {
    window: {}, AbortSignal,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    fetch: async () => ({ ok: true, json: async () => ({
      "https://example.com/icon.png": "assets/site-icons/bbbb2222.png",
      "https://a.favicon.im/example.com?larger=true": "",
      "https://bad.test/icon.png": "javascript:alert(1)",
    }) }),
  };
  vm.runInNewContext(await readFile(new URL("../icon-assets.js", import.meta.url), "utf8"), context);
  await context.window.siteIconAssets.load();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(context.window.siteIconAssets.archived("https://example.com/icon.png"), "assets/site-icons/bbbb2222.png");
  assert.equal(context.window.siteIconAssets.blocked("https://a.favicon.im/example.com?larger=true"), true);
  assert.equal(context.window.siteIconAssets.archived("https://a.favicon.im/example.com?larger=true"), "");
  assert.equal(context.window.siteIconAssets.blocked("https://example.com/icon.png"), false);
  assert.equal(context.window.siteIconAssets.blocked("https://bad.test/icon.png"), false);
});

test("cached navigation renders before GitHub resolves, unchanged data does not rebuild icons", async () => {
  const source = await readFile(new URL("../script.js", import.meta.url), "utf8");
  const start = source.indexOf("async function bootstrap() {");
  const end = source.indexOf('\ndocument.querySelector("#export-navigation")', start);
  const data = [{ title: "主页", sites: [] }];
  let finishSync;
  let renders = 0;
  const context = {
    sections: data, pendingBookmarkSite: null, isAdminMode: false,
    sectionsStorageKey: "sections", sectionsVersionKey: "version", sectionsDataVersion: "1",
    window: { siteIconAssets: { load: async () => {} }, githubNavigation: {
      token: "", load: () => new Promise(resolve => { finishSync = resolve; }),
    } },
    getBookmarkSiteFromUrl: () => null, loadSections: async () => {},
    refreshWidgetFeeds() {}, renderSections() { renders++; },
    ensureHomeSection() {}, removeFallbackSiteIcons() {},
    setAdminMode() {}, setSyncStatus() {}, handlePendingBookmarkSite() {},
    localStorage: { setItem() {} }, document: { querySelector: () => ({}) },
  };
  vm.runInNewContext(source.slice(start, end), context);
  const ready = context.bootstrap();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(renders, 1, "first paint must not wait for GitHub");
  finishSync(data);
  await ready;
  assert.equal(renders, 1, "unchanged synchronization must preserve loaded images");
});

test("backplate detection keeps opaque square icons full-bleed and tiles transparent logos", async () => {
  const source = await readFile(new URL("../script.js", import.meta.url), "utf8");
  const start = source.indexOf("const iconSampleSize = 32;");
  const end = source.indexOf("function siteIconNeedsBackplate(image) {", start);
  assert.ok(start > -1 && end > start);
  const context = {};
  vm.runInNewContext(source.slice(start, end), context);
  const size = 32;
  const pixels = (paint) => {
    const data = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const alpha = paint(x, y);
        data[(y * size + x) * 4 + 3] = alpha;
      }
    }
    return data;
  };
  // Opaque app icon: fills the tile edge to edge.
  assert.equal(context.iconNeedsBackplateFromPixels(pixels(() => 255), size, size), false);
  // Rounded-square icon: transparent only at the four corners (~4%).
  assert.equal(
    context.iconNeedsBackplateFromPixels(
      pixels((x, y) => ((x < 3 || x > 28) && (y < 3 || y > 28) ? 0 : 255)), size, size),
    false,
  );
  // Filled circular icon (~21% transparent corners): must sit on a white tile
  // so it matches the rounded-square icons instead of floating as a circle.
  assert.equal(
    context.iconNeedsBackplateFromPixels(
      pixels((x, y) => ((x - 15.5) ** 2 + (y - 15.5) ** 2 <= 15.5 ** 2 ? 255 : 0)), size, size),
    true,
  );
  // Padded logo: opaque centre with a transparent frame.
  assert.equal(
    context.iconNeedsBackplateFromPixels(
      pixels((x, y) => (x > 5 && x < 26 && y > 5 && y < 26 ? 255 : 0)), size, size),
    true,
  );
  // Three floating shapes on transparency: no edge midpoint coverage.
  assert.equal(
    context.iconNeedsBackplateFromPixels(
      pixels((x, y) => ((x - 9) ** 2 + (y - 11) ** 2 <= 49) || ((x - 19) ** 2 + (y - 15) ** 2 <= 49) || ((x - 13) ** 2 + (y - 24) ** 2 <= 49) ? 255 : 0), size, size),
    true,
  );
  assert.equal(context.iconNeedsBackplateFromPixels(new Uint8ClampedArray(0), size, size), true);
});
