/**
 * Dynamic Window Scenery & Time-of-Day Compositor for Bot Office
 * - Composites city landmark skylines (via OfficeWindowLandmarks), custom uploaded photos,
 *   or Worker-fetched live snapshots strictly inside each floor's exact glass window panes.
 * - Supports automatic real-time Morning / Day / Dusk / Night transitions synced to local clock.
 * - Baked once into offscreen bgCanvas -> 0% extra runtime CPU/GPU cost on idle floors.
 */
(function () {
  const CITY_PRESETS = [
    { id: "default", icon: "🌆", zh: "默认都市", en: "Classic City" },
    { id: "shanghai", icon: "🗼", zh: "上海 · 陆家嘴", en: "Shanghai · Lujiazui" },
    { id: "beijing", icon: "🏛️", zh: "北京 · 国贸", en: "Beijing · CBD" },
    { id: "shenzhen", icon: "🌴", zh: "深圳 · 深圳湾", en: "Shenzhen · Bay" },
    { id: "tokyo", icon: "🗻", zh: "东京 · 港区", en: "Tokyo · Minato" },
    { id: "newyork", icon: "🗽", zh: "纽约 · 曼哈顿", en: "New York · Midtown" },
    { id: "custom", icon: "📷", zh: "自定义 / 实景", en: "Custom / Live Cam" },
  ];

  const TIME_MODES = [
    { id: "auto", icon: "🕒", zh: "跟随时间", en: "Auto (Clock)" },
    { id: "morning", icon: "🌅", zh: "清晨", en: "Morning" },
    { id: "day", icon: "☀️", zh: "白天", en: "Day" },
    { id: "dusk", icon: "🌇", zh: "黄昏", en: "Dusk" },
    { id: "night", icon: "🌃", zh: "夜晚", en: "Night" },
  ];

  // Exact normalized glass pane bounds measured from bg-queue.jpg / bg-lounge.jpg / bg-studio.jpg
  // x is normalized to [0..W], y is normalized to [0..wallH] (matching drawTwoSliceBackdrop splitRatio).
  const FLOOR_WINDOW_LAYOUTS = {
    queue: {
      world: { x0: 0.125, x1: 0.766, y0: 0.143, y1: 0.986 },
      panes: [
        { x0: 0.125, x1: 0.2143, y0: 0.143, y1: 0.986 },
        { x0: 0.2223, x1: 0.3223, y0: 0.143, y1: 0.986 },
        { x0: 0.3304, x1: 0.4295, y0: 0.148, y1: 0.986 },
        { x0: 0.5696, x1: 0.6634, y0: 0.143, y1: 0.986 },
        { x0: 0.6723, x1: 0.7661, y0: 0.143, y1: 0.986 },
      ],
      hasTrees: false,
      hitBoxes: [
        { x0: 0.125, x1: 0.43, y0: 0.14, y1: 0.96 },
        { x0: 0.57, x1: 0.768, y0: 0.14, y1: 0.96 },
      ],
    },
    lounge: {
      world: { x0: 0.0, x1: 0.317, y0: 0.203, y1: 0.836 },
      panes: [
        { x0: 0.0, x1: 0.0795, y0: 0.203, y1: 0.836 },
        { x0: 0.0973, x1: 0.1973, y0: 0.203, y1: 0.836 },
        { x0: 0.2143, x1: 0.317, y0: 0.203, y1: 0.836 },
      ],
      hasTrees: true,
      hitBoxes: [{ x0: 0.0, x1: 0.317, y0: 0.2, y1: 0.84 }],
    },
    studio: {
      world: { x0: 0.416, x1: 0.655, y0: 0.194, y1: 0.895 },
      panes: [
        { x0: 0.4161, x1: 0.483, y0: 0.194, y1: 0.895 },
        { x0: 0.4893, x1: 0.5705, y0: 0.194, y1: 0.895 },
        { x0: 0.5768, x1: 0.6545, y0: 0.194, y1: 0.895 },
      ],
      hasTrees: false,
      hitBoxes: [{ x0: 0.416, x1: 0.655, y0: 0.19, y1: 0.9 }],
    },
  };

  const PALETTES = {
    morning: {
      sky: ["#5d9bd5", "#9fc4e8", "#f6cfa6", "#fde8c6"],
      cloud: "rgba(255, 245, 232, 0.58)",
      farBldg: "#6b809f",
      midBldg: "#526684",
      nearBldg: "#3d4f6b",
      highlight: "#fde6be",
      winLit: "rgba(255, 236, 179, 0.55)",
      winAlt: "rgba(186, 230, 253, 0.4)",
      litChance: 0.18,
      waterTop: "#79a3c9",
      waterBot: "#53769a",
      glow: "rgba(255, 214, 150, 0.36)",
      sunX: 0.22,
      sunY: 0.36,
      stars: false,
      indoorGlow: 0.03,
    },
    day: {
      sky: ["#3d87d4", "#6eb2eb", "#a9d6f7", "#d9eefc"],
      cloud: "rgba(255, 255, 255, 0.72)",
      farBldg: "#7b98b8",
      midBldg: "#5c7a9c",
      nearBldg: "#425e7d",
      highlight: "#d8eefc",
      winLit: "rgba(224, 242, 254, 0.48)",
      winAlt: "rgba(147, 197, 253, 0.36)",
      litChance: 0.28,
      waterTop: "#5c9ed6",
      waterBot: "#3a75ad",
      glow: "rgba(255, 255, 255, 0.24)",
      sunX: 0.78,
      sunY: 0.2,
      stars: false,
      indoorGlow: 0,
    },
    dusk: {
      sky: ["#2a3c69", "#5c608f", "#c98582", "#f0b484"],
      cloud: "rgba(253, 198, 165, 0.42)",
      farBldg: "#4d5678",
      midBldg: "#37415e",
      nearBldg: "#283148",
      highlight: "#f7b58b",
      winLit: "rgba(253, 217, 138, 0.78)",
      winAlt: "rgba(125, 211, 252, 0.48)",
      litChance: 0.46,
      waterTop: "#5d6282",
      waterBot: "#2a3350",
      glow: "rgba(249, 155, 118, 0.3)",
      sunX: 0.34,
      sunY: 0.62,
      stars: false,
      indoorGlow: 0.05,
    },
    night: {
      sky: ["#091022", "#121f3d", "#1d3158", "#2d436e"],
      cloud: "rgba(96, 128, 178, 0.16)",
      farBldg: "#1d2c4a",
      midBldg: "#15223b",
      nearBldg: "#0e182c",
      highlight: "#7dd3fc",
      winLit: "rgba(253, 224, 130, 0.9)",
      winAlt: "rgba(103, 232, 249, 0.72)",
      litChance: 0.68,
      waterTop: "#15274a",
      waterBot: "#091224",
      glow: "rgba(56, 189, 248, 0.22)",
      sunX: 0.82,
      sunY: 0.22,
      stars: true,
      indoorGlow: 0.12,
    },
  };

  function resolveTimePeriod(mode, date = new Date()) {
    const m = String(mode || "auto").toLowerCase();
    if (m === "morning" || m === "day" || m === "dusk" || m === "night") return m;
    const h = date.getHours() + date.getMinutes() / 60;
    if (h >= 5.5 && h < 8.5) return "morning";
    if (h >= 8.5 && h < 17.0) return "day";
    if (h >= 17.0 && h < 19.5) return "dusk";
    return "night";
  }

  function cityMeta(cityId) {
    return CITY_PRESETS.find((c) => c.id === cityId) || CITY_PRESETS[0];
  }

  function timeMeta(modeId) {
    return TIME_MODES.find((t) => t.id === modeId) || TIME_MODES[0];
  }

  function drawSkyAndAtmosphere(ctx, rect, pal, period) {
    const { x, y, w, h } = rect;
    const lm = window.OfficeWindowLandmarks;
    const g = ctx.createLinearGradient(x, y, x, y + h);
    g.addColorStop(0, pal.sky[0]);
    g.addColorStop(0.42, pal.sky[1]);
    g.addColorStop(0.76, pal.sky[2]);
    g.addColorStop(1, pal.sky[3]);
    ctx.fillStyle = g;
    ctx.fillRect(x, y, w, h);

    if (pal.stars && lm) {
      const rnd = lm.seeded(9173);
      for (let i = 0; i < 34; i++) {
        const sx = x + rnd() * w;
        const sy = y + rnd() * h * 0.52;
        const sr = 0.55 + rnd() * 0.9;
        ctx.fillStyle = `rgba(241, 245, 249, ${(0.35 + rnd() * 0.55).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(sx, sy, sr, 0, Math.PI * 2);
        ctx.fill();
      }
      const mx = x + w * pal.sunX;
      const my = y + h * pal.sunY;
      const mr = Math.max(3.5, Math.min(6.5, h * 0.06));
      ctx.fillStyle = "rgba(254, 249, 195, 0.92)";
      ctx.beginPath();
      ctx.arc(mx, my, mr, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = pal.sky[0];
      ctx.beginPath();
      ctx.arc(mx + mr * 0.45, my - mr * 0.2, mr * 0.86, 0, Math.PI * 2);
      ctx.fill();
    } else if (!pal.stars) {
      const sx = x + w * pal.sunX;
      const sy = y + h * pal.sunY;
      const halo = ctx.createRadialGradient(sx, sy, 2, sx, sy, Math.max(w * 0.22, h * 0.48));
      halo.addColorStop(0, period === "day" ? "rgba(255,253,235,0.68)" : "rgba(255,222,175,0.65)");
      halo.addColorStop(0.35, pal.glow);
      halo.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = halo;
      ctx.fillRect(x, y, w, h);
    }

    const cloudDefs = [
      [0.14, 0.24, 0.13, 0.055],
      [0.44, 0.18, 0.16, 0.05],
      [0.74, 0.28, 0.14, 0.05],
      [0.88, 0.19, 0.1, 0.04],
    ];
    ctx.fillStyle = pal.cloud;
    for (const [cx, cy, cw, ch] of cloudDefs) {
      const px = x + w * cx;
      const py = y + h * cy;
      const rw = w * cw;
      const rh = h * ch;
      ctx.beginPath();
      ctx.ellipse(px, py, rw * 0.5, rh * 0.5, 0, 0, Math.PI * 2);
      ctx.ellipse(px - rw * 0.24, py + rh * 0.14, rw * 0.34, rh * 0.42, 0, 0, Math.PI * 2);
      ctx.ellipse(px + rw * 0.26, py + rh * 0.12, rw * 0.36, rh * 0.4, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function drawStreetTreesOverlay(ctx, rect, period) {
    const { x, y, w, h } = rect;
    const base = y + h;
    const dark = period === "night";
    ctx.fillStyle = dark ? "#142621" : (period === "dusk" ? "#223b34" : "#2f5943");
    const blobs = [
      [0.05, 0.94, 0.14], [0.18, 0.98, 0.13], [0.35, 0.96, 0.12],
      [0.52, 0.99, 0.11], [0.75, 0.95, 0.13], [0.92, 0.92, 0.15],
    ];
    for (const [u, v, r] of blobs) {
      ctx.beginPath();
      ctx.arc(x + w * u, y + h * v, Math.max(6, h * r), 0, Math.PI * 2);
      ctx.fill();
    }
    if (dark || period === "dusk") {
      ctx.fillStyle = "rgba(253, 224, 130, 0.85)";
      for (const u of [0.14, 0.46, 0.82]) {
        ctx.beginPath();
        ctx.arc(x + w * u, base - h * 0.09, 1.7, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  function drawGlassReflectionSheen(ctx, paneRects, period) {
    const sheenAlpha = period === "day" ? 0.14 : (period === "morning" ? 0.11 : 0.07);
    for (const r of paneRects) {
      const g = ctx.createLinearGradient(r.x, r.y, r.x + r.w, r.y + r.h);
      g.addColorStop(0, `rgba(224, 242, 254, ${sheenAlpha})`);
      g.addColorStop(0.28, "rgba(255, 255, 255, 0)");
      g.addColorStop(0.56, `rgba(255, 255, 255, ${(sheenAlpha * 0.55).toFixed(3)})`);
      g.addColorStop(0.74, "rgba(255, 255, 255, 0)");
      g.addColorStop(1, "rgba(15, 23, 42, 0.14)");
      ctx.fillStyle = g;
      ctx.fillRect(r.x, r.y, r.w, r.h);

      ctx.strokeStyle = "rgba(10, 14, 24, 0.32)";
      ctx.lineWidth = 1.2;
      ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
    }
  }

  function drawCustomCoverImage(ctx, rect, img, period) {
    if (!img || !img.complete || img.naturalWidth <= 0) {
      drawSkyAndAtmosphere(ctx, rect, PALETTES[period] || PALETTES.dusk, period);
      return;
    }
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    const scale = Math.max(rect.w / iw, rect.h / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    const dx = rect.x + (rect.w - dw) / 2;
    const dy = rect.y + (rect.h - dh) / 2;
    ctx.drawImage(img, dx, dy, dw, dh);
    if (period === "night") {
      ctx.fillStyle = "rgba(10, 18, 40, 0.24)";
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    } else if (period === "dusk") {
      ctx.fillStyle = "rgba(120, 62, 74, 0.1)";
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }
  }

  function drawCityIntoRect(ctx, rect, city, period, customImg, hasTrees = false) {
    const pal = PALETTES[period] || PALETTES.dusk;
    if (city === "custom") {
      drawCustomCoverImage(ctx, rect, customImg, period);
    } else {
      drawSkyAndAtmosphere(ctx, rect, pal, period);
      window.OfficeWindowLandmarks?.drawCitySkyline(city, ctx, rect, pal, period);
    }
    if (hasTrees) drawStreetTreesOverlay(ctx, rect, period);
  }

  function drawFloorWindowScenery(ctx, { floorKind, W, wallH, city = "default", timeMode = "auto", customImg = null, now = new Date() }) {
    const layout = FLOOR_WINDOW_LAYOUTS[floorKind];
    if (!layout) return;
    const period = resolveTimePeriod(timeMode, now);
    const paneRects = layout.panes.map((p) => ({
      x: Math.round(W * p.x0),
      y: Math.round(wallH * p.y0),
      w: Math.max(1, Math.round(W * (p.x1 - p.x0))),
      h: Math.max(1, Math.round(wallH * (p.y1 - p.y0))),
    }));
    const worldRect = {
      x: Math.round(W * layout.world.x0),
      y: Math.round(wallH * layout.world.y0),
      w: Math.max(1, Math.round(W * (layout.world.x1 - layout.world.x0))),
      h: Math.max(1, Math.round(wallH * (layout.world.y1 - layout.world.y0))),
    };

    ctx.save();
    ctx.beginPath();
    for (const r of paneRects) ctx.rect(r.x, r.y, r.w, r.h);
    ctx.clip();

    if (city === "default") {
      if (period === "morning") {
        const g = ctx.createLinearGradient(0, worldRect.y, 0, worldRect.y + worldRect.h);
        g.addColorStop(0, "rgba(186, 230, 253, 0.24)");
        g.addColorStop(0.65, "rgba(253, 215, 160, 0.28)");
        g.addColorStop(1, "rgba(254, 243, 199, 0.16)");
        ctx.fillStyle = g;
        ctx.fillRect(worldRect.x, worldRect.y, worldRect.w, worldRect.h);
      } else if (period === "day") {
        const g = ctx.createLinearGradient(0, worldRect.y, 0, worldRect.y + worldRect.h);
        g.addColorStop(0, "rgba(125, 211, 252, 0.36)");
        g.addColorStop(0.6, "rgba(224, 242, 254, 0.26)");
        g.addColorStop(1, "rgba(255, 255, 255, 0.1)");
        ctx.fillStyle = g;
        ctx.fillRect(worldRect.x, worldRect.y, worldRect.w, worldRect.h);
      } else if (period === "night") {
        const g = ctx.createLinearGradient(0, worldRect.y, 0, worldRect.y + worldRect.h);
        g.addColorStop(0, "rgba(8, 15, 36, 0.56)");
        g.addColorStop(0.7, "rgba(15, 23, 48, 0.36)");
        g.addColorStop(1, "rgba(15, 23, 42, 0.22)");
        ctx.fillStyle = g;
        ctx.fillRect(worldRect.x, worldRect.y, worldRect.w, worldRect.h);
      }
    } else {
      drawCityIntoRect(ctx, worldRect, city, period, customImg, layout.hasTrees);
      drawGlassReflectionSheen(ctx, paneRects, period);
    }

    ctx.restore();
  }

  function getWindowHitBoxes(floorKind, W, wallH) {
    const layout = FLOOR_WINDOW_LAYOUTS[floorKind];
    if (!layout?.hitBoxes) return [];
    return layout.hitBoxes.map((b) => ({
      x: Math.round(W * b.x0),
      y: Math.round(wallH * b.y0),
      w: Math.round(W * (b.x1 - b.x0)),
      h: Math.round(wallH * (b.y1 - b.y0)),
    }));
  }

  function drawWindowHoverPill(ctx, floorKind, W, wallH, city, timeMode, lang) {
    const boxes = getWindowHitBoxes(floorKind, W, wallH);
    if (!boxes.length) return;
    const b = boxes[0];
    const cm = cityMeta(city);
    const period = resolveTimePeriod(timeMode);
    const tm = timeMeta(period);
    const label = `${cm.icon} ${lang === "zh" ? cm.zh : cm.en} · ${tm.icon} ${lang === "zh" ? "点击换窗景" : "Click to change view"}`;
    ctx.save();
    ctx.font = "700 9.5px -apple-system, 'PingFang SC', sans-serif";
    const tw = ctx.measureText(label).width + 16;
    const px = Math.max(8, Math.min(W - tw - 8, b.x + (b.w - tw) / 2));
    const py = b.y + 8;
    const rad = Math.min(999, tw / 2, 10);
    ctx.beginPath();
    ctx.moveTo(px + rad, py);
    ctx.arcTo(px + tw, py, px + tw, py + 20, rad);
    ctx.arcTo(px + tw, py + 20, px, py + 20, rad);
    ctx.arcTo(px, py + 20, px, py, rad);
    ctx.arcTo(px, py, px + tw, py, rad);
    ctx.closePath();
    ctx.fillStyle = "rgba(12, 18, 32, 0.86)";
    ctx.fill();
    ctx.strokeStyle = "rgba(125, 211, 252, 0.72)";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = "#e0f2fe";
    ctx.textAlign = "center";
    ctx.fillText(label, px + tw / 2, py + 13.5);
    ctx.restore();
  }

  function renderPreviewDataUrl(city, timeMode, customImg = null, width = 320, height = 104) {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    const ctx = c.getContext("2d");
    const period = resolveTimePeriod(timeMode);
    const rect = { x: 0, y: 0, w: width, h: height };
    if (city === "default") {
      const pal = PALETTES[period] || PALETTES.dusk;
      drawSkyAndAtmosphere(ctx, rect, pal, period);
      window.OfficeWindowLandmarks?.drawBackdropSkyline(
        ctx, rect, pal, height * 0.92, 202600,
        [0.34, 0.48, 0.28, 0.56, 0.42, 0.3, 0.5, 0.62, 0.38, 0.44, 0.52, 0.32]
      );
    } else {
      drawCityIntoRect(ctx, rect, city, period, customImg, false);
    }
    ctx.fillStyle = "rgba(20, 24, 34, 0.72)";
    ctx.fillRect(Math.round(width * 0.33), 0, 3, height);
    ctx.fillRect(Math.round(width * 0.66), 0, 3, height);
    ctx.strokeStyle = "rgba(20, 24, 34, 0.8)";
    ctx.lineWidth = 4;
    ctx.strokeRect(0, 0, width, height);
    return c.toDataURL("image/png");
  }

  function applyWindowSettingsToSnapshot(snap, payload) {
    if (!snap.settings) snap.settings = {};
    if (payload.city) snap.settings.windowCity = payload.city;
    if (payload.timeMode) snap.settings.windowTimeMode = payload.timeMode;
    if (typeof payload.customUrl === "string") snap.settings.windowCustomUrl = payload.customUrl.trim();
    if (payload.refreshSeconds !== undefined) snap.settings.windowRefreshSeconds = payload.refreshSeconds;
    if (payload.clearImage || payload.dataUrl) snap.settings.windowCustomUrl = "";
  }

  async function saveWindowViewRequest({ orcaApi, getSnapshot, setSnapshot, towerMgr, render }, payload) {
    if (orcaApi?.plugin?.request) {
      const res = await orcaApi.plugin.request("office.setWindowView", payload);
      let snap = getSnapshot();
      if (!snap) { snap = { settings: {} }; setSnapshot(snap); }
      applyWindowSettingsToSnapshot(snap, payload);
      if (typeof res?.dataUrl === "string") towerMgr.setWindowImage(res.dataUrl);
      else if (payload.clearImage || (payload.city && payload.city !== "custom")) towerMgr.setWindowImage("");
      else if (payload.dataUrl) towerMgr.setWindowImage(payload.dataUrl);
      render();
      return res;
    }
    let snap = getSnapshot();
    if (!snap) { snap = { settings: {} }; setSnapshot(snap); }
    applyWindowSettingsToSnapshot(snap, payload);
    if (payload.clearImage || (payload.city && payload.city !== "custom")) towerMgr.setWindowImage("");
    else if (payload.dataUrl) towerMgr.setWindowImage(payload.dataUrl);
    render();
    return { ok: true, dataUrl: payload.dataUrl || "" };
  }

  function syncSnapshotWindowImage(orcaApi, snap, towerMgr, force = false) {
    if (snap?.settings?.windowCity === "custom") {
      orcaApi?.plugin?.request?.("office.getWindowImage", { force })
        .then((res) => {
          if (res && typeof res.dataUrl === "string") towerMgr.setWindowImage(res.dataUrl);
        })
        .catch(() => {});
    } else {
      towerMgr.setWindowImage("");
    }
  }

  window.OfficeWindows = {
    CITY_PRESETS,
    TIME_MODES,
    resolveTimePeriod,
    cityMeta,
    timeMeta,
    drawFloorWindowScenery,
    getWindowHitBoxes,
    drawWindowHoverPill,
    renderPreviewDataUrl,
    saveWindowViewRequest,
    syncSnapshotWindowImage,
  };
})();
