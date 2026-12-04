import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

const PROXY_CACHE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks5:", "socks5h:"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CURL_STATUS_MARKER = "\n__ORCA_HTTP_STATUS__:";

let systemProxyCache = { fetchedAt: 0, platform: "", value: null };

export function clearProxyCache() {
  systemProxyCache = { fetchedAt: 0, platform: "", value: null };
}

export function normalizeProxyUrl(raw, defaultProtocol = "http:") {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  const candidate = trimmed.includes("://") ? trimmed : `${defaultProtocol}//${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) return null;
  if (parsed.protocol === "socks:") {
    return parsed.href.replace(/^socks:/i, "socks5h:").replace(/\/+$/, "");
  }
  return parsed.href.replace(/\/+$/, "");
}

function redactProxyUrl(proxyUrl) {
  try {
    const u = new URL(proxyUrl);
    if (u.username || u.password) {
      u.username = "***";
      u.password = "";
    }
    return u.href.replace(/\/+$/, "");
  } catch {
    return "proxy";
  }
}

function buildProxyUrl(scheme, host, port) {
  const cleanHost = String(host || "").trim();
  if (!cleanHost) return null;
  if (cleanHost.includes("://")) return normalizeProxyUrl(cleanHost, `${scheme}:`);
  const cleanPort = String(port || "").trim();
  const formattedHost = cleanHost.includes(":") && !cleanHost.startsWith("[") ? `[${cleanHost}]` : cleanHost;
  const hostPort = cleanPort && cleanPort !== "0" ? `${formattedHost}:${cleanPort}` : formattedHost;
  return normalizeProxyUrl(`${scheme}://${hostPort}`, `${scheme}:`);
}

