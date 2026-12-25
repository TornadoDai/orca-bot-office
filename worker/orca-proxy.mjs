import { execFile } from "node:child_process";

const PROXY_CACHE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;
const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks5:", "socks5h:"]);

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

export function redactProxyUrl(proxyUrl) {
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
