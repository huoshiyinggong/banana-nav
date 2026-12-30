import { readFile, writeFile, mkdir, readdir, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";

const minimumIconEdge = 48;
const maximumIconBytes = 1048576;
const maximumHtmlBytes = 524288;
const maximumManifestBytes = 131072;
const maximumRedirects = 4;
const userAgent = "banana-nav-icon-archiver/1.0";

export const iconPathPattern = /^assets\/site-icons\/[a-f0-9]+\.(png|jpg|gif|webp|ico|svg)$/;

// Sites whose icon field is empty or whose persisted source is unusable get a
// second archive keyed by site origin. This lets image-less entries still ship
// a local high-resolution icon discovered from their own homepage HTML.
export function originKey(siteUrl) {
  try {
    const url = new URL(siteUrl);
    return /^https?:$/.test(url.protocol) ? `origin:${url.origin}` : "";
  } catch (_) {
    return "";
  }
}

export function imageExtension(bytes) {
  const hex = bytes.subarray(0, 12).toString("hex");
  if (hex.startsWith("89504e470d0a1a0a")) return "png";
  if (hex.startsWith("ffd8ff")) return "jpg";
  if (hex.startsWith("474946383761") || hex.startsWith("474946383961")) return "gif";
  if (hex.startsWith("00000100")) return "ico";
  if (bytes.length >= 12
    && bytes.toString("ascii", 0, 4) === "RIFF"
    && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  const head = bytes.subarray(0, 1024).toString("utf8").replace(/^\uFEFF/, "").trimStart();
  if (/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return "svg";
  return "";
}

export function publicAddress(address) {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
}

function jpegDimensions(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) { offset++; continue; }
    let marker = bytes[offset + 1];
    while (marker === 0xff && offset + 2 < bytes.length) { offset++; marker = bytes[offset + 1]; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 4 > bytes.length) break;
    const length = bytes.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 9 > bytes.length) break;
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
    }
    offset += 2 + length;
  }
  return null;
}

