import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fetchBinarySingleHop } from "../worker/orca-http.mjs";
import {
  createWindowViewController,
  fetchLiveWindowSnapshot,
  isAllowedRasterMime,
  isBlockedIpAddress,
  MAX_SNAPSHOT_BYTES,
  resolveAndValidateDns,
  validateWindowDataUrl,
  validateWindowSnapshotUrl,
} from "../worker/orca-windows.mjs";

// Note: All URLs, image payloads, mock HTTP servers, and settings below are synthetic test fixtures (构造样本).
const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64"
); // 构造：最小 1x1 PNG 样本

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

test("validateWindowSnapshotUrl and isBlockedIpAddress block loopback, unspecified, link-local, metadata, credentials, and non-http schemes", () => {
  const blockedUrls = [
    "http://localhost/cam.jpg",
    "https://sub.localhost:8443/cam.jpg",
    "http://127.0.0.1/cam.jpg",
    "http://127.255.255.254:8080/cam.jpg",
    "http://0.0.0.0/cam.jpg",
    "http://0.12.34.56/cam.jpg",
    "http://[::1]/cam.jpg",
    "http://[::]/cam.jpg",
    "http://[::ffff:127.0.0.1]/cam.jpg",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[fe80::1]/cam.jpg",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "file:///etc/passwd",
    "ftp://example.com/cam.jpg",
    "data:image/png;base64,AAAA",
    "https://user:secret@example.com/cam.jpg",
    "https://onlyuser@example.com/cam.jpg",
  ];

  for (const url of blockedUrls) {
    assert.throws(() => validateWindowSnapshotUrl(url), `Expected blocked URL: ${url}`);
  }

  assert.equal(isBlockedIpAddress("::ffff:127.0.0.1"), true);
  assert.equal(isBlockedIpAddress("::ffff:7f00:1"), true);
  assert.equal(isBlockedIpAddress("::ffff:169.254.169.254"), true);
  assert.equal(isBlockedIpAddress("fe80::abcd%en0"), true);
  assert.equal(isBlockedIpAddress("fd00:ec2::254"), true);
  assert.equal(isBlockedIpAddress("8.8.8.8"), false);
  assert.equal(isBlockedIpAddress("2001:4860:4860::8888"), false);

  const ok = validateWindowSnapshotUrl("https://cdn.example.com/cam/snap.jpg?sig=abc&exp=123");
  assert.equal(ok.href, "https://cdn.example.com/cam/snap.jpg?sig=abc&exp=123");
});

test("resolveAndValidateDns rejects domains resolving to loopback, metadata, or IPv4-mapped IPv6", async () => {
  await assert.rejects(
    () => resolveAndValidateDns("evil.example.test", async () => [{ address: "127.0.0.1", family: 4 }]),
    /Blocked resolved IP/i
  );
  await assert.rejects(
    () => resolveAndValidateDns("meta.example.test", async () => [{ address: "169.254.169.254", family: 4 }]),
    /Blocked resolved IP/i
  );
  await assert.rejects(
    () => resolveAndValidateDns("v6mapped.example.test", async () => [{ address: "::ffff:127.0.0.1", family: 6 }]),
    /Blocked resolved IP/i
  );
  const ok = await resolveAndValidateDns("public.example.test", async () => [{ address: "93.184.216.34", family: 4 }]);
  assert.deepEqual(ok, { address: "93.184.216.34", family: 4 });
});

test("strict raster image allowlist blocks SVG and non-raster types for both MIME and dataUrl", () => {
  for (const okMime of ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "image/png; charset=binary"]) {
    assert.equal(isAllowedRasterMime(okMime), true);
  }
  for (const badMime of ["image/svg+xml", "image/svg+xml; charset=utf-8", "text/html", "application/octet-stream", ""]) {
    assert.equal(isAllowedRasterMime(badMime), false);
  }

  const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64")}`;
  assert.throws(() => validateWindowDataUrl(svgDataUrl), /SVG|Unsupported image MIME/i);
  assert.throws(() => validateWindowDataUrl("data:text/html;base64,PHNjcmlwdD4="), /Unsupported image MIME/i);
  assert.throws(() => validateWindowDataUrl(`data:image/png;base64,${"A".repeat(400_000)}`), /exceeds size limit/i);

  const validPngDataUrl = `data:image/png;base64,${TINY_PNG_BYTES.toString("base64")}`;
  assert.equal(validateWindowDataUrl(validPngDataUrl).mime, "image/png");
});

