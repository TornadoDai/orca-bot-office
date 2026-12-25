import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearProxyCache,
  detectSystemProxy,
  fetchBinarySingleHop,
  fetchJsonWithTimeout,
  formatNetworkError,
  parseScutilProxyOutput,
  parseWindowsProxyRegOutput,
  resolveProxyForUrl,
  shouldBypassProxy,
} from "../worker/orca-http.mjs";

// Note: All scutil / reg query strings below are synthetic test fixtures (构造样本).

test("parseScutilProxyOutput parses enabled HTTP/HTTPS/SOCKS and ExceptionsList", () => {
  const sample = `
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : localhost
    2 : *.local
    3 : 169.254/16
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}
`;
  const parsed = parseScutilProxyOutput(sample);
  assert.equal(parsed.http, "http://127.0.0.1:7890");
  assert.equal(parsed.https, "http://127.0.0.1:7890");
  assert.equal(parsed.socks, "socks5h://127.0.0.1:7891");
  assert.deepEqual(parsed.exceptions, ["127.0.0.1", "localhost", "*.local", "169.254/16"]);
});

test("parseScutilProxyOutput handles disabled proxies and SOCKS-only config", () => {
  const disabled = `
<dictionary> {
  HTTPEnable : 0
  HTTPProxy : 127.0.0.1
  HTTPPort : 7890
  HTTPSEnable : 0
  SOCKSEnable : 0
}
`;
  assert.deepEqual(parseScutilProxyOutput(disabled), {
    http: null,
    https: null,
    socks: null,
    exceptions: [],
  });

  const socksOnly = `
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSProxy : ::1
  SOCKSPort : 1080
}
`;
  const parsed = parseScutilProxyOutput(socksOnly);
  assert.equal(parsed.http, null);
  assert.equal(parsed.https, null);
  assert.equal(parsed.socks, "socks5h://[::1]:1080");
});