function parseIpv4ToInt(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length === 0 || parts.length > 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  while (nums.length < 4) nums.push(0);
  return (((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0);
}

function matchIpv4Cidr(hostname, rule) {
  const slashIdx = rule.indexOf("/");
  if (slashIdx <= 0) return false;
  const baseIp = parseIpv4ToInt(rule.slice(0, slashIdx));
  const targetIp = parseIpv4ToInt(hostname);
  const prefix = Number(rule.slice(slashIdx + 1));
  if (baseIp === null || targetIp === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (baseIp & mask) === (targetIp & mask);
}

function splitRuleHostPort(rule) {
  if (rule.startsWith("[")) {
    const end = rule.indexOf("]");
    if (end > 0) {
      const host = rule.slice(1, end);
      const rest = rule.slice(end + 1);
      return { host, port: rest.startsWith(":") ? rest.slice(1) : "" };
    }
  }
  const firstColon = rule.indexOf(":");
  const lastColon = rule.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    return { host: rule.slice(0, firstColon), port: rule.slice(firstColon + 1) };
  }
  return { host: rule, port: "" };
}

function matchNoProxyRule(hostname, port, rawRule) {
  const rule = String(rawRule || "").trim().toLowerCase();
  if (!rule) return false;
  if (rule === "*") return true;
  if (rule === "<local>") {
    return !hostname.includes(".") || hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  }
  if (rule.includes("/") && matchIpv4Cidr(hostname, rule)) return true;

  const { host: rawHost, port: rulePort } = splitRuleHostPort(rule);
  if (rulePort && rulePort !== port) return false;
  const host = rawHost.replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === hostname) return true;
  if (host.startsWith("*.")) {
    const suffix = host.slice(2);
    return hostname === suffix || hostname.endsWith(`.${suffix}`);
  }
  if (host.startsWith(".")) {
    const suffix = host.slice(1);
    return hostname === suffix || hostname.endsWith(`.${suffix}`);
  }
  if (host.includes("*")) {
    const escaped = host.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`, "i").test(hostname);
  }
  return hostname.endsWith(`.${host}`);
}

export function shouldBypassProxy(targetUrl, noProxyInput) {
  if (!noProxyInput) return false;
  let url;
  try {
    url = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return false;
  }
  const rules = Array.isArray(noProxyInput)
    ? noProxyInput
    : String(noProxyInput)
        .split(/[,;\s]+/)
        .filter(Boolean);
  if (!rules.length) return false;

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return rules.some((rule) => matchNoProxyRule(hostname, port, rule));
}

export function parseScutilProxyOutput(output) {
  const dict = {};
  const exceptions = [];
  const lines = String(output || "").split(/\r?\n/);
  let inExceptions = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (inExceptions) {
      if (line === "}") {
        inExceptions = false;
        continue;
      }
      const itemMatch = line.match(/^\d+\s*:\s*(.+)$/);
      if (itemMatch) exceptions.push(itemMatch[1].trim());
      continue;
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true;
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_]+)\s*:\s*(.+)$/);
    if (kv) dict[kv[1]] = kv[2].trim();
  }

  return {
    http: dict.HTTPEnable === "1" ? buildProxyUrl("http", dict.HTTPProxy, dict.HTTPPort) : null,
    https: dict.HTTPSEnable === "1" ? buildProxyUrl("http", dict.HTTPSProxy, dict.HTTPSPort) : null,
    socks: dict.SOCKSEnable === "1" ? buildProxyUrl("socks5h", dict.SOCKSProxy, dict.SOCKSPort) : null,
    exceptions,
  };
}

export function parseWindowsProxyRegOutput(output) {
  const empty = { http: null, https: null, socks: null, exceptions: [] };
  const values = {};
  const lines = String(output || "").split(/\r?\n/);

  for (const rawLine of lines) {
    const match = rawLine.match(/^\s*(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_[A-Z0-9_]+\s+(.*)$/i);
    if (match) values[match[1].toLowerCase()] = match[2].trim();
  }

  const enableRaw = values.proxyenable || "";
  const enabled = enableRaw ? Number(enableRaw) : 0;
  if (!Number.isFinite(enabled) || enabled === 0) return empty;

  const exceptions = String(values.proxyoverride || "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  const serverRaw = String(values.proxyserver || "").trim();
  if (!serverRaw) return { ...empty, exceptions };

  const result = { http: null, https: null, socks: null, exceptions };
  if (serverRaw.includes("=")) {
    for (const part of serverRaw.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const proto = part.slice(0, idx).trim().toLowerCase();
      const addr = part.slice(idx + 1).trim();
      if (proto === "http") result.http = normalizeProxyUrl(addr, "http:");
      else if (proto === "https") result.https = normalizeProxyUrl(addr, "http:");
      else if (proto === "socks" || proto === "socks5") result.socks = normalizeProxyUrl(addr, "socks5h:");
    }
    return result;
  }

  if (/^socks/i.test(serverRaw)) {
    result.socks = normalizeProxyUrl(serverRaw, "socks5h:");
  } else {
    const normalized = normalizeProxyUrl(serverRaw, "http:");
    result.http = normalized;
    result.https = normalized;
  }
  return result;
}

function defaultExecRunner(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, encoding: "utf8" }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || ""));
    });
  });
}

export async function detectSystemProxy(options = {}) {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now();
  const bypassCache = Boolean(options.bypassCache || options.execRunner);
  const runner = options.execRunner || defaultExecRunner;
  const empty = { http: null, https: null, socks: null, exceptions: [] };

  if (
    !bypassCache &&
    systemProxyCache.value &&
    systemProxyCache.platform === platform &&
    now - systemProxyCache.fetchedAt < PROXY_CACHE_TTL_MS
  ) {
    return systemProxyCache.value;
  }

  let detected = empty;
  try {
    if (platform === "darwin") {
      const out = await runner("scutil", ["--proxy"], PROBE_TIMEOUT_MS);
      detected = parseScutilProxyOutput(out);
    } else if (platform === "win32") {
      const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
      const out = await runner("reg", ["query", key], PROBE_TIMEOUT_MS);
      detected = parseWindowsProxyRegOutput(out);
    }
  } catch {
    detected = empty;
  }

  if (!bypassCache) {
    systemProxyCache = { fetchedAt: now, platform, value: detected };
  }
  return detected;
}

export async function resolveProxyForUrl(targetUrl, options = {}) {
  let url;
  try {
    url = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const env = options.env ?? process.env;
  const envNoProxy = env.NO_PROXY || env.no_proxy || "";
  if (shouldBypassProxy(url, envNoProxy)) return null;

  const envKeys =
    url.protocol === "https:"
      ? ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
      : ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];

  for (const key of envKeys) {
    const candidate = normalizeProxyUrl(env[key]);
    if (candidate) return candidate;
  }

  const sys = options.systemProxy !== undefined ? options.systemProxy : await detectSystemProxy(options);
  if (!sys) return null;
  if (shouldBypassProxy(url, sys.exceptions)) return null;

  if (url.protocol === "https:") return sys.https || sys.http || sys.socks || null;
  return sys.http || sys.socks || null;
}

export function formatNetworkError(err, timeoutMs) {
  if (!err) return "Unknown network error";
  if (err.name === "AbortError" || err.code === "ETIMEDOUT") {
    return timeoutMs ? `Request timed out after ${timeoutMs}ms` : "Request timed out";
  }
  const cause = err.cause && typeof err.cause === "object" ? err.cause : null;
  const code = cause?.code || err.code || "";
  const causeMsg = cause?.message || "";
  const baseMsg = String(err.message || err);

  if (baseMsg.toLowerCase() === "fetch failed") {
    if (code && causeMsg) return `Network error (${code}): ${causeMsg}`;
    if (code) return `Network error (${code})`;
    if (causeMsg) return `Network error: ${causeMsg}`;
    return "Network error (fetch failed — check internet connection or system proxy)";
  }
  if (code && !baseMsg.includes(code)) return `${baseMsg} (${code})`;
  return baseMsg;
}

function buildProxyAuthHeader(proxy) {
  if (!proxy.username && !proxy.password) return "";
  const user = decodeURIComponent(proxy.username || "");
  const pass = decodeURIComponent(proxy.password || "");
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

function normalizeRequestHeaders(rawHeaders, bodyBuf) {
  const headers = {};
  if (rawHeaders && typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v !== undefined && v !== null) headers[k] = String(v);
    }
  }
  const hasLen = Object.keys(headers).some((k) => k.toLowerCase() === "content-length");
  if (bodyBuf && !hasLen) headers["Content-Length"] = String(bodyBuf.length);
  return headers;
}

function collectResponseText(res, maxBytes = MAX_RESPONSE_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    res.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy(new Error(`Response exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    res.on("error", reject);
  });
}