export function imageDimensions(bytes, extension = imageExtension(bytes)) {
  if (extension === "png") {
    if (bytes.length < 24) return null;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (extension === "gif") {
    if (bytes.length < 10) return null;
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (extension === "ico") {
    if (bytes.length < 6) return null;
    const count = bytes.readUInt16LE(4);
    let best = null;
    for (let index = 0; index < count; index++) {
      const offset = 6 + index * 16;
      if (offset + 16 > bytes.length) break;
      const width = bytes[offset] || 256;
      const height = bytes[offset + 1] || 256;
      if (!best || Math.min(width, height) > Math.min(best.width, best.height)) best = { width, height };
    }
    return best;
  }
  if (extension === "jpg") return jpegDimensions(bytes);
  return null;
}

// favicon.im answers unknown domains with HTTP 200 and a small grey-circle
// italic "f" SVG. Treat that response as a failure, not as a site icon.
export function isPlaceholderIcon(bytes, extension = imageExtension(bytes)) {
  if (extension !== "svg") return false;
  const text = bytes.toString("utf8");
  return /<svg[\s>]/i.test(text)
    && /#808080/i.test(text)
    && /times\s+new\s+roman/i.test(text)
    && /<text\b[^>]*>\s*f\s*<\/text>/i.test(text);
}

export function iconAcceptable(bytes, extension = imageExtension(bytes)) {
  if (!extension) return false;
  if (isPlaceholderIcon(bytes, extension)) return false;
  if (extension === "svg") return true;
  const size = imageDimensions(bytes, extension);
  // WebP dimensions are not parsed; reject unparseable formats we do parse.
  if (!size) return extension === "webp";
  return Math.min(size.width, size.height) >= minimumIconEdge;
}

function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function htmlAttribute(tag, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  if (!match) return "";
  return decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "").trim();
}

function sizeEdge(value) {
  let edge = 0;
  String(value || "").toLowerCase().split(/\s+/).forEach((token) => {
    const match = /^(\d+)x(\d+)$/.exec(token);
    if (match) edge = Math.max(edge, Math.min(Number(match[1]), Number(match[2])));
  });
  return edge;
}

function resolveUrl(href, baseUrl) {
  try {
    const url = new URL(href, baseUrl);
    return /^https?:$/.test(url.protocol) ? url.href : "";
  } catch (_) {
    return "";
  }
}

export function parseIconLinks(html, baseUrl) {
  const apple = [];
  const icons = [];
  const manifests = [];
  for (const match of String(html || "").matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const rel = htmlAttribute(tag, "rel").toLowerCase();
    const href = htmlAttribute(tag, "href");
    if (!rel || !href) continue;
    if (/(^|\s)manifest(\s|$)/.test(rel)) {
      const url = resolveUrl(href, baseUrl);
      if (url) manifests.push(url);
      continue;
    }
    if (/apple-touch-icon/.test(rel)) {
      const url = resolveUrl(href, baseUrl);
      if (url) apple.push({ url, edge: sizeEdge(htmlAttribute(tag, "sizes")) });
      continue;
    }
    if (/(^|\s)(shortcut\s+)?icon(\s|$)/.test(rel)) {
      const url = resolveUrl(href, baseUrl);
      if (url) icons.push({ url, edge: sizeEdge(htmlAttribute(tag, "sizes")) });
    }
  }
  return { apple, icons, manifests: [...new Set(manifests)] };
}

export function manifestIconCandidates(manifest, baseUrl) {
  const icons = Array.isArray(manifest?.icons) ? manifest.icons : [];
  const results = [];
  for (const icon of icons) {
    const src = typeof icon?.src === "string" ? icon.src : "";
    if (!src) continue;
    const url = resolveUrl(src, baseUrl);
    if (!url) continue;
    if (String(icon.purpose || "").toLowerCase().includes("monochrome")) continue;
    results.push({ url, edge: sizeEdge(icon.sizes) });
  }
  return results;
}

function sortByEdge(items) {
  return [...items].sort((a, b) => b.edge - a.edge);
}

// Order mirrors what iTab-class launchers do: declared high-resolution assets
// (manifest, apple-touch-icon, sized link icons) first, guessed paths next,
// stored source and favicon providers only as a last resort.
export function buildIconCandidates({ siteUrl, html = "", manifestEntries = [], persistedIcon = "" } = {}) {
  let origin;
  let hostname = "";
  try {
    const parsed = new URL(siteUrl);
    origin = parsed.origin;
    hostname = parsed.hostname;
  } catch (_) {
    return persistedIcon ? [persistedIcon] : [];
  }
  const links = parseIconLinks(html, siteUrl);
  const candidates = [];
  for (const entry of manifestEntries) {
    candidates.push(...sortByEdge(manifestIconCandidates(entry?.manifest, entry?.url || siteUrl)));
  }
  candidates.push(...sortByEdge(links.apple));
  candidates.push(...sortByEdge(links.icons));
  candidates.push(
    { url: `${origin}/apple-touch-icon.png` },
    { url: `${origin}/apple-touch-icon-precomposed.png` },
    { url: `${origin}/favicon.ico` },
  );
  if (persistedIcon) candidates.push({ url: persistedIcon });
  if (hostname) {
    candidates.push({ url: `https://a.favicon.im/${hostname}?larger=true` });
    const compact = hostname.replace(/^www\./, "");
    if (compact !== hostname) candidates.push({ url: `https://a.favicon.im/${compact}?larger=true` });
  }
  return [...new Set(candidates.map(candidate => candidate.url).filter(Boolean))];
}

async function fetchWithRedirects(source, options = {}) {
  const { timeout = 8000, maxBytes = maximumIconBytes } = options;
  let url = new URL(source);
  const signal = AbortSignal.timeout(timeout);
  for (let redirects = 0; redirects < maximumRedirects; redirects++) {
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error("非公开地址");
    const addresses = await lookup(url.hostname, { all: true, family: 4 });
    if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw new Error("非公网地址");
    const response = await fetch(url, {
      signal,
      redirect: "manual",
      headers: { "User-Agent": userAgent, Accept: "*/*" },
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      url = new URL(response.headers.get("location"), url);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`响应 ${response.status}`);
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error("响应过大");
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw new Error("响应过大");
      chunks.push(chunk);
    }
    return { bytes: Buffer.concat(chunks), url: url.href };
  }
  throw new Error("重定向过多");
}

async function downloadImage(source) {
  const { bytes } = await fetchWithRedirects(source, { timeout: 5000, maxBytes: maximumIconBytes });
  const extension = imageExtension(bytes);
  if (!extension) throw new Error("不是支持的图片文件");
  if (isPlaceholderIcon(bytes, extension)) throw new Error("来源返回了占位图");
  if (!iconAcceptable(bytes, extension)) throw new Error("图标尺寸不足");
  return { bytes, extension };
}

async function discoverSiteCandidates(site, persistedIcon) {
  let html = "";
  let pageUrl = site.url;
  const manifestEntries = [];
  try {
    const page = await fetchWithRedirects(site.url, { timeout: 8000, maxBytes: maximumHtmlBytes });
    pageUrl = page.url;
    html = page.bytes.toString("utf8");
    const links = parseIconLinks(html, pageUrl);
    for (const manifestUrl of links.manifests.slice(0, 2)) {
      try {
        const manifest = await fetchWithRedirects(manifestUrl, { timeout: 5000, maxBytes: maximumManifestBytes });
        manifestEntries.push({ url: manifest.url, manifest: JSON.parse(manifest.bytes.toString("utf8")) });
      } catch (_) { /* A broken manifest must not hide the page's icon links. */ }
    }
  } catch (_) { /* Blocked/slow homepages still get guessed paths and provider fallbacks. */ }
  return buildIconCandidates({ siteUrl: pageUrl, html, manifestEntries, persistedIcon });
}

async function removeOrphanedIcons(manifest) {
  const keep = new Set(Object.values(manifest).filter(Boolean).map(path => path.split("/").pop()));
  let removed = 0;
  try {
    for (const name of await readdir("assets/site-icons")) {
      if (keep.has(name)) continue;
      await unlink(`assets/site-icons/${name}`);
      removed++;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return removed;
}

export async function cacheIcons(input = "sites.json") {
  const sections = JSON.parse(await readFile(input, "utf8"));
  let previous = {};
  try { previous = JSON.parse(await readFile("data/icon-assets.json", "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const sites = sections.flatMap(section => section.sites);
  const sourceSites = new Map();
  for (const site of sites) {
    const source = String(site.icon || "").trim();
    if (!/^https?:\/\//.test(source)) continue;
    const list = sourceSites.get(source) || [];
    if (/^https?:\/\//.test(site.url || "")) list.push(site);
    sourceSites.set(source, list);
  }
  const originSites = new Map();
  const addOriginSite = (site) => {
    const key = originKey(site.url || "");
    if (key && !originSites.has(key)) originSites.set(key, site);
  };
  for (const site of sites) {
    const source = String(site.icon || "").trim();
    if (source.startsWith("data:")) continue; // inline uploads stay untouched
    if (!/^https?:\/\//.test(source)) {
      addOriginSite(site);
      continue;
    }
    // Sources previously marked unusable (tiny favicon or placeholder) still
    // deserve one attempt keyed by the site itself, in case the homepage
    // declares a better manifest / apple-touch-icon than the stored URL.
    if (previous[source] === "" && /^https?:\/\//.test(site.url || "")) addOriginSite(site);
  }
  const items = [
    ...[...sourceSites].map(([key, list]) => ({ key, site: list[0], persistedIcon: key, kind: "source" })),
    ...[...originSites].map(([key, site]) => ({ key, site, persistedIcon: "", kind: "origin" })),
  ];
  const manifest = {};
  let downloaded = 0;
  let reused = 0;
  let unavailable = 0;
  await mkdir("assets/site-icons", { recursive: true });
  await mkdir("data", { recursive: true });
  const queue = [...items];
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (queue.length) {
      const item = queue.shift();
      const saved = previous[item.key];
      if (iconPathPattern.test(saved || "")) {
        try {
          const bytes = await readFile(saved);
          if (iconAcceptable(bytes, imageExtension(bytes))) {
            manifest[item.key] = saved;
            reused++;
            continue;
          }
        } catch (_) { /* Rebuild missing or unusable archive files. */ }
      }
      try {
        if (!item.site) throw new Error("没有可用站点地址");
        const candidates = await discoverSiteCandidates(item.site, item.persistedIcon);
        let image = null;
        for (const candidate of candidates) {
          try { image = await downloadImage(candidate); break; }
          catch (_) { /* Try the next, highest quality source. */ }
        }
        if (!image) throw new Error("图标暂不可用");
        const { bytes, extension } = image;
        const hash = createHash("sha256").update(bytes).digest("hex");
        const path = `assets/site-icons/${hash}.${extension}`;
        await writeFile(path, bytes);
        manifest[item.key] = path;
        downloaded++;
      } catch (_) {
        // Empty string marks a source with no usable icon, so the client skips
        // its remote/placeholder fallback instead of retrying it on every visit.
        manifest[item.key] = "";
        unavailable++;
      }
    }
  }));
  const ordered = Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b)));
  await writeFile("data/icon-assets.json", JSON.stringify(ordered, null, 2) + "\n");
  const removed = await removeOrphanedIcons(ordered);
  const archived = Object.values(ordered).filter(Boolean).length;
  console.log(`Icons: ${sourceSites.size} sources + ${originSites.size} origin keys, ${archived} archived (${reused} reused, ${downloaded} downloaded), ${unavailable} unavailable, ${removed} orphan files removed`);
  return ordered;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await cacheIcons(process.argv[2]);
}