test("parseWindowsProxyRegOutput parses single, per-protocol, disabled, and ProxyOverride", () => {
  const single = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    localhost;127.*;10.*;<local>
`;
  assert.deepEqual(parseWindowsProxyRegOutput(single), {
    http: "http://127.0.0.1:7890",
    https: "http://127.0.0.1:7890",
    socks: null,
    exceptions: ["localhost", "127.*", "10.*", "<local>"],
  });

  const perProto = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080
    ProxyOverride    REG_SZ    *.corp.local;<local>
`;
  assert.deepEqual(parseWindowsProxyRegOutput(perProto), {
    http: "http://127.0.0.1:8080",
    https: "http://127.0.0.1:8443",
    socks: "socks5h://127.0.0.1:1080",
    exceptions: ["*.corp.local", "<local>"],
  });

  const disabled = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
`;
  assert.deepEqual(parseWindowsProxyRegOutput(disabled), {
    http: null,
    https: null,
    socks: null,
    exceptions: [],
  });
});

test("shouldBypassProxy matches exact, suffix, wildcard, CIDR, localhost, and port rules", () => {
  assert.equal(shouldBypassProxy("https://example.com/a", "*"), true);
  assert.equal(shouldBypassProxy("http://localhost:3000/api", "localhost,127.0.0.1"), true);
  assert.equal(shouldBypassProxy("http://127.0.0.1:8080/", "localhost,127.0.0.1"), true);
  assert.equal(shouldBypassProxy("https://api.example.com/v1", ".example.com"), true);
  assert.equal(shouldBypassProxy("https://example.com/v1", ".example.com"), true);
  assert.equal(shouldBypassProxy("https://notexample.com/v1", ".example.com"), false);
  assert.equal(shouldBypassProxy("https://svc.local/v1", "*.local"), true);
  assert.equal(shouldBypassProxy("http://169.254.10.20/meta", ["169.254/16"]), true);
  assert.equal(shouldBypassProxy("http://169.255.10.20/meta", ["169.254/16"]), false);
  assert.equal(shouldBypassProxy("http://intranet/path", "<local>"), true);
  assert.equal(shouldBypassProxy("https://api.github.com/", "<local>"), false);
  assert.equal(shouldBypassProxy("https://api.example.com:8443/", "api.example.com:8443"), true);
  assert.equal(shouldBypassProxy("https://api.example.com:9443/", "api.example.com:8443"), false);
});

test("resolveProxyForUrl respects NO_PROXY, env precedence, and OS fallback", async () => {
  const sysProxy = {
    http: "http://127.0.0.1:7890",
    https: "http://127.0.0.1:7890",
    socks: "socks5h://127.0.0.1:7891",
    exceptions: ["127.0.0.1", "localhost", "*.internal"],
  };

  assert.equal(
    await resolveProxyForUrl("https://orca-bot-market.tornadodai.workers.dev/api/bots", {
      env: { HTTPS_PROXY: "http://127.0.0.1:9001", ALL_PROXY: "socks5://127.0.0.1:9002" },
      systemProxy: sysProxy,
    }),
    "http://127.0.0.1:9001"
  );

  assert.equal(
    await resolveProxyForUrl("http://example.com/api", {
      env: { HTTP_PROXY: "127.0.0.1:9003", HTTPS_PROXY: "http://127.0.0.1:9001" },
      systemProxy: sysProxy,
    }),
    "http://127.0.0.1:9003"
  );

  assert.equal(
    await resolveProxyForUrl("https://example.com/api", {
      env: { all_proxy: "socks5://127.0.0.1:1080" },
      systemProxy: sysProxy,
    }),
    "socks5://127.0.0.1:1080"
  );

  assert.equal(
    await resolveProxyForUrl("https://api.example.com/v1", {
      env: { HTTPS_PROXY: "http://127.0.0.1:9001", NO_PROXY: ".example.com" },
      systemProxy: sysProxy,
    }),
    null
  );

  assert.equal(
    await resolveProxyForUrl("https://orca-bot-market.tornadodai.workers.dev/api/bots", {
      env: {},
      systemProxy: sysProxy,
    }),
    "http://127.0.0.1:7890"
  );

  assert.equal(
    await resolveProxyForUrl("https://service.internal/v1", {
      env: {},
      systemProxy: sysProxy,
    }),
    null
  );

  assert.equal(
    await resolveProxyForUrl("https://orca-bot-market.tornadodai.workers.dev/api/bots", {
      env: {},
      systemProxy: { http: null, https: null, socks: "socks5h://127.0.0.1:7891", exceptions: [] },
    }),
    "socks5h://127.0.0.1:7891"
  );
});

test("detectSystemProxy uses injected runner and safely falls back on error", async () => {
  clearProxyCache();
  const res = await detectSystemProxy({
    platform: "darwin",
    execRunner: async () => "HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7897\n",
  });
  assert.equal(res.https, "http://127.0.0.1:7897");

  const failed = await detectSystemProxy({
    platform: "win32",
    execRunner: async () => {
      throw new Error("reg command timed out");
    },
  });
  assert.deepEqual(failed, { http: null, https: null, socks: null, exceptions: [] });
});

function createSelfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-http-test-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath, "-out", certPath,
    "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ], { stdio: "ignore" });
  return {
    dir,
    key: fs.readFileSync(keyPath, "utf8"),
    cert: fs.readFileSync(certPath, "utf8"),
  };
}

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

test("end-to-end HTTP CONNECT proxy tunnel supports HTTPS GET/POST and binary single-hop with actual tunnel bytes", async () => {
  const certInfo = createSelfSignedCert();
  const sampleBinary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]); // 构造：二进制 PNG 样本
  const serverRemotePorts = [];
  const targetServer = https.createServer({ key: certInfo.key, cert: certInfo.cert }, (req, res) => {
    serverRemotePorts.push(req.socket.remotePort);
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/snap.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(sampleBinary);
        return;
      }
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        method: req.method,
        url: req.url,
        clientId: req.headers["x-client-id"] || "",
        received: bodyStr ? JSON.parse(bodyStr) : null,
      }));
    });
  });

  const connectLogs = [];
  const expectedAuth = `Basic ${Buffer.from("alice:secret123").toString("base64")}`;
  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on("connect", (req, clientSocket, head) => {
    const rec = {
      url: req.url,
      auth: req.headers["proxy-authorization"],
      upstreamLocalPort: 0,
      bytesFromClient: 0,
      bytesFromUpstream: 0,
      closed: false,
    };
    connectLogs.push(rec);
    if (req.headers["proxy-authorization"] !== expectedAuth) {
      clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      rec.upstreamLocalPort = upstream.localPort;
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) {
        rec.bytesFromClient += head.length;
        upstream.write(head);
      }
      clientSocket.on("data", (d) => { rec.bytesFromClient += d.length; });
      upstream.on("data", (d) => { rec.bytesFromUpstream += d.length; });
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("close", () => {
      rec.closed = true;
      clientSocket.destroy();
    });
    clientSocket.on("close", () => upstream.destroy());
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });

  try {
    const targetPort = await listenServer(targetServer);
    const proxyPort = await listenServer(proxyServer);
    const proxyUrl = `http://alice:secret123@127.0.0.1:${proxyPort}`;

    const getRes = await fetchJsonWithTimeout(
      `https://127.0.0.1:${targetPort}/api/bots?limit=5`,
      { headers: { "X-Client-Id": "cid-1" }, ca: certInfo.cert },
      5000,
      { proxyUrl }
    );
    assert.equal(getRes.ok, true);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.method, "GET");
    assert.equal(getRes.json.url, "/api/bots?limit=5");
    assert.equal(getRes.json.clientId, "cid-1");

    const postRes = await fetchJsonWithTimeout(
      `https://127.0.0.1:${targetPort}/api/bots/b1/like`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client-Id": "cid-2" },
        body: JSON.stringify({ liked: true }),
        ca: certInfo.cert,
      },
      5000,
      { proxyUrl }
    );
    assert.equal(postRes.ok, true);
    assert.equal(postRes.json.method, "POST");
    assert.deepEqual(postRes.json.received, { liked: true });

    const binRes = await fetchBinarySingleHop(
      `https://127.0.0.1:${targetPort}/snap.png`,
      { ca: certInfo.cert },
      5000,
      { proxyUrl }
    );
    assert.equal(binRes.status, 200);
    assert.deepEqual(binRes.buffer, sampleBinary);

    await new Promise((r) => setTimeout(r, 60));

    assert.equal(connectLogs.length, 3);
    assert.equal(serverRemotePorts.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.equal(connectLogs[i].url, `127.0.0.1:${targetPort}`);
      assert.equal(connectLogs[i].auth, expectedAuth);
      assert.ok(connectLogs[i].bytesFromClient > 0, `tunnel ${i} must forward client bytes, got ${connectLogs[i].bytesFromClient}`);
      assert.ok(connectLogs[i].bytesFromUpstream > 0, `tunnel ${i} must forward upstream bytes, got ${connectLogs[i].bytesFromUpstream}`);
      assert.equal(serverRemotePorts[i], connectLogs[i].upstreamLocalPort, `request ${i} must arrive via proxy tunnel socket`);
      assert.equal(connectLogs[i].closed, true, `tunnel ${i} socket must close cleanly`);
    }
  } finally {
    await closeServer(proxyServer);
    await closeServer(targetServer);
    fs.rmSync(certInfo.dir, { recursive: true, force: true });
  }
});