function buildConnectRequest(target, proxy, options) {
  const targetPort = Number(target.port || 443);
  const authority = `${target.hostname}:${targetPort}`;
  const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
  const proxyAuth = buildProxyAuthHeader(proxy);
  const headers = { Host: authority };
  if (proxyAuth) headers["Proxy-Authorization"] = proxyAuth;
  const proxyMod = proxy.protocol === "https:" ? https : http;
  const req = proxyMod.request({
    host: proxy.hostname,
    port: proxyPort,
    method: "CONNECT",
    path: authority,
    headers,
    rejectUnauthorized: options.proxyRejectUnauthorized ?? true,
  });
  return { req, targetPort };
}

function sendTunneledHttpsRequest(socket, target, targetPort, options, done) {
  const method = String(options.method || "GET").toUpperCase();
  const bodyBuf = options.body != null ? Buffer.from(String(options.body), "utf8") : null;
  const reqHeaders = normalizeRequestHeaders(options.headers, bodyBuf);
  reqHeaders.Host = target.host;
  reqHeaders.Connection = "close";

  const state = { tlsSocket: null, innerReq: null };
  const reqOpts = {
    hostname: target.hostname,
    port: targetPort,
    path: `${target.pathname}${target.search}`,
    method,
    headers: reqHeaders,
    agent: false,
    rejectUnauthorized: options.rejectUnauthorized ?? true,
    createConnection: (connectOpts) => {
      const tlsOpts = {
        ...connectOpts,
        socket,
        host: target.hostname,
        rejectUnauthorized: options.rejectUnauthorized ?? true,
      };
      if (options.ca) tlsOpts.ca = options.ca;
      if (net.isIP(target.hostname)) delete tlsOpts.servername;
      else tlsOpts.servername = target.hostname;
      const tlsSocket = tls.connect(tlsOpts);
      state.tlsSocket = tlsSocket;
      return tlsSocket;
    },
  };
  if (options.ca) reqOpts.ca = options.ca;

  const innerReq = https.request(reqOpts, async (res) => {
    try {
      const text = await collectResponseText(res);
      done(null, { status: res.statusCode || 0, headers: res.headers, text });
    } catch (err) {
      done(err);
    }
  });
  state.innerReq = innerReq;
  innerReq.on("error", (err) => done(err));
  if (bodyBuf) innerReq.write(bodyBuf);
  innerReq.end();
  return state;
}

