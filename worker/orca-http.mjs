import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import {
  clearProxyCache,
  detectSystemProxy,
  normalizeProxyUrl,
  parseScutilProxyOutput,
  parseWindowsProxyRegOutput,
  redactProxyUrl,
  resolveProxyForUrl,
  shouldBypassProxy,
} from "./orca-proxy.mjs";

export {
  clearProxyCache,
  detectSystemProxy,
  normalizeProxyUrl,
  parseScutilProxyOutput,
  parseWindowsProxyRegOutput,
  resolveProxyForUrl,
  shouldBypassProxy,
};

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CURL_STATUS_MARKER = "\n__ORCA_HTTP_STATUS__:";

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

function makeResponseLimitError(maxBytes) {
  const err = new Error(`Response exceeded ${maxBytes} bytes`);
  err.code = "ERESPONSE_TOO_LARGE";
  err.noFallback = true;
  return err;
}

function collectResponseBuffer(res, opts = {}) {
  const maxBytes = opts.maxBytes ?? MAX_RESPONSE_BYTES;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { res.destroy(); } catch {}
      reject(err);
    };

    if (typeof opts.onHeaders === "function") {
      try {
        if (opts.onHeaders(res.statusCode || 0, res.headers || {}) === "skip-body") {
          settled = true;
          try { res.destroy(); } catch {}
          resolve(Buffer.alloc(0));
          return;
        }
      } catch (err) {
        fail(err);
        return;
      }
    }

    const clRaw = res.headers?.["content-length"];
    if (clRaw !== undefined) {
      const cl = Number(Array.isArray(clRaw) ? clRaw[0] : clRaw);
      if (Number.isFinite(cl) && cl > maxBytes) {
        fail(makeResponseLimitError(maxBytes));
        return;
      }
    }

    const chunks = [];
    let total = 0;
    res.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        fail(makeResponseLimitError(maxBytes));
        return;
      }
      chunks.push(buf);
    });
    res.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
    res.on("error", (err) => fail(err));
    res.on("aborted", () => fail(new Error("Response stream aborted")));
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

  const state = { tlsSocket: null, innerReq: null, agent: null };
  const tunnelAgent = new https.Agent({ keepAlive: false });
  tunnelAgent.createConnection = (connectOpts) => {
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
  };
  state.agent = tunnelAgent;

  const reqOpts = {
    hostname: target.hostname,
    port: targetPort,
    path: `${target.pathname}${target.search}`,
    method,
    headers: reqHeaders,
    agent: tunnelAgent,
    rejectUnauthorized: options.rejectUnauthorized ?? true,
  };
  if (options.ca) reqOpts.ca = options.ca;

  const innerReq = https.request(reqOpts, async (res) => {
    try {
      const buffer = await collectResponseBuffer(res, { maxBytes: options.maxBytes, onHeaders: options.onHeaders });
      done(null, { status: res.statusCode || 0, headers: res.headers, buffer, text: options.binary ? "" : buffer.toString("utf8") });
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
      try { tunneled?.agent?.destroy(); } catch {}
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
    let req = null;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { req?.destroy(); } catch {}
        reject(err);
      } else {
        resolve(val);
      }
    };

    const proxyMod = proxy.protocol === "https:" ? https : http;
    req = proxyMod.request(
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
          const buffer = await collectResponseBuffer(res, { maxBytes: options.maxBytes, onHeaders: options.onHeaders });
          done(null, { status: res.statusCode || 0, headers: res.headers, buffer, text: options.binary ? "" : buffer.toString("utf8") });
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

function makePinnedLookup(pinned) {
  return (_host, opts, cb) => {
    const callback = typeof opts === "function" ? opts : cb;
    const wantAll = typeof opts === "object" && opts && opts.all;
    if (wantAll) callback(null, [{ address: pinned.address, family: pinned.family }]);
    else callback(null, pinned.address, pinned.family);
  };
}

function requestDirectSingleHop(target, options, timeoutMs) {
  return new Promise((resolve, reject) => {
    const method = String(options.method || "GET").toUpperCase();
    const reqHeaders = normalizeRequestHeaders(options.headers, null);
    reqHeaders.Connection = "close";
    const isHttps = target.protocol === "https:";
    const mod = isHttps ? https : http;
    const reqOpts = {
      hostname: target.hostname.replace(/^\[|\]$/g, ""),
      port: Number(target.port || (isHttps ? 443 : 80)),
      path: `${target.pathname}${target.search}`,
      method,
      headers: reqHeaders,
      agent: false,
    };
    if (options.pinnedAddress) reqOpts.lookup = makePinnedLookup(options.pinnedAddress);
    if (isHttps) {
      reqOpts.rejectUnauthorized = options.rejectUnauthorized ?? true;
      if (options.ca) reqOpts.ca = options.ca;
      if (!net.isIP(reqOpts.hostname)) reqOpts.servername = reqOpts.hostname;
    }

    let settled = false;
    let req = null;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { req?.destroy(); } catch {}
        reject(err);
      } else {
        resolve(val);
      }
    };

    req = mod.request(reqOpts, async (res) => {
      try {
        const buffer = await collectResponseBuffer(res, { maxBytes: options.maxBytes, onHeaders: options.onHeaders });
        done(null, { status: res.statusCode || 0, headers: res.headers || {}, buffer });
      } catch (err) {
        done(err);
      }
    });

    const timer = setTimeout(() => {
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      done(err);
    }, timeoutMs);

    req.on("error", (err) => done(err));
    req.end();
  });
}

