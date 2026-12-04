import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

function loadMarketScripts() {
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    document: {
      getElementById: () => null,
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    console,
    setTimeout,
    clearTimeout,
    URL,
  };
  const marketCode = fs.readFileSync(path.resolve("panel/market.js"), "utf8");
  vm.runInNewContext(marketCode, sandbox, { filename: "panel/market.js" });
  return windowObj.OfficeMarket;
}

test("read-only mirror mode blocks office.marketLike and displays clear zh/en guidance", async () => {
  const OfficeMarket = loadMarketScripts();
  const requests = [];
  const toasts = [];
  let currentLang = "zh";

  const ctrl = OfficeMarket.createController({
    orcaApi: {
      plugin: {
        request: async (method, params) => {
          requests.push({ method, params });
          return { ok: true, liked: true, likesCount: 10 };
        },
      },
    },
    getLang: () => currentLang,
    getSnapshot: () => ({ bots: [] }),
    hireBot: async () => {},
    engPillHtml: (x) => x,
    showToast: (msg, isErr) => toasts.push({ msg, isErr }),
    setViewMode: () => {},
    openLocalHire: () => {},
    setOpenCard: () => {},
    renderApp: () => {},
  });

  // Inject mirror (read-only) market data and capture onLike callback via renderModalIfMatch
  const bot = { id: "bot-1", name: "Demo Bot", likesCount: 3, liked: false };
  ctrl.injectMock({
    sourceMode: "mirror",
    liveWritable: false,
    apiConfigured: true,
    apiError: "Network error (ETIMEDOUT)",
    stats: { totalBots: 1 },
    bots: [bot],
  });

  // Capture onLike by intercepting OfficeMarketModals.renderMarketDetailModal
  let capturedCtx = null;
  const marketCodeModals = {
    renderMarketDetailModal: (ctx) => { capturedCtx = ctx; },
    renderMarketPublishModal: () => {},
  };
  // Attach mock modals to the same global window used by panel/market.js
  const sandboxWindow = {};
  const sandbox = {
    window: sandboxWindow,
    document: { getElementById: () => null },
    localStorage: { getItem: () => null, setItem: () => {} },
    console,
    setTimeout,
    clearTimeout,
    URL,
  };
  sandboxWindow.OfficeMarketModals = marketCodeModals;
  vm.runInNewContext(fs.readFileSync(path.resolve("panel/market.js"), "utf8"), sandbox);

  const ctrl2 = sandboxWindow.OfficeMarket.createController({
    orcaApi: {
      plugin: {
        request: async (method, params) => {
          requests.push({ method, params });
          return { ok: true, liked: true, likesCount: 4 };
        },
      },
    },
    getLang: () => currentLang,
    getSnapshot: () => ({ bots: [] }),
    hireBot: async () => {},
    engPillHtml: (x) => x,
    showToast: (msg, isErr) => toasts.push({ msg, isErr }),
    setViewMode: () => {},
    openLocalHire: () => {},
    setOpenCard: () => {},
    renderApp: () => {},
  });

  ctrl2.injectMock({
    sourceMode: "mirror",
    liveWritable: false,
    apiConfigured: true,
    apiError: "Request timed out after 5500ms",
    stats: { totalBots: 1 },
    bots: [bot],
  });
  ctrl2.renderModalIfMatch({ kind: "marketDetail", bot }, () => {});
  assert.ok(capturedCtx, "detail modal context should be passed");
  assert.equal(capturedCtx.liveWritable, false);
  assert.equal(capturedCtx.sourceMode, "mirror");

  // Click like in Chinese mirror mode -> should NOT call office.marketLike
  await capturedCtx.onLike(bot);
  assert.equal(requests.length, 0);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].msg, /只读镜像模式/);
  assert.match(toasts[0].msg, /代理/);
  assert.equal(toasts[0].isErr, true);

  // Switch to English mirror mode
  currentLang = "en";
  await capturedCtx.onLike(bot);
  assert.equal(requests.length, 0);
  assert.equal(toasts.length, 2);
  assert.match(toasts[1].msg, /Read-only mirror mode/i);
  assert.match(toasts[1].msg, /proxy/i);

  // Switch to live mode -> should call office.marketLike
  ctrl2.injectMock({
    sourceMode: "live",
    liveWritable: true,
    apiConfigured: true,
    stats: { totalBots: 1 },
    bots: [bot],
  });
  await capturedCtx.onLike(bot);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "office.marketLike");
  assert.equal(bot.liked, true);
  assert.equal(bot.likesCount, 4);
});