function requestViaHttpConnect(target, proxy, options, timeoutMs) {
  return new Promise((resolve, reject) => {
    const { req: proxyReq, targetPort } = buildConnectRequest(target, proxy, options);
    let settled = false;
    let tunnelSocket = null;
    let tunneled = null;

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { tunneled?.tlsSocket?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
      if (err) {
        try { tunneled?.innerReq?.destroy(); } catch {}
        reject(err);
      } else {
        resolve(val);
      }
    };

    const timer = setTimeout(() => {
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      try { proxyReq.destroy(err); } catch {}
      done(err);
    }, timeoutMs);

    proxyReq.on("error", (err) => done(err));
    proxyReq.on("connect", (proxyRes, socket, head) => {
      tunnelSocket = socket;
      if (proxyRes.statusCode !== 200) {
        const err = new Error(`Proxy CONNECT failed (HTTP ${proxyRes.statusCode})`);
        err.code = "EPROXYCONNECT";
        return done(err);
      }
      if (head && head.length > 0) socket.unshift(head);
      tunneled = sendTunneledHttpsRequest(socket, target, targetPort, options, done);
    });
    proxyReq.end();
  });
}

function requestViaHttpForward(target, proxy, options, timeoutMs) {
  return new Promise((resolve, reject) => {
    const method = String(options.method || "GET").toUpperCase();
    const bodyBuf = options.body != null ? Buffer.from(String(options.body), "utf8") : null;
    const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
    const reqHeaders = normalizeRequestHeaders(options.headers, bodyBuf);
    reqHeaders.Host = target.host;
    reqHeaders.Connection = "close";
    const proxyAuth = buildProxyAuthHeader(proxy);
    if (proxyAuth) reqHeaders["Proxy-Authorization"] = proxyAuth;

    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    const proxyMod = proxy.protocol === "https:" ? https : http;
    const req = proxyMod.request(
      {
        host: proxy.hostname,
        port: proxyPort,
        method,
        path: target.href,
        headers: reqHeaders,
        rejectUnauthorized: options.proxyRejectUnauthorized ?? true,
      },
      async (res) => {
        try {
          const text = await collectResponseText(res);
          done(null, { status: res.statusCode || 0, headers: res.headers, text });
        } catch (err) {
          done(err);
        }
      }
    );

    const timer = setTimeout(() => {
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      try { req.destroy(err); } catch {}
      done(err);
    }, timeoutMs);

    req.on("error", (err) => done(err));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function requestViaHttpProxy(targetUrl, proxyUrl, options, timeoutMs, redirectsLeft = 3) {
  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const start = Date.now();
  const res =
    target.protocol === "https:"
      ? await requestViaHttpConnect(target, proxy, options, timeoutMs)
      : await requestViaHttpForward(target, proxy, options, timeoutMs);

  const method = String(options.method || "GET").toUpperCase();
  const loc = res.headers?.location;
  if (redirectsLeft > 0 && loc && REDIRECT_STATUSES.has(res.status) && (method === "GET" || method === "HEAD")) {
    const nextUrl = new URL(loc, target).href;
    const remaining = Math.max(500, timeoutMs - (Date.now() - start));
    return requestViaHttpProxy(nextUrl, proxyUrl, options, remaining, redirectsLeft - 1);
  }
  return { ok: res.status >= 200 && res.status < 300, status: res.status, text: res.text };
}

function resolveCurlBinary(platform = process.platform) {
  if (platform === "win32") return "curl.exe";
  if (platform === "darwin" && fs.existsSync("/usr/bin/curl")) return "/usr/bin/curl";
  return "curl";
}

function buildCurlSocksArgs(targetUrl, proxyUrl, options, timeoutMs) {
  const socksProxy = proxyUrl.replace(/^socks5?:/i, "socks5h:");
  const method = String(options.method || "GET").toUpperCase();
  const maxSec = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
  const args = [
    "-sS", "-L", "--max-redirs", "3",
    "--proxy", socksProxy,
    "--max-time", maxSec,
    "-X", method,
    "-w", `${CURL_STATUS_MARKER}%{http_code}`,
  ];
  if (options.rejectUnauthorized === false) args.push("-k");
  if (options.headers && typeof options.headers === "object") {
    for (const [k, v] of Object.entries(options.headers)) {
      if (v === undefined || v === null) continue;
      const cleanK = String(k).replace(/[\r\n:]/g, "");
      const cleanV = String(v).replace(/[\r\n]/g, "");
      if (cleanK) args.push("-H", `${cleanK}: ${cleanV}`);
    }
  }
  const hasBody = options.body !== undefined && options.body !== null;
  if (hasBody) args.push("--data-binary", "@-");
  args.push("--", String(targetUrl));
  return { args, hasBody };
}

function requestViaCurlSocks(targetUrl, proxyUrl, options, timeoutMs) {
  return new Promise((resolve, reject) => {
    const { args, hasBody } = buildCurlSocksArgs(targetUrl, proxyUrl, options, timeoutMs);
    const child = spawn(resolveCurlBinary(), args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let settled = false;

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (err) reject(err);
      else resolve(val);
    };

    const killTimer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      done(err);
    }, timeoutMs + 1000);

    child.stdout.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        try { child.kill("SIGKILL"); } catch {}
        done(new Error(`Response exceeded ${MAX_RESPONSE_BYTES} bytes`));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => done(err));
    child.on("close", (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        return done(new Error(stderr || `curl SOCKS5 proxy failed (exit ${code})`));
      }
      const rawOut = Buffer.concat(stdoutChunks).toString("utf8");
      const markerIdx = rawOut.lastIndexOf(CURL_STATUS_MARKER);
      if (markerIdx < 0) return done(new Error("curl SOCKS5 proxy returned malformed response"));
      const text = rawOut.slice(0, markerIdx);
      const status = Number(rawOut.slice(markerIdx + CURL_STATUS_MARKER.length).trim()) || 0;
      done(null, { ok: status >= 200 && status < 300, status, text });
    });

    child.stdin.on("error", () => {});
    if (hasBody) child.stdin.end(String(options.body), "utf8");
    else child.stdin.end();
  });
}