test("end-to-end HTTP proxy forward and automatic direct fallback when proxy is unreachable", async () => {
  const targetServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url, via: req.headers["x-test-via"] || "direct" }));
  });

  const forwarded = [];
  const proxyServer = http.createServer((req, res) => {
    forwarded.push(req.url);
    const parsed = new URL(req.url);
    const up = http.request(
      {
        host: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: req.method,
        headers: { ...req.headers, "x-test-via": "proxy" },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 200, upRes.headers);
        upRes.pipe(res);
      }
    );
    up.on("error", (err) => {
      res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(up);
  });

  // Allocate an unused port by opening & immediately closing a server
  const deadPortServer = net.createServer();
  const deadPort = await listenServer(deadPortServer);
  await closeServer(deadPortServer);

  try {
    const targetPort = await listenServer(targetServer);
    const proxyPort = await listenServer(proxyServer);

    const viaProxy = await fetchJsonWithTimeout(
      `http://127.0.0.1:${targetPort}/ping`,
      {},
      5000,
      { proxyUrl: `http://127.0.0.1:${proxyPort}` }
    );
    assert.equal(viaProxy.ok, true);
    assert.equal(viaProxy.json.via, "proxy");
    assert.equal(forwarded.length, 1);

    // Dead proxy should automatically fall back to direct fetch
    const fallback = await fetchJsonWithTimeout(
      `http://127.0.0.1:${targetPort}/fallback`,
      {},
      5000,
      { proxyUrl: `http://127.0.0.1:${deadPort}` }
    );
    assert.equal(fallback.ok, true);
    assert.equal(fallback.json.via, "direct");
    assert.equal(fallback.json.path, "/fallback");

    // Both proxy and target dead -> readable error with redacted credentials
    await assert.rejects(
      () =>
        fetchJsonWithTimeout(
          `http://127.0.0.1:${deadPort}/unreachable`,
          {},
          3000,
          { proxyUrl: `http://user:topsecret@127.0.0.1:${deadPort}` }
        ),
      (err) => {
        const msg = String(err?.message || "");
        assert.match(msg, /Proxy \(http:\/\/\*\*\*@127\.0\.0\.1:/);
        assert.doesNotMatch(msg, /topsecret/);
        assert.match(msg, /direct fallback failed/i);
        assert.notEqual(msg.trim().toLowerCase(), "fetch failed");
        return true;
      }
    );
  } finally {
    await closeServer(proxyServer);
    await closeServer(targetServer);
  }
});

test("formatNetworkError unpacks cause codes instead of leaking bare fetch failed", () => {
  const err = new TypeError("fetch failed");
  err.cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" });
  const msg = formatNetworkError(err, 5000);
  assert.match(msg, /ECONNREFUSED/);
  assert.notEqual(msg, "fetch failed");

  const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
  assert.equal(formatNetworkError(abortErr, 6000), "Request timed out after 6000ms");
});