test("fetchLiveWindowSnapshot via HTTP proxy preserves signed query params, sends no-cache headers, and rejects SVG", async () => {
  const received = [];
  // 构造：本地模拟 HTTP 代理 + 源站一体化服务
  const proxyServer = http.createServer((req, res) => {
    const parsed = new URL(req.url);
    received.push({
      href: parsed.href,
      path: `${parsed.pathname}${parsed.search}`,
      cacheControl: req.headers["cache-control"],
      pragma: req.headers.pragma,
    });
    if (parsed.pathname === "/signed.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(TINY_PNG_BYTES);
      return;
    }
    if (parsed.pathname === "/evil.svg") {
      res.writeHead(200, { "Content-Type": "image/svg+xml" });
      res.end("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  try {
    const proxyPort = await listenServer(proxyServer);
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;
    const signedUrl =
      "http://cam.example.test/signed.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef99&Expires=1893456000";

    const dataUrl = await fetchLiveWindowSnapshot(signedUrl, { transportOpts: { proxyUrl } });
    assert.equal(dataUrl, `data:image/png;base64,${TINY_PNG_BYTES.toString("base64")}`);
    assert.equal(received.length, 1);
    assert.equal(received[0].href, signedUrl);
    assert.equal(received[0].path.includes("_bo_t"), false);
    assert.equal(received[0].cacheControl, "no-cache");
    assert.equal(received[0].pragma, "no-cache");

    await assert.rejects(
      () => fetchLiveWindowSnapshot("http://cam.example.test/evil.svg", { transportOpts: { proxyUrl } }),
      /Unsupported image Content-Type: image\/svg\+xml/i
    );
  } finally {
    await closeServer(proxyServer);
  }
});

test("streaming responses over 2 MB without Content-Length abort early without buffering unbounded data", async () => {
  let streamServerBytesSent = 0;
  let proxyStreamBytesSent = 0;

  // 构造：不带 Content-Length 的持续分块流模拟服务器（若不中止会持续写出 20 MB）
  const chunk = Buffer.alloc(64 * 1024, 0x41);
  const directOrigin = http.createServer((req, res) => {
    if (req.url === "/declared-large") {
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(MAX_SNAPSHOT_BYTES + 1024) });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "image/png" });
    let chunksLeft = 320; // 20 MB
    const pushMore = () => {
      if (res.destroyed || chunksLeft <= 0) {
        if (!res.destroyed) res.end();
        return;
      }
      chunksLeft -= 1;
      streamServerBytesSent += chunk.length;
      if (res.write(chunk)) setImmediate(pushMore);
      else res.once("drain", pushMore);
    };
    pushMore();
  });

  const proxyStreamServer = http.createServer((req, res) => {
    const parsed = new URL(req.url);
    if (parsed.pathname === "/declared-huge.png") {
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(MAX_SNAPSHOT_BYTES + 1) });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "image/png" });
    let chunksLeft = 320; // 20 MB
    const pushMore = () => {
      if (res.destroyed || chunksLeft <= 0) {
        if (!res.destroyed) res.end();
        return;
      }
      chunksLeft -= 1;
      proxyStreamBytesSent += chunk.length;
      if (res.write(chunk)) setImmediate(pushMore);
      else res.once("drain", pushMore);
    };
    pushMore();
  });

  try {
    const originPort = await listenServer(directOrigin);
    const proxyPort = await listenServer(proxyStreamServer);

    // 1) Direct streaming abort via fetchBinarySingleHop
    await assert.rejects(
      () => fetchBinarySingleHop(`http://127.0.0.1:${originPort}/stream`, { maxBytes: MAX_SNAPSHOT_BYTES }, 5000, { proxyUrl: null }),
      /exceeded 2097152 bytes/i
    );
    assert.ok(streamServerBytesSent < 10 * 1024 * 1024, `Direct stream should abort early, sent=${streamServerBytesSent}`);

    // 2) Content-Length pre-check rejects before body via fetchLiveWindowSnapshot
    await assert.rejects(
      () =>
        fetchLiveWindowSnapshot("http://cam.example.test/declared-huge.png", {
          transportOpts: { proxyUrl: `http://127.0.0.1:${proxyPort}` },
        }),
      /exceeded 2097152 bytes/i
    );

    // 3) Chunked unbounded stream without Content-Length via fetchLiveWindowSnapshot
    await assert.rejects(
      () =>
        fetchLiveWindowSnapshot("http://cam.example.test/unbounded.png", {
          transportOpts: { proxyUrl: `http://127.0.0.1:${proxyPort}` },
        }),
      /exceeded 2097152 bytes/i
    );
    assert.ok(proxyStreamBytesSent < 10 * 1024 * 1024, `Proxied stream should abort early, sent=${proxyStreamBytesSent}`);
  } finally {
    await closeServer(directOrigin);
    await closeServer(proxyStreamServer);
  }
});