async function directFetch(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const fetchOpts = { ...options, signal: ctrl.signal };
    delete fetchOpts.ca;
    delete fetchOpts.rejectUnauthorized;
    delete fetchOpts.proxyRejectUnauthorized;
    const res = await fetch(url, fetchOpts);
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonResponse(raw) {
  let json = null;
  try {
    json = raw.text ? JSON.parse(raw.text) : null;
  } catch {}
  return { ok: raw.ok, status: raw.status, json, text: raw.text };
}

export async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 6000, transportOpts = {}) {
  const proxyUrl =
    transportOpts.proxyUrl !== undefined
      ? normalizeProxyUrl(transportOpts.proxyUrl)
      : await resolveProxyForUrl(url, transportOpts);

  if (proxyUrl) {
    try {
      const raw = /^socks/i.test(proxyUrl)
        ? await requestViaCurlSocks(url, proxyUrl, options, timeoutMs)
        : await requestViaHttpProxy(url, proxyUrl, options, timeoutMs);
      return parseJsonResponse(raw);
    } catch (proxyErr) {
      try {
        const direct = await directFetch(url, options, timeoutMs);
        return parseJsonResponse(direct);
      } catch (directErr) {
        const pMsg = formatNetworkError(proxyErr, timeoutMs);
        const dMsg = formatNetworkError(directErr, timeoutMs);
        const err = new Error(`Proxy (${redactProxyUrl(proxyUrl)}) failed: ${pMsg}; direct fallback failed: ${dMsg}`);
        err.cause = directErr;
        throw err;
      }
    }
  }

  try {
    const direct = await directFetch(url, options, timeoutMs);
    return parseJsonResponse(direct);
  } catch (err) {
    const wrapped = new Error(formatNetworkError(err, timeoutMs));
    wrapped.cause = err;
    throw wrapped;
  }
}
