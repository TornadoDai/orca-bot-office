import dns from "node:dns";
import net from "node:net";
import { fetchBinarySingleHop } from "./orca-http.mjs";

export const VALID_WINDOW_CITIES = new Set([
  "default",
  "shanghai",
  "beijing",
  "shenzhen",
  "tokyo",
  "newyork",
  "custom",
]);
export const VALID_WINDOW_TIME_MODES = new Set(["auto", "morning", "day", "dusk", "night"]);
export const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_UPLOAD_DATA_URL_LENGTH = 320_000;
export const MAX_CUSTOM_URL_LENGTH = 2048;
export const MAX_REDIRECTS = 3;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "instance-data",
]);

function normalizeContentType(raw) {
  return String(raw || "").split(";")[0].trim().toLowerCase();
}

export function isAllowedRasterMime(rawContentType) {
  return ALLOWED_IMAGE_MIMES.has(normalizeContentType(rawContentType));
}

export function validateWindowDataUrl(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.trim()) {
    throw new Error("Invalid image data URL");
  }
  if (dataUrl.length > MAX_UPLOAD_DATA_URL_LENGTH) {
    throw new Error("Uploaded window image exceeds size limit");
  }
  const match = dataUrl.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new Error("Unsupported image data URL format");
  }
  const mime = match[1].toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mime)) {
    throw new Error(`Unsupported image MIME type: ${mime} (SVG and non-raster formats are not allowed)`);
  }
  const payload = match[2].replace(/\s+/g, "");
  if (!payload || payload.length % 4 === 1) {
    throw new Error("Malformed base64 image payload");
  }
  return { mime, dataUrl };
}

function parseIpv4Octets(ip) {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

function parseIpv6Groups(rawIp) {
  const clean = String(rawIp || "").toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!net.isIPv6(clean)) return null;

  let ipv6Str = clean;
  const lastColon = ipv6Str.lastIndexOf(":");
  if (lastColon >= 0 && ipv6Str.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(ipv6Str.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ipv6Str = `${ipv6Str.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ipv6Str.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const full = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return null;
  const groups = full.map((hex) => parseInt(hex, 16));
  return groups.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? groups : null;
}

function embeddedIpv4FromGroups(g) {
  return `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
}

export function isBlockedIpAddress(rawIp) {
  const clean = String(rawIp || "").trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!clean) return true;

  const v4 = parseIpv4Octets(clean);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 0) return true; // 0.0.0.0/8 unspecified
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    return false;
  }

  const g = parseIpv6Groups(clean);
  if (g) {
    const firstSixZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    const firstFiveZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (firstSixZero && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if (
      g[0] === 0xfd00 && g[1] === 0x0ec2 &&
      g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254
    ) {
      return true; // fd00:ec2::254 AWS IPv6 IMDS
    }
    if (firstFiveZero && g[5] === 0xffff) {
      return isBlockedIpAddress(embeddedIpv4FromGroups(g)); // ::ffff:0:0/96 IPv4-mapped IPv6
    }
    if (firstSixZero && (g[6] !== 0 || g[7] > 1)) {
      return isBlockedIpAddress(embeddedIpv4FromGroups(g)); // ::a.b.c.d IPv4-compatible IPv6
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isBlockedIpAddress(embeddedIpv4FromGroups(g)); // 64:ff9b::/96 NAT64 well-known prefix
    }
    return false;
  }

  return false;
}

export function validateWindowSnapshotUrl(rawUrl) {
  const str = String(rawUrl || "").trim();
  if (!str) throw new Error("Snapshot URL is required");
  if (str.length > MAX_CUSTOM_URL_LENGTH) {
    throw new Error(`Snapshot URL exceeds ${MAX_CUSTOM_URL_LENGTH} character limit`);
  }

  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    throw new Error("Invalid snapshot URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Only http:// or https:// image URLs are supported");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Snapshot URL must not contain embedded credentials");
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) throw new Error("Snapshot URL is missing a valid hostname");
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost")) {
    throw new Error(`Blocked snapshot host: ${host}`);
  }
  const hostNoZone = host.split("%")[0];
  if (net.isIP(hostNoZone) && isBlockedIpAddress(hostNoZone)) {
    throw new Error(`Blocked snapshot IP address: ${hostNoZone}`);
  }

  return parsed;
}

export async function resolveAndValidateDns(hostname, lookupFn = null) {
  const cleanHost = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const noZone = cleanHost.split("%")[0];
  const literalFamily = net.isIP(noZone);
  if (literalFamily) {
    if (isBlockedIpAddress(noZone)) {
      throw new Error(`Blocked snapshot IP address: ${noZone}`);
    }
    return { address: noZone, family: literalFamily };
  }

  const resolver = lookupFn || ((host, opts) => dns.promises.lookup(host, opts));
  const records = await resolver(cleanHost, { all: true, verbatim: true });
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (!list.length) {
    throw new Error(`DNS resolution returned no addresses for ${cleanHost}`);
  }
  for (const rec of list) {
    const addr = String(rec?.address || "").trim();
    if (!addr || isBlockedIpAddress(addr)) {
      const err = new Error(`Blocked resolved IP address (${addr || "invalid"}) for ${cleanHost}`);
      err.noFallback = true;
      throw err;
    }
  }
  const first = list[0];
  return { address: first.address, family: first.family || net.isIP(first.address) || 4 };
}