function parseRawHttpHeaderBlock(rawHeaderStr) {
  const lines = rawHeaderStr.split(/\r?\n/);
  const statusMatch = (lines.shift() || "").match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})/i);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  const headers = {};
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim().toLowerCase();
    const v = line.slice(idx + 1).trim();
    if (k) headers[k] = headers[k] ? `${headers[k]}, ${v}` : v;
  }
  return { status, headers };
}

function requestViaCurlSocksBinary(targetUrl, proxyUrl, options, timeoutMs) {
  return new Promise((resolve, reject) => {
    const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
    const socksProxy = proxyUrl.replace(/^socks5?:/i, "socks5h:");
    const maxSec = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
    const args = ["-sS", "-i", "--proxy", socksProxy, "--max-time", maxSec, "-X", String(options.method || "GET").toUpperCase()];
    if (options.rejectUnauthorized === false) args.push("-k");
    for (const [k, v] of Object.entries(options.headers || {})) {
      if (v === undefined || v === null) continue;
      const ck = String(k).replace(/[\r\n:]/g, ""), cv = String(v).replace(/[\r\n]/g, "");
      if (ck) args.push("-H", `${ck}: ${cv}`);
    }
    args.push("--", String(targetUrl));

    const child = spawn(resolveCurlBinary(), args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let headerBuf = Buffer.alloc(0), headersParsed = false, status = 0, headers = {}, bodyTotal = 0, settled = false;
    const bodyChunks = [], stderrChunks = [];
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (err) { try { child.kill("SIGKILL"); } catch {} reject(err); }
      else resolve(val);
    };
    const killTimer = setTimeout(() => {
      done(Object.assign(new Error(`Request timed out after ${timeoutMs}ms`), { code: "ETIMEDOUT" }));
    }, timeoutMs + 1000);

    const pushBody = (buf) => {
      if (!buf.length) return;
      bodyTotal += buf.length;
      if (bodyTotal > maxBytes) return done(makeResponseLimitError(maxBytes));
      bodyChunks.push(buf);
    };

    child.stdout.on("data", (chunk) => {
      if (settled) return;
      if (headersParsed) return pushBody(chunk);
      headerBuf = Buffer.concat([headerBuf, chunk]);
      while (!headersParsed) {
        const sep = headerBuf.indexOf("\r\n\r\n");
        if (sep < 0) {
          if (headerBuf.length > 65536) return done(new Error("SOCKS5 proxy response headers too large"));
          return;
        }
        const parsed = parseRawHttpHeaderBlock(headerBuf.subarray(0, sep).toString("latin1"));
        headerBuf = headerBuf.subarray(sep + 4);
        if (parsed.status >= 100 && parsed.status < 200) continue;
        status = parsed.status;
        headers = parsed.headers;
        headersParsed = true;
        if (typeof options.onHeaders === "function") {
          try {
            if (options.onHeaders(status, headers) === "skip-body") {
              try { child.kill("SIGKILL"); } catch {}
              return done(null, { status, headers, buffer: Buffer.alloc(0) });
            }
          } catch (err) {
            return done(err);
          }
        }
        const cl = Number(headers["content-length"]);
        if (Number.isFinite(cl) && cl > maxBytes) return done(makeResponseLimitError(maxBytes));
        pushBody(headerBuf);
        headerBuf = Buffer.alloc(0);
      }
    });
    child.stderr.on("data", (c) => stderrChunks.push(c));
    child.on("error", (err) => done(err));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) return done(new Error(Buffer.concat(stderrChunks).toString("utf8").trim() || `curl SOCKS5 proxy failed (exit ${code})`));
      if (!headersParsed) return done(new Error("curl SOCKS5 proxy returned malformed response"));
      done(null, { status, headers, buffer: Buffer.concat(bodyChunks, bodyTotal) });
    });
  });
}

export async function fetchBinarySingleHop(url, options = {}, timeoutMs = 7000, transportOpts = {}) {
  const target = url instanceof URL ? url : new URL(String(url));
  const proxyUrl =
    transportOpts.proxyUrl !== undefined
      ? normalizeProxyUrl(transportOpts.proxyUrl)
      : await resolveProxyForUrl(target, transportOpts);
  const reqOpts = { ...options, binary: true };

  const runDirect = async () => {
    const pinnedAddress = typeof transportOpts.resolveDirect === "function" ? await transportOpts.resolveDirect(target) : null;
    return requestDirectSingleHop(target, { ...reqOpts, pinnedAddress }, timeoutMs);
  };

  if (proxyUrl) {
    try {
      const proxy = new URL(proxyUrl);
      if (/^socks/i.test(proxyUrl)) return await requestViaCurlSocksBinary(target.href, proxyUrl, reqOpts, timeoutMs);
      return target.protocol === "https:"
        ? await requestViaHttpConnect(target, proxy, reqOpts, timeoutMs)
        : await requestViaHttpForward(target, proxy, reqOpts, timeoutMs);
    } catch (proxyErr) {
      if (proxyErr?.noFallback) throw proxyErr;
      try {
        return await runDirect();
      } catch (directErr) {
        if (directErr?.noFallback) throw directErr;
        const pMsg = formatNetworkError(proxyErr, timeoutMs);
        const dMsg = formatNetworkError(directErr, timeoutMs);
        const err = new Error(`Proxy (${redactProxyUrl(proxyUrl)}) failed: ${pMsg}; direct fallback failed: ${dMsg}`);
        err.cause = directErr;
        throw err;
      }
    }
  }

  try {
    return await runDirect();
  } catch (err) {
    if (err?.noFallback) throw err;
    const wrapped = new Error(formatNetworkError(err, timeoutMs));
    wrapped.cause = err;
    throw wrapped;
  }
}