test("manual redirect handling allows up to 3 hops, blocks >3 hops, and re-validates SSRF on every hop", async () => {
  let internalHits = 0;
  const internalServer = http.createServer((_req, res) => {
    internalHits += 1;
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(TINY_PNG_BYTES);
  });

  let internalPort = 0;
  const proxyServer = http.createServer((req, res) => {
    const parsed = new URL(req.url);
    if (parsed.pathname === "/hop1") {
      res.writeHead(302, { Location: "/hop2" });
      res.end();
      return;
    }
    if (parsed.pathname === "/hop2") {
      res.writeHead(302, { Location: "/hop3" });
      res.end();
      return;
    }
    if (parsed.pathname === "/hop3") {
      res.writeHead(302, { Location: "/final.png" });
      res.end();
      return;
    }
    if (parsed.pathname === "/final.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(TINY_PNG_BYTES);
      return;
    }
    if (parsed.pathname === "/too-many-0") {
      res.writeHead(302, { Location: "/hop1" });
      res.end();
      return;
    }
    if (parsed.pathname === "/to-loopback") {
      res.writeHead(302, { Location: `http://127.0.0.1:${internalPort}/secret.png` });
      res.end();
      return;
    }
    if (parsed.pathname === "/to-metadata") {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    internalPort = await listenServer(internalServer);
    const proxyPort = await listenServer(proxyServer);
    const transportOpts = { proxyUrl: `http://127.0.0.1:${proxyPort}` };

    // Exactly 3 redirects succeeds
    const okData = await fetchLiveWindowSnapshot("http://cam.example.test/hop1", { transportOpts });
    assert.equal(okData, `data:image/png;base64,${TINY_PNG_BYTES.toString("base64")}`);

    // 4 redirects rejected
    await assert.rejects(
      () => fetchLiveWindowSnapshot("http://cam.example.test/too-many-0", { transportOpts }),
      /Too many redirects/i
    );

    // Redirect to loopback rejected before contacting internal server
    await assert.rejects(
      () => fetchLiveWindowSnapshot("http://cam.example.test/to-loopback", { transportOpts }),
      /Blocked snapshot IP/i
    );
    assert.equal(internalHits, 0);

    // Redirect to cloud metadata rejected
    await assert.rejects(
      () => fetchLiveWindowSnapshot("http://cam.example.test/to-metadata", { transportOpts }),
      /Blocked snapshot IP/i
    );
  } finally {
    await closeServer(proxyServer);
    await closeServer(internalServer);
  }
});

test("proxy routing respects NO_PROXY bypass and runs direct DNS SSRF check when bypassed", async () => {
  let proxyHits = 0;
  const proxyServer = http.createServer((_req, res) => {
    proxyHits += 1;
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(TINY_PNG_BYTES);
  });

  try {
    const proxyPort = await listenServer(proxyServer);
    const env = { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "bypass.example.test" };

    // Non-bypassed domain routes through proxy
    const viaProxy = await fetchLiveWindowSnapshot("http://proxied.example.test/live.png", {
      transportOpts: { env, systemProxy: null },
    });
    assert.equal(viaProxy, `data:image/png;base64,${TINY_PNG_BYTES.toString("base64")}`);
    assert.equal(proxyHits, 1);

    // NO_PROXY domain bypasses proxy and hits direct DNS SSRF guard
    let dnsCheckedHost = "";
    await assert.rejects(
      () =>
        fetchLiveWindowSnapshot("http://bypass.example.test/live.png", {
          transportOpts: { env, systemProxy: null },
          dnsLookup: async (host) => {
            dnsCheckedHost = host;
            return [{ address: "127.0.0.1", family: 4 }];
          },
        }),
      /Blocked resolved IP/i
    );
    assert.equal(dnsCheckedHost, "bypass.example.test");
    assert.equal(proxyHits, 1);
  } finally {
    await closeServer(proxyServer);
  }
});

test("createWindowViewController prevents timer leaks on concurrent resetWindowSnapshotTimer & deactivate(), rejects invalid customUrl/SVG without persisting, and clears cache on leave/clearImage", async () => {
  // 构造：内存设置、存储、面板推送和假定时器
  const settings = new Map([
    ["windowCity", "default"],
    ["windowTimeMode", "auto"],
    ["windowCustomUrl", ""],
    ["windowRefreshSeconds", 60],
  ]);
  const storage = new Map();
  const posted = [];
  const activeTimers = new Map();
  let nextTimerId = 1;

  const setIntervalFn = (fn, ms) => {
    const id = nextTimerId++;
    activeTimers.set(id, { fn, ms });
    return id;
  };
  const clearIntervalFn = (id) => {
    activeTimers.delete(id);
  };

  let readDelayQueue = [];
  const readOptions = async () => {
    const deferred = readDelayQueue.shift();
    if (deferred) await deferred;
    return {
      windowCity: settings.get("windowCity"),
      windowTimeMode: settings.get("windowTimeMode"),
      windowCustomUrl: settings.get("windowCustomUrl"),
      windowRefreshSeconds: settings.get("windowRefreshSeconds"),
    };
  };

  let onDidChangeCb = null;
  const orca = {
    settings: {
      set: async (k, v) => {
        settings.set(k, v);
        // Simulate Orca triggering onDidChange re-entrantly on setting write
        onDidChangeCb?.();
      },
    },
    storage: {
      get: async (k) => storage.get(k),
      set: async (k, v) => { storage.set(k, v); },
      delete: async (k) => { storage.delete(k); },
    },
    panels: {
      post: (channel, payload) => { posted.push({ channel, payload }); },
    },
  };

  let fetchCount = 0;
  const validPngDataUrl = `data:image/png;base64,${TINY_PNG_BYTES.toString("base64")}`;
  const ctrl = createWindowViewController({
    orca,
    readOptions,
    scheduleRefresh: () => {},
    fetchSnapshot: async () => {
      fetchCount += 1;
      return validPngDataUrl;
    },
    setIntervalFn,
    clearIntervalFn,
  });
  onDidChangeCb = () => { void ctrl.resetWindowSnapshotTimer(); };

  // 1) Reject illegal SSRF customUrl without persisting into settings
  await assert.rejects(
    () => ctrl.setWindowView({ city: "custom", timeMode: "night", customUrl: "http://127.0.0.1/secret.png" }),
    /Blocked snapshot IP/i
  );
  assert.equal(settings.get("windowCity"), "default");
  assert.equal(settings.get("windowCustomUrl"), "");

  // 2) Reject SVG dataUrl upload without persisting
  const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
  await assert.rejects(
    () => ctrl.setWindowView({ city: "custom", timeMode: "day", dataUrl: svgDataUrl }),
    /SVG|Unsupported image MIME/i
  );
  assert.equal(storage.has("windowCustomDataUrl"), false);
  assert.equal(settings.get("windowCity"), "default");

  // 3) Valid live URL succeeds and leaves at most 1 active timer despite re-entrant onDidChange calls
  const okRes = await ctrl.setWindowView({
    city: "custom",
    timeMode: "night",
    customUrl: "https://cam.example.com/live.png",
    refreshSeconds: 45,
    forceFetch: true,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.dataUrl, validPngDataUrl);
  assert.equal(fetchCount, 1);
  assert.equal(activeTimers.size, 1);

  // 4) Concurrent out-of-order resetWindowSnapshotTimer calls must NOT leak zombie intervals
  let resolveSlow;
  let resolveFast;
  readDelayQueue = [
    new Promise((r) => { resolveSlow = r; }),
    new Promise((r) => { resolveFast = r; }),
  ];
  const pSlow = ctrl.resetWindowSnapshotTimer();
  const pFast = ctrl.resetWindowSnapshotTimer();
  resolveFast();
  await pFast;
  assert.equal(activeTimers.size, 1);
  resolveSlow();
  await pSlow;
  assert.equal(activeTimers.size, 1, "Out-of-order earlier reset must not leak a second interval");

  // 5) Leaving custom city clears cache, stops timer, and pushes empty image state to panel
  posted.length = 0;
  await ctrl.setWindowView({ city: "shanghai", timeMode: "night" });
  assert.equal(activeTimers.size, 0);
  assert.equal(posted.at(-1)?.channel, "office.windowImage");
  assert.equal(posted.at(-1)?.payload?.dataUrl, "");

  // 6) clearImage removes stored upload + URL and pushes empty image state
  await ctrl.setWindowView({ city: "custom", timeMode: "day", dataUrl: validPngDataUrl });
  assert.equal(storage.get("windowCustomDataUrl"), validPngDataUrl);
  posted.length = 0;
  await ctrl.setWindowView({ city: "custom", timeMode: "day", clearImage: true });
  assert.equal(storage.has("windowCustomDataUrl"), false);
  assert.equal(settings.get("windowCustomUrl"), "");
  assert.equal(posted.at(-1)?.payload?.dataUrl, "");

  // 7) deactivate() racing with an in-flight resetWindowSnapshotTimer must leak 0 timers
  await ctrl.setWindowView({
    city: "custom",
    timeMode: "dusk",
    customUrl: "https://cam.example.com/live.png",
  });
  let resolveAfterDeactivate;
  readDelayQueue = [new Promise((r) => { resolveAfterDeactivate = r; })];
  const pendingReset = ctrl.resetWindowSnapshotTimer();
  ctrl.deactivate();
  resolveAfterDeactivate();
  await pendingReset;
  assert.equal(activeTimers.size, 0, "No zombie interval after deactivate()");
});

test("createWindowViewController drops stale slow snapshot responses and ignores late completions after deactivate()", async () => {
  // 构造：模拟慢速快照 URL A 被新上传图片 B 覆盖，以及停用后迟到请求保护
  const settings = new Map([
    ["windowCity", "default"],
    ["windowTimeMode", "auto"],
    ["windowCustomUrl", ""],
    ["windowRefreshSeconds", 60],
  ]);
  const storage = new Map();
  const posted = [];
  let refreshCalls = 0;

  const readOptions = async () => ({
    windowCity: settings.get("windowCity"),
    windowTimeMode: settings.get("windowTimeMode"),
    windowCustomUrl: settings.get("windowCustomUrl"),
    windowRefreshSeconds: settings.get("windowRefreshSeconds"),
  });
  const orca = {
    settings: { set: async (k, v) => { settings.set(k, v); } },
    storage: {
      get: async (k) => storage.get(k),
      set: async (k, v) => { storage.set(k, v); },
      delete: async (k) => { storage.delete(k); },
    },
    panels: { post: (channel, payload) => { posted.push({ channel, payload }); } },
  };

  let resolveSlowA;
  const imgA = `data:image/png;base64,${TINY_PNG_BYTES.toString("base64")}`;
  const imgB = `data:image/jpeg;base64,${Buffer.from("ffd8ffe000104a464946", "hex").toString("base64")}`; // 构造：JPEG 样本
  const ctrl = createWindowViewController({
    orca,
    readOptions,
    scheduleRefresh: () => { refreshCalls += 1; },
    fetchSnapshot: async () => new Promise((r) => { resolveSlowA = () => r(imgA); }),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  // Start slow live URL A fetch
  const slowPromise = ctrl.setWindowView({
    city: "custom",
    timeMode: "night",
    customUrl: "https://slow-a.example.com/a.png",
    forceFetch: true,
  });
  await new Promise((r) => setImmediate(r));

  // While slow URL A is in flight, user uploads local image B
  await ctrl.setWindowView({ city: "custom", timeMode: "night", dataUrl: imgB });
  assert.equal(posted.at(-1)?.payload?.dataUrl, imgB);

  // Now slow URL A finishes late -> must be dropped without overwriting B or posting
  const postedBefore = posted.length;
  const refreshBefore = refreshCalls;
  resolveSlowA();
  await slowPromise;
  assert.equal(posted.length, postedBefore);
  assert.equal(refreshCalls, refreshBefore);
  assert.equal((await ctrl.resolveCurrentWindowImage()).dataUrl, imgB);

  // Deactivate while a new live snapshot is in flight -> no post, no scheduleRefresh, no cache backfill
  let resolveAfterStop;
  const ctrl2 = createWindowViewController({
    orca,
    readOptions,
    scheduleRefresh: () => { refreshCalls += 1; },
    fetchSnapshot: async () => new Promise((r) => { resolveAfterStop = () => r(imgA); }),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  const postedBeforeStop = posted.length;
  const refreshBeforeStop = refreshCalls;
  const inFlight = ctrl2.setWindowView({
    city: "custom",
    timeMode: "dusk",
    customUrl: "https://slow-stop.example.com/live.png",
    forceFetch: true,
  });
  await new Promise((r) => setImmediate(r));
  ctrl2.deactivate();
  resolveAfterStop();
  await inFlight;
  assert.equal(posted.length, postedBeforeStop);
  assert.equal(refreshCalls, refreshBeforeStop);
});

function createMinimalModalDom() {
  // 构造：最小 DOM 仿真环境，用于验证弹窗关闭/切换后的迟到异步回调保护
  const byId = new Map();
  const elements = [];
  const doc = { activeElement: null };
  const makeEl = (tag, attrs = {}) => {
    const el = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      value: attrs.value || "",
      disabled: false,
      listeners: new Map(),
      getAttribute(k) { return this.attrs[k] ?? null; },
      addEventListener(ev, fn) { (this.listeners.get(ev) || this.listeners.set(ev, []).get(ev)).push(fn); },
      dispatch(ev, payload = {}) { for (const fn of this.listeners.get(ev) || []) fn({ target: this, ...payload }); },
      focus() { doc.activeElement = this; },
      classList: { toggle() {} },
    };
    if (attrs.id) byId.set(attrs.id, el);
    elements.push(el);
    return el;
  };
  let rawHtml = "";
  const parseHtml = (html) => {
    byId.clear();
    elements.length = 0;
    const tagRe = /<(div|button|input|select|textarea)\b([^>]*)>/gi;
    for (let m; (m = tagRe.exec(html));) {
      const attrs = {};
      for (let a, attrRe = /([a-z0-9-]+)="([^"]*)"/gi; (a = attrRe.exec(m[2]));) attrs[a[1]] = a[2];
      makeEl(m[1], attrs);
    }
  };
  const modalRoot = {
    get innerHTML() { return rawHtml; },
    set innerHTML(val) { rawHtml = String(val || ""); parseHtml(rawHtml); },
    querySelector(sel) {
      const m = sel.match(/^\[([a-z0-9-]+)="([^"]*)"\]$/i);
      return m ? elements.find((el) => el.getAttribute(m[1]) === m[2]) || null : null;
    },
    querySelectorAll(sel) {
      const m = sel.match(/^\[([a-z0-9-]+)\]$/i);
      return m ? elements.filter((el) => el.getAttribute(m[1]) !== null) : [];
    },
  };
  doc.getElementById = (id) => (id === "modalRoot" ? modalRoot : byId.get(id) || null);
  return { doc, modalRoot };
}

test("late window-view save and Image.onload callbacks never overwrite a subsequently opened hire modal or clear its draft/focus", async () => {
  const { doc, modalRoot } = createMinimalModalDom();
  const createdImages = [];
  class FakeImage {
    constructor() { this.onload = null; this.onerror = null; this._src = ""; createdImages.push(this); }
    set src(v) { this._src = v; }
    get src() { return this._src; }
  }
  const sandbox = {
    document: doc,
    Image: FakeImage,
    window: {
      OfficeWindows: {
        CITY_PRESETS: [{ id: "default", icon: "🌆", zh: "默认都市", en: "Classic City" }, { id: "custom", icon: "📷", zh: "自定义", en: "Custom" }],
        TIME_MODES: [{ id: "auto", icon: "🕒", zh: "跟随时间", en: "Auto" }],
        resolveTimePeriod: () => "night",
        cityMeta: (id) => ({ id, icon: "📷", zh: id, en: id }),
        timeMeta: (id) => ({ id, icon: "🌃", zh: id, en: id }),
        renderPreviewDataUrl: () => "data:image/png;base64,AAAA",
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(path.resolve("panel/i18n.js"), "utf8"), sandbox);
  vm.runInNewContext(fs.readFileSync(path.resolve("panel/office-modals.js"), "utf8"), sandbox);

  const tr = sandbox.window.OFFICE_I18N.zh;
  const snap = { settings: { windowCity: "default", windowTimeMode: "auto" }, bots: [{ id: "b1", name: "HR Bot" }] };
  const validPngDataUrl = `data:image/png;base64,${TINY_PNG_BYTES.toString("base64")}`;
  const closeModal = () => { modalRoot.innerHTML = ""; };

  // Case A: slow saveWindowView resolves AFTER user closed windowView and opened hire modal with draft + focus
  let resolveSaveA;
  sandbox.window.OfficeModals.renderWindowViewModal({
    snapshot: snap, windowImg: null, tr, showToast: () => {}, onClose: closeModal,
    saveWindowView: () => new Promise((r) => { resolveSaveA = () => r({ ok: true, dataUrl: validPngDataUrl }); }),
  });
  doc.getElementById("winUrlInput").value = "https://slow.example.com/live.png";
  doc.getElementById("winApplyUrlBtn").dispatch("click");

  modalRoot.innerHTML = "";
  sandbox.window.OfficeModals.renderHireModal({ snapshot: snap, tr, hireBot: async () => {}, showToast: () => {}, onClose: closeModal });
  const hireNameEl = doc.getElementById("hireNameInput");
  hireNameEl.value = "Release Guard Draft";
  hireNameEl.focus();

  resolveSaveA();
  await new Promise((r) => setImmediate(r));
  assert.ok(modalRoot.querySelector('[data-modal-kind="hire"]'), "Hire modal must remain open");
  assert.equal(modalRoot.querySelector('[data-modal-kind="windowView"]'), null);
  assert.equal(doc.getElementById("hireNameInput").value, "Release Guard Draft");
  assert.equal(doc.activeElement, hireNameEl);

  // Case B: saveWindowView resolved while windowView was open, then user switched to Hire modal BEFORE Image.onload fired
  modalRoot.innerHTML = "";
  createdImages.length = 0;
  sandbox.window.OfficeModals.renderWindowViewModal({
    snapshot: snap, windowImg: null, tr, showToast: () => {}, onClose: closeModal,
    saveWindowView: async () => ({ ok: true, dataUrl: validPngDataUrl }),
  });
  doc.getElementById("winUrlInput").value = "https://slow-decode.example.com/live.png";
  doc.getElementById("winApplyUrlBtn").dispatch("click");
  await new Promise((r) => setImmediate(r));
  assert.equal(createdImages.length, 1);

  doc.getElementById("icCloseBtn").dispatch("click");
  sandbox.window.OfficeModals.renderHireModal({ snapshot: snap, tr, hireBot: async () => {}, showToast: () => {}, onClose: closeModal });
  const hireNameEl2 = doc.getElementById("hireNameInput");
  hireNameEl2.value = "QA Lead Draft";
  hireNameEl2.focus();

  createdImages[0].onload();
  assert.ok(modalRoot.querySelector('[data-modal-kind="hire"]'), "Hire modal must survive late Image.onload");
  assert.equal(modalRoot.querySelector('[data-modal-kind="windowView"]'), null);
  assert.equal(doc.getElementById("hireNameInput").value, "QA Lead Draft");
  assert.equal(doc.activeElement, hireNameEl2);
});

test("Tokyo Mount Fuji renders distinct dusk palette instead of falling into night branch", () => {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.resolve("panel/office-landmarks.js"), "utf8"), sandbox);
  const recordFills = (period) => {
    const fills = [];
    const ctx = {
      _fill: "",
      set fillStyle(v) { this._fill = v; },
      get fillStyle() { return this._fill; },
      fillRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      closePath() {},
      fill() { fills.push(this._fill); },
      stroke() {},
      createRadialGradient() { return { addColorStop() {} }; },
    };
    const pal = { farBldg: "#444", nearBldg: "#222", litChance: 0, winLit: "#fff", winAlt: "#eee" };
    sandbox.window.OfficeWindowLandmarks.drawCitySkyline("tokyo", ctx, { x: 0, y: 0, w: 400, h: 100 }, pal, period);
    return fills;
  };
  const duskFills = recordFills("dusk");
  const nightFills = recordFills("night");
  assert.equal(duskFills[0], "#5d5a82");
  assert.equal(duskFills[1], "#fde2cf");
  assert.equal(nightFills[0], "#24355a");
  assert.equal(nightFills[1], "#cbd5e1");
});