export async function fetchLiveWindowSnapshot(rawUrl, options = {}) {
  const str = String(rawUrl || "").trim();
  if (!str) return null;

  const maxBytes = options.maxBytes ?? MAX_SNAPSHOT_BYTES;
  const timeoutMs = options.timeoutMs ?? 7000;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const singleHopFn = options.fetchSingleHop || fetchBinarySingleHop;
  const transportOpts = options.transportOpts || {};
  const startedAt = Date.now();

  let currentUrl = str;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = validateWindowSnapshotUrl(currentUrl);
    const remainingMs = Math.max(500, timeoutMs - (Date.now() - startedAt));
    let validatedMime = "";

    const res = await singleHopFn(
      parsed.href,
      {
        method: "GET",
        headers: {
          Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.1",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
        },
        maxBytes,
        ca: options.ca,
        rejectUnauthorized: options.rejectUnauthorized,
        onHeaders: (status, headers) => {
          if (REDIRECT_STATUSES.has(status)) return "skip-body";
          if (status < 200 || status >= 300) {
            const err = new Error(`HTTP ${status}`);
            err.noFallback = true;
            throw err;
          }
          const ct = normalizeContentType(headers["content-type"]);
          if (!isAllowedRasterMime(ct)) {
            const err = new Error(`Unsupported image Content-Type: ${ct || "unknown"}`);
            err.noFallback = true;
            throw err;
          }
          validatedMime = ct;
        },
      },
      remainingMs,
      {
        ...transportOpts,
        resolveDirect: (target) => resolveAndValidateDns(target.hostname, options.dnsLookup || null),
      }
    );

    if (REDIRECT_STATUSES.has(res.status)) {
      const loc = String(res.headers?.location || "").trim();
      if (!loc) throw new Error(`Redirect (HTTP ${res.status}) missing Location header`);
      if (hop >= maxRedirects) throw new Error(`Too many redirects (max ${maxRedirects})`);
      currentUrl = new URL(loc, parsed).href;
      continue;
    }

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}`);
    }
    const ct = validatedMime || normalizeContentType(res.headers?.["content-type"]);
    if (!isAllowedRasterMime(ct)) {
      throw new Error(`Unsupported image Content-Type: ${ct || "unknown"}`);
    }
    const buf = Buffer.isBuffer(res.buffer) ? res.buffer : Buffer.from(res.buffer || []);
    if (!buf.length) throw new Error("Empty image response");
    if (buf.length > maxBytes) throw new Error(`Snapshot image exceeds ${maxBytes} bytes limit`);
    return `data:${ct};base64,${buf.toString("base64")}`;
  }

  throw new Error(`Too many redirects (max ${maxRedirects})`);
}

export function createWindowViewController({
  orca,
  readOptions,
  scheduleRefresh,
  fetchSnapshot = fetchLiveWindowSnapshot,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  let snapshotTimer = null;
  let timerGen = 0;
  let imageSeq = 0;
  let deactivated = false;
  let cachedWindowImage = { url: "", dataUrl: "", fetchedAt: 0, error: "" };

  function clearSnapshotTimer() {
    if (snapshotTimer) {
      clearIntervalFn(snapshotTimer);
      snapshotTimer = null;
    }
  }

  function clearCachedImage() {
    cachedWindowImage = { url: "", dataUrl: "", fetchedAt: 0, error: "" };
  }

  async function resolveCurrentWindowImage({ force = false, seq = imageSeq } = {}) {
    if (deactivated || seq !== imageSeq) return { dataUrl: "", source: "stale", error: "", stale: true };
    const opts = await readOptions();
    if (deactivated || seq !== imageSeq) return { dataUrl: "", source: "stale", error: "", stale: true };
    if (opts.windowCity !== "custom") {
      clearCachedImage();
      return { dataUrl: "", source: "preset", error: "" };
    }
    if (opts.windowCustomUrl) {
      if (cachedWindowImage.url !== opts.windowCustomUrl) {
        clearCachedImage();
      }
      const staleMs = opts.windowRefreshSeconds * 1000;
      if (
        !force &&
        cachedWindowImage.url === opts.windowCustomUrl &&
        cachedWindowImage.dataUrl &&
        Date.now() - cachedWindowImage.fetchedAt < staleMs
      ) {
        return {
          dataUrl: cachedWindowImage.dataUrl,
          source: "liveUrl",
          fetchedAt: cachedWindowImage.fetchedAt,
          error: "",
        };
      }
      try {
        const dataUrl = await fetchSnapshot(opts.windowCustomUrl);
        if (deactivated || seq !== imageSeq) return { dataUrl: "", source: "stale", error: "", stale: true };
        cachedWindowImage = { url: opts.windowCustomUrl, dataUrl, fetchedAt: Date.now(), error: "" };
        return { dataUrl, source: "liveUrl", fetchedAt: cachedWindowImage.fetchedAt, error: "" };
      } catch (err) {
        if (deactivated || seq !== imageSeq) return { dataUrl: "", source: "stale", error: "", stale: true };
        const msg = err?.message || String(err);
        cachedWindowImage = { ...cachedWindowImage, url: opts.windowCustomUrl, error: msg };
        return {
          dataUrl: cachedWindowImage.dataUrl || "",
          source: "liveUrl",
          fetchedAt: cachedWindowImage.fetchedAt,
          error: msg,
        };
      }
    }
    const stored = await orca.storage?.get?.("windowCustomDataUrl").catch(() => null);
    if (deactivated || seq !== imageSeq) return { dataUrl: "", source: "stale", error: "", stale: true };
    if (typeof stored === "string" && stored) {
      try {
        validateWindowDataUrl(stored);
        return { dataUrl: stored, source: "upload", error: "" };
      } catch {
        return { dataUrl: "", source: "none", error: "" };
      }
    }
    return { dataUrl: "", source: "none", error: "" };
  }

  async function resetWindowSnapshotTimer() {
    const gen = ++timerGen;
    clearSnapshotTimer();
    if (deactivated) return;

    const opts = await readOptions();
    if (deactivated || gen !== timerGen) return;
    if (opts.windowCity !== "custom" || !opts.windowCustomUrl) {
      clearCachedImage();
      return;
    }

    snapshotTimer = setIntervalFn(async () => {
      if (deactivated || gen !== timerGen) {
        clearSnapshotTimer();
        return;
      }
      const seq = imageSeq;
      const res = await resolveCurrentWindowImage({ force: true, seq }).catch(() => null);
      if (deactivated || gen !== timerGen || seq !== imageSeq || res?.stale) return;
      if (res && typeof res.dataUrl === "string") {
        orca.panels?.post?.("office.windowImage", res);
      }
    }, opts.windowRefreshSeconds * 1000);
  }

  async function setWindowView(input = {}) {
    if (deactivated) return { ok: false, deactivated: true };
    const city = VALID_WINDOW_CITIES.has(input.city) ? input.city : "default";
    const timeMode = VALID_WINDOW_TIME_MODES.has(input.timeMode) ? input.timeMode : "auto";

    let validatedCustomUrl;
    if (typeof input.customUrl === "string") {
      const cleanUrl = input.customUrl.trim();
      if (cleanUrl) {
        validateWindowSnapshotUrl(cleanUrl);
      }
      validatedCustomUrl = cleanUrl;
    }

    let validatedDataUrl;
    if (!input.clearImage && typeof input.dataUrl === "string") {
      validateWindowDataUrl(input.dataUrl);
      validatedDataUrl = input.dataUrl;
    }

    const seq = ++imageSeq;
    await orca.settings?.set?.("windowCity", city);
    await orca.settings?.set?.("windowTimeMode", timeMode);
    if (deactivated) return { ok: false, deactivated: true };

    if (input.refreshSeconds !== undefined) {
      const sec = Math.max(30, Math.min(600, Math.round(Number(input.refreshSeconds) || 60)));
      await orca.settings?.set?.("windowRefreshSeconds", sec);
    }

    if (input.clearImage) {
      await orca.storage?.delete?.("windowCustomDataUrl").catch(() => {});
      await orca.settings?.set?.("windowCustomUrl", "");
      clearCachedImage();
    } else if (validatedDataUrl !== undefined) {
      await orca.storage?.set?.("windowCustomDataUrl", validatedDataUrl);
      await orca.settings?.set?.("windowCustomUrl", "");
      clearCachedImage();
    } else if (validatedCustomUrl !== undefined) {
      await orca.settings?.set?.("windowCustomUrl", validatedCustomUrl);
      if (validatedCustomUrl !== cachedWindowImage.url) {
        clearCachedImage();
      }
    }

    if (city !== "custom") {
      clearCachedImage();
    }
    if (deactivated) return { ok: false, deactivated: true };

    await resetWindowSnapshotTimer();
    if (deactivated || seq !== imageSeq) return { ok: !deactivated, city, timeMode, stale: seq !== imageSeq };

    let imgRes = { dataUrl: "", source: "preset", error: "" };
    if (city === "custom") {
      imgRes = input.clearImage
        ? { dataUrl: "", source: "none", error: "" }
        : await resolveCurrentWindowImage({ force: Boolean(input.forceFetch), seq });
    }
    if (deactivated || seq !== imageSeq || imgRes?.stale) {
      return { ok: !deactivated, city, timeMode, stale: seq !== imageSeq };
    }
    orca.panels?.post?.("office.windowImage", imgRes);

    scheduleRefresh?.(150, true);
    return { ok: true, city, timeMode, ...imgRes };
  }

  function deactivate() {
    deactivated = true;
    timerGen += 1;
    imageSeq += 1;
    clearSnapshotTimer();
    clearCachedImage();
  }

  return {
    resolveCurrentWindowImage,
    resetWindowSnapshotTimer,
    setWindowView,
    deactivate,
  };
}
