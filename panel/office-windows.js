/**
 * Dynamic Window Scenery & Time-of-Day Compositor for Bot Office
 * - Renders city landmark skylines (Shanghai, Beijing, Shenzhen, Tokyo, New York),
 *   custom uploaded photos, or Worker-fetched live webcam snapshots strictly inside
 *   each floor's exact glass window panes (preserving painted wood mullions & interior).
 * - Supports automatic real-time Morning / Day / Dusk / Night transitions synced to local clock.
 * - Baked once into offscreen bgCanvas -> 0% extra runtime CPU/GPU cost on idle floors!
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

  function seeded(seed) {
    let s = seed | 0;
    return () => {
      s = (s * 1664525 + 1013904223) | 0;
      return ((s >>> 0) % 10000) / 10000;
    };
  }

  function drawSkyAndAtmosphere(ctx, rect, pal, period) {
    const { x, y, w, h } = rect;
    const g = ctx.createLinearGradient(x, y, x, y + h);
    g.addColorStop(0, pal.sky[0]);
    g.addColorStop(0.42, pal.sky[1]);
    g.addColorStop(0.76, pal.sky[2]);
    g.addColorStop(1, pal.sky[3]);
    ctx.fillStyle = g;
    ctx.fillRect(x, y, w, h);

    if (pal.stars) {
      const rnd = seeded(9173);
      for (let i = 0; i < 34; i++) {
        const sx = x + rnd() * w;
        const sy = y + rnd() * h * 0.52;
        const sr = 0.55 + rnd() * 0.9;
        ctx.fillStyle = `rgba(241, 245, 249, ${(0.35 + rnd() * 0.55).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(sx, sy, sr, 0, Math.PI * 2);
        ctx.fill();
      }
      // Crescent moon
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
    } else {
      // Soft sun / sunset halo
      const sx = x + w * pal.sunX;
      const sy = y + h * pal.sunY;
      const halo = ctx.createRadialGradient(sx, sy, 2, sx, sy, Math.max(w * 0.22, h * 0.48));
      halo.addColorStop(0, period === "day" ? "rgba(255,253,235,0.68)" : "rgba(255,222,175,0.65)");
      halo.addColorStop(0.35, pal.glow);
      halo.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = halo;
      ctx.fillRect(x, y, w, h);
    }

    // Soft layered clouds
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

  function drawBuildingWindows(ctx, bx, by, bw, bh, pal, seed) {
    if (bw < 6 || bh < 10) return;
    const rnd = seeded(seed);
    const cols = Math.max(1, Math.floor((bw - 3) / 4.2));
    const rows = Math.max(2, Math.floor((bh - 4) / 4.8));
    const cw = Math.max(1.5, Math.min(2.4, (bw - 3) / cols - 1.5));
    const ch = 2.0;
    const xStep = (bw - 3) / cols;
    const yStep = (bh - 4) / rows;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (rnd() > pal.litChance) continue;
        ctx.fillStyle = rnd() > 0.25 ? pal.winLit : pal.winAlt;
        ctx.fillRect(bx + 2 + c * xStep, by + 2.5 + r * yStep, cw, ch);
      }
    }
  }

  function drawBackdropSkyline(ctx, rect, pal, horizonY, seed, heights) {
    const { x, w } = rect;
    const rnd = seeded(seed);
    // Distant layer
    ctx.fillStyle = pal.farBldg;
    const count = heights.length;
    const slotW = w / count;
    for (let i = 0; i < count; i++) {
      const bh = rect.h * heights[i];
      const bw = slotW * (0.72 + rnd() * 0.45);
      const bx = x + i * slotW - bw * 0.08;
      const by = horizonY - bh;
      ctx.fillRect(bx, by, bw, bh);
      if (pal.litChance > 0.35 && rnd() > 0.3) {
        drawBuildingWindows(ctx, bx, by, bw, bh * 0.85, pal, seed + i * 31);
      }
    }
  }

  function drawWaterStrip(ctx, rect, horizonY, pal, reflections) {
    const { x, y, w, h } = rect;
    const waterH = Math.max(0, y + h - horizonY);
    if (waterH <= 1) return;
    const wg = ctx.createLinearGradient(x, horizonY, x, y + h);
    wg.addColorStop(0, pal.waterTop);
    wg.addColorStop(1, pal.waterBot);
    ctx.fillStyle = wg;
    ctx.fillRect(x, horizonY, w, waterH);

    // Subtle glowing reflections on water surface
    for (const ref of reflections || []) {
      const rx = x + w * ref.u;
      ctx.fillStyle = ref.color;
      for (let i = 0; i < 6; i++) {
        const ry = horizonY + 2 + i * (waterH / 6.5);
        const rw = Math.max(4, w * (ref.w || 0.04) * (1 - i * 0.08));
        ctx.fillRect(rx - rw / 2, ry, rw, 1.4);
      }
    }
  }

  /* ── City Landmark Renderers ── */

  function drawShanghaiSkyline(ctx, rect, pal, period) {
    const { x, y, w, h } = rect;
    const horizonY = y + h * 0.83;
    const isNight = period === "night" || period === "dusk";

    drawBackdropSkyline(
      ctx, rect, pal, horizonY, 202601,
      [0.24, 0.34, 0.2, 0.28, 0.36, 0.22, 0.31, 0.26, 0.35, 0.24, 0.3, 0.38, 0.25, 0.32, 0.22]
    );

    // Mid-layer Bund / Pudong silhouette buildings
    const midSpecs = [
      [0.03, 0.06, 0.34], [0.11, 0.055, 0.42], [0.32, 0.065, 0.38],
      [0.41, 0.05, 0.3], [0.5, 0.055, 0.35], [0.85, 0.065, 0.4], [0.93, 0.06, 0.32],
    ];
    midSpecs.forEach(([u, bwR, bhR], idx) => {
      const bx = x + w * u;
      const bw = w * bwR;
      const bh = h * bhR;
      ctx.fillStyle = pal.midBldg;
      ctx.fillRect(bx, horizonY - bh, bw, bh);
      drawBuildingWindows(ctx, bx, horizonY - bh, bw, bh, pal, 410 + idx * 17);
    });

    // 1) Oriental Pearl Tower (东方明珠塔) on left panoramic pane
    const opX = x + w * 0.24;
    const opBaseY = horizonY;
    const opH = h * 0.72;
    const opTopY = opBaseY - opH;
    const rBig = Math.max(4.6, Math.min(9.5, h * 0.082));
    const rMid = rBig * 0.74;
    const rTop = rBig * 0.36;

    // Tripod angled legs & central columns
    ctx.strokeStyle = isNight ? "#94a3b8" : pal.nearBldg;
    ctx.lineWidth = Math.max(1.4, w * 0.0038);
    ctx.beginPath();
    ctx.moveTo(opX - rBig * 1.45, opBaseY);
    ctx.lineTo(opX - rBig * 0.35, opBaseY - opH * 0.28);
    ctx.moveTo(opX + rBig * 1.45, opBaseY);
    ctx.lineTo(opX + rBig * 0.35, opBaseY - opH * 0.28);
    ctx.moveTo(opX - rBig * 0.38, opBaseY);
    ctx.lineTo(opX - rBig * 0.26, opTopY + opH * 0.24);
    ctx.moveTo(opX + rBig * 0.38, opBaseY);
    ctx.lineTo(opX + rBig * 0.26, opTopY + opH * 0.24);
    ctx.stroke();

    // Central core shaft & spire antenna
    ctx.strokeStyle = isNight ? "#cbd5e1" : "#64748b";
    ctx.lineWidth = Math.max(1.2, w * 0.003);
    ctx.beginPath();
    ctx.moveTo(opX, opBaseY);
    ctx.lineTo(opX, opTopY);
    ctx.stroke();

    const pearlPink = isNight ? "#f472b6" : (period === "morning" ? "#f9a8d4" : "#db7093");
    const pearlGlow = isNight ? "#fbcfe8" : "#fce7f3";
    const drawSphere = (cy, rad) => {
      if (isNight) {
        const sg = ctx.createRadialGradient(opX, cy, rad * 0.2, opX, cy, rad * 2.1);
        sg.addColorStop(0, "rgba(244, 114, 182, 0.55)");
        sg.addColorStop(1, "rgba(244, 114, 182, 0)");
        ctx.fillStyle = sg;
        ctx.beginPath();
        ctx.arc(opX, cy, rad * 2.1, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = pearlPink;
      ctx.beginPath();
      ctx.arc(opX, cy, rad, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = pearlGlow;
      ctx.beginPath();
      ctx.arc(opX - rad * 0.28, cy - rad * 0.28, rad * 0.35, 0, Math.PI * 2);
      ctx.fill();
    };
    drawSphere(opBaseY - opH * 0.29, rBig);
    drawSphere(opBaseY - opH * 0.62, rMid);
    drawSphere(opBaseY - opH * 0.8, rTop);

    // Spire beacon
    ctx.fillStyle = isNight ? "#fb7185" : "#e11d48";
    ctx.beginPath();
    ctx.arc(opX, opTopY, 1.8, 0, Math.PI * 2);
    ctx.fill();

    // 2) Jin Mao Tower (金茂大厦) - stepped Art-Deco pagoda
    const jmX = x + w * 0.745;
    const jmW = Math.max(10, w * 0.044);
    const jmH = h * 0.56;
    ctx.fillStyle = pal.nearBldg;
    const tiers = 6;
    for (let t = 0; t < tiers; t++) {
      const ratio = 1 - t * 0.12;
      const tw = jmW * ratio;
      const th = (jmH * 0.86) / tiers;
      const ty = horizonY - (t + 1) * th;
      ctx.fillRect(jmX - tw / 2, ty, tw, th + 0.6);
      if (isNight) {
        ctx.fillStyle = "rgba(253, 224, 130, 0.55)";
        ctx.fillRect(jmX - tw / 2, ty, tw, 1);
        ctx.fillStyle = pal.nearBldg;
      }
    }
    ctx.strokeStyle = isNight ? "#fde68a" : pal.highlight;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(jmX, horizonY - jmH * 0.86);
    ctx.lineTo(jmX, horizonY - jmH);
    ctx.stroke();
    drawBuildingWindows(ctx, jmX - jmW * 0.35, horizonY - jmH * 0.78, jmW * 0.7, jmH * 0.74, pal, 501);

    // 3) SWFC (环球金融中心 / 开瓶器)
    const swX = x + w * 0.825;
    const swW = Math.max(11, w * 0.048);
    const swH = h * 0.65;
    const swTopY = horizonY - swH;
    ctx.fillStyle = pal.nearBldg;
    ctx.beginPath();
    ctx.moveTo(swX - swW / 2, horizonY);
    ctx.lineTo(swX - swW * 0.42, swTopY);
    ctx.lineTo(swX + swW * 0.42, swTopY);
    ctx.lineTo(swX + swW / 2, horizonY);
    ctx.closePath();
    ctx.fill();
    // Iconic bottle-opener trapezoidal hole cut out with sky tone
    ctx.fillStyle = pal.sky[1];
    ctx.beginPath();
    ctx.moveTo(swX - swW * 0.24, swTopY + swH * 0.07);
    ctx.lineTo(swX + swW * 0.24, swTopY + swH * 0.07);
    ctx.lineTo(swX + swW * 0.18, swTopY + swH * 0.19);
    ctx.lineTo(swX - swW * 0.18, swTopY + swH * 0.19);
    ctx.closePath();
    ctx.fill();
    if (isNight) {
      ctx.strokeStyle = "rgba(125, 211, 252, 0.75)";
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    drawBuildingWindows(ctx, swX - swW * 0.36, swTopY + swH * 0.22, swW * 0.72, swH * 0.74, pal, 502);

    // 4) Shanghai Tower (上海中心大厦) - tallest twisted tapering crown
    const stX = x + w * 0.91;
    const stW = Math.max(13, w * 0.054);
    const stH = h * 0.77;
    const stTopY = horizonY - stH;
    ctx.fillStyle = isNight ? "#12213d" : pal.nearBldg;
    ctx.beginPath();
    ctx.moveTo(stX - stW / 2, horizonY);
    ctx.quadraticCurveTo(stX - stW * 0.46, horizonY - stH * 0.55, stX - stW * 0.22, stTopY + stH * 0.06);
    ctx.lineTo(stX + stW * 0.2, stTopY);
    ctx.quadraticCurveTo(stX + stW * 0.44, horizonY - stH * 0.48, stX + stW / 2, horizonY);
    ctx.closePath();
    ctx.fill();
    // Signature spiral glass ribbon lines
    ctx.strokeStyle = isNight ? "rgba(56, 189, 248, 0.58)" : "rgba(224, 242, 254, 0.42)";
    ctx.lineWidth = 1;
    for (let k = 0; k < 4; k++) {
      const sy = horizonY - stH * (0.18 + k * 0.2);
      ctx.beginPath();
      ctx.moveTo(stX - stW * (0.42 - k * 0.05), sy);
      ctx.lineTo(stX + stW * (0.38 - k * 0.05), sy - stH * 0.07);
      ctx.stroke();
    }
    drawBuildingWindows(ctx, stX - stW * 0.3, stTopY + stH * 0.14, stW * 0.6, stH * 0.82, pal, 503);

    // Huangpu River reflections
    drawWaterStrip(ctx, rect, horizonY, pal, [
      { u: 0.24, w: 0.055, color: isNight ? "rgba(244, 114, 182, 0.42)" : "rgba(255, 255, 255, 0.22)" },
      { u: 0.745, w: 0.04, color: isNight ? "rgba(253, 224, 130, 0.36)" : "rgba(255, 255, 255, 0.18)" },
      { u: 0.825, w: 0.05, color: isNight ? "rgba(125, 211, 252, 0.35)" : "rgba(255, 255, 255, 0.18)" },
      { u: 0.91, w: 0.06, color: isNight ? "rgba(56, 189, 248, 0.42)" : "rgba(255, 255, 255, 0.2)" },
    ]);
  }

  function drawBeijingSkyline(ctx, rect, pal, period) {
    const { x, y, w, h } = rect;
    const horizonY = y + h * 0.9;
    const isNight = period === "night" || period === "dusk";

    // Distant Western Hills silhouette
    ctx.fillStyle = isNight ? "rgba(30, 44, 74, 0.65)" : "rgba(110, 132, 165, 0.42)";
    ctx.beginPath();
    ctx.moveTo(x, horizonY);
    ctx.quadraticCurveTo(x + w * 0.2, horizonY - h * 0.26, x + w * 0.42, horizonY - h * 0.12);
    ctx.quadraticCurveTo(x + w * 0.68, horizonY - h * 0.28, x + w, horizonY - h * 0.1);
    ctx.lineTo(x + w, horizonY);
    ctx.closePath();
    ctx.fill();

    drawBackdropSkyline(
      ctx, rect, pal, horizonY, 202602,
      [0.24, 0.32, 0.28, 0.22, 0.35, 0.26, 0.3, 0.34, 0.22, 0.28, 0.36, 0.24, 0.32, 0.26]
    );

    // 1) CCTV Headquarters (央视总部大楼 / 大裤衩) on left pane
    const ccX = x + w * 0.27;
    const ccW = Math.max(20, w * 0.11);
    const ccH = h * 0.52;
    const ccTop = horizonY - ccH;
    ctx.fillStyle = pal.nearBldg;
    // Left tilted leg
    ctx.beginPath();
    ctx.moveTo(ccX - ccW * 0.48, horizonY);
    ctx.lineTo(ccX - ccW * 0.3, ccTop);
    ctx.lineTo(ccX - ccW * 0.08, ccTop);
    ctx.lineTo(ccX - ccW * 0.22, horizonY);
    ctx.closePath();
    ctx.fill();
    // Right tilted leg
    ctx.beginPath();
    ctx.moveTo(ccX + ccW * 0.18, horizonY);
    ctx.lineTo(ccX + ccW * 0.08, ccTop + ccH * 0.12);
    ctx.lineTo(ccX + ccW * 0.32, ccTop + ccH * 0.12);
    ctx.lineTo(ccX + ccW * 0.44, horizonY);
    ctx.closePath();
    ctx.fill();
    // Top cantilevered bridge
    ctx.beginPath();
    ctx.moveTo(ccX - ccW * 0.3, ccTop);
    ctx.lineTo(ccX + ccW * 0.42, ccTop + ccH * 0.08);
    ctx.lineTo(ccX + ccW * 0.34, ccTop + ccH * 0.27);
    ctx.lineTo(ccX - ccW * 0.22, ccTop + ccH * 0.2);
    ctx.closePath();
    ctx.fill();
    // Diagrid sheen lines
    ctx.strokeStyle = isNight ? "rgba(251, 191, 36, 0.45)" : "rgba(226, 232, 240, 0.35)";
    ctx.lineWidth = 0.8;
    ctx.strokeRect(ccX - ccW * 0.24, ccTop + ccH * 0.05, ccW * 0.54, ccH * 0.14);

    // 2) China World Trade Center III (国贸三期)
    const cwX = x + w * 0.765;
    const cwW = Math.max(10, w * 0.046);
    const cwH = h * 0.58;
    ctx.fillStyle = pal.midBldg;
    ctx.fillRect(cwX - cwW / 2, horizonY - cwH, cwW, cwH);
    drawBuildingWindows(ctx, cwX - cwW * 0.42, horizonY - cwH + 4, cwW * 0.84, cwH - 6, pal, 601);

    // 3) CITIC Tower / China Zun (中国尊) - curved hourglass silhouette
    const czX = x + w * 0.865;
    const czW = Math.max(14, w * 0.062);
    const czH = h * 0.74;
    const czTop = horizonY - czH;
    ctx.fillStyle = pal.nearBldg;
    ctx.beginPath();
    ctx.moveTo(czX - czW * 0.5, horizonY);
    ctx.bezierCurveTo(
      czX - czW * 0.32, horizonY - czH * 0.35,
      czX - czW * 0.28, horizonY - czH * 0.72,
      czX - czW * 0.4, czTop
    );
    ctx.lineTo(czX + czW * 0.4, czTop);
    ctx.bezierCurveTo(
      czX + czW * 0.28, horizonY - czH * 0.72,
      czX + czW * 0.32, horizonY - czH * 0.35,
      czX + czW * 0.5, horizonY
    );
    ctx.closePath();
    ctx.fill();
    if (isNight) {
      ctx.fillStyle = "rgba(253, 224, 130, 0.85)";
      ctx.fillRect(czX - czW * 0.36, czTop + 1, czW * 0.72, 2.5);
    }
    drawBuildingWindows(ctx, czX - czW * 0.26, czTop + 8, czW * 0.52, czH - 12, pal, 602);

    // Ground avenue lights band
    ctx.fillStyle = isNight ? "#0b1224" : pal.nearBldg;
    ctx.fillRect(x, horizonY, w, Math.max(0, y + h - horizonY));
    if (isNight) {
      ctx.fillStyle = "rgba(251, 191, 36, 0.65)";
      for (let i = 0; i < 16; i++) {
        ctx.fillRect(x + (i + 0.3) * (w / 16), horizonY + 3, 4, 1.3);
      }
    }
  }

  function drawShenzhenSkyline(ctx, rect, pal, period) {
    const { x, y, w, h } = rect;
    const horizonY = y + h * 0.83;
    const isNight = period === "night" || period === "dusk";

    drawBackdropSkyline(
      ctx, rect, pal, horizonY, 202603,
      [0.2, 0.28, 0.35, 0.24, 0.3, 0.26, 0.34, 0.22, 0.31, 0.38, 0.25, 0.29, 0.33]
    );

    // 1) China Resources Tower (华润春笋) - curved bullet silhouette
    const csX = x + w * 0.27;
    const csW = Math.max(13, w * 0.056);
    const csH = h * 0.64;
    const csTop = horizonY - csH;
    ctx.fillStyle = pal.nearBldg;
    ctx.beginPath();
    ctx.moveTo(csX - csW * 0.48, horizonY);
    ctx.quadraticCurveTo(csX - csW * 0.52, horizonY - csH * 0.62, csX, csTop);
    ctx.quadraticCurveTo(csX + csW * 0.52, horizonY - csH * 0.62, csX + csW * 0.48, horizonY);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = isNight ? "rgba(56, 189, 248, 0.55)" : "rgba(224, 242, 254, 0.4)";
    ctx.lineWidth = 0.9;
    for (let r = 1; r <= 5; r++) {
      const ry = horizonY - csH * (r * 0.15);
      const rw = csW * (0.48 - r * 0.055);
      ctx.beginPath();
      ctx.moveTo(csX - rw, ry);
      ctx.lineTo(csX + rw, ry);
      ctx.stroke();
    }

    // 2) Ping An Finance Centre (平安金融中心) - slender stepped supertall + needle
    const paX = x + w * 0.82;
    const paW = Math.max(12, w * 0.054);
    const paH = h * 0.77;
    const paTop = horizonY - paH;
    ctx.fillStyle = pal.nearBldg;
    ctx.beginPath();
    ctx.moveTo(paX - paW * 0.5, horizonY);
    ctx.lineTo(paX - paW * 0.34, paTop + paH * 0.16);
    ctx.lineTo(paX, paTop);
    ctx.lineTo(paX + paW * 0.34, paTop + paH * 0.16);
    ctx.lineTo(paX + paW * 0.5, horizonY);
    ctx.closePath();
    ctx.fill();
    if (isNight) {
      ctx.strokeStyle = "rgba(125, 211, 252, 0.72)";
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(paX, paTop);
      ctx.lineTo(paX, horizonY);
      ctx.stroke();
    }
    drawBuildingWindows(ctx, paX - paW * 0.3, paTop + paH * 0.2, paW * 0.6, paH * 0.75, pal, 702);

    drawWaterStrip(ctx, rect, horizonY, pal, [
      { u: 0.27, w: 0.055, color: isNight ? "rgba(56, 189, 248, 0.45)" : "rgba(255, 255, 255, 0.2)" },
      { u: 0.82, w: 0.06, color: isNight ? "rgba(167, 139, 250, 0.4)" : "rgba(255, 255, 255, 0.22)" },
    ]);
  }

  function drawTokyoSkyline(ctx, rect, pal, period) {
    const { x, y, w, h } = rect;
    const horizonY = y + h * 0.88;
    const isNight = period === "night" || period === "dusk";

    // 1) Mount Fuji (富士山) in left panoramic distance
    const fjX = x + w * 0.27;
    const fjW = w * 0.34;
    const fjH = h * 0.46;
    const fjTop = horizonY - fjH;
    ctx.fillStyle = isNight ? "#24355a" : (period === "dusk" ? "#5d5a82" : "#5d7ea6");
    ctx.beginPath();
    ctx.moveTo(fjX - fjW * 0.52, horizonY);
    ctx.quadraticCurveTo(fjX - fjW * 0.18, horizonY - fjH * 0.55, fjX - fjW * 0.07, fjTop);
    ctx.lineTo(fjX + fjW * 0.07, fjTop);
    ctx.quadraticCurveTo(fjX + fjW * 0.18, horizonY - fjH * 0.55, fjX + fjW * 0.52, horizonY);
    ctx.closePath();
    ctx.fill();
    // Snow cap
    ctx.fillStyle = period === "dusk" ? "#fde2cf" : (isNight ? "#cbd5e1" : "#f8fafc");
    ctx.beginPath();
    ctx.moveTo(fjX - fjW * 0.07, fjTop);
    ctx.lineTo(fjX + fjW * 0.07, fjTop);
    ctx.lineTo(fjX + fjW * 0.17, fjTop + fjH * 0.32);
    ctx.lineTo(fjX + fjW * 0.05, fjTop + fjH * 0.24);
    ctx.lineTo(fjX, fjTop + fjH * 0.33);
    ctx.lineTo(fjX - fjW * 0.06, fjTop + fjH * 0.23);
    ctx.lineTo(fjX - fjW * 0.17, fjTop + fjH * 0.31);
    ctx.closePath();
    ctx.fill();

    drawBackdropSkyline(
      ctx, rect, pal, horizonY, 202604,
      [0.2, 0.26, 0.18, 0.14, 0.16, 0.22, 0.32, 0.28, 0.36, 0.25, 0.33, 0.28, 0.24]
    );

    // 2) Tokyo Tower (东京塔) on right pane
    const ttX = x + w * 0.82;
    const ttW = Math.max(14, w * 0.062);
    const ttH = h * 0.72;
    const ttTop = horizonY - ttH;
    const towerCol = isNight ? "#fb923c" : "#ef4444";
    if (isNight) {
      const tg = ctx.createRadialGradient(ttX, ttTop + ttH * 0.42, 2, ttX, ttTop + ttH * 0.42, ttW * 1.9);
      tg.addColorStop(0, "rgba(251, 146, 60, 0.45)");
      tg.addColorStop(1, "rgba(251, 146, 60, 0)");
      ctx.fillStyle = tg;
      ctx.fillRect(ttX - ttW * 2, ttTop, ttW * 4, ttH);
    }
    ctx.strokeStyle = towerCol;
    ctx.lineWidth = Math.max(1.4, w * 0.0036);
    ctx.beginPath();
    ctx.moveTo(ttX - ttW * 0.5, horizonY);
    ctx.quadraticCurveTo(ttX - ttW * 0.16, horizonY - ttH * 0.48, ttX, ttTop);
    ctx.moveTo(ttX + ttW * 0.5, horizonY);
    ctx.quadraticCurveTo(ttX + ttW * 0.16, horizonY - ttH * 0.48, ttX, ttTop);
    ctx.stroke();
    // Observation decks + white stripes
    ctx.fillStyle = isNight ? "#fef3c7" : "#f8fafc";
    ctx.fillRect(ttX - ttW * 0.24, horizonY - ttH * 0.42, ttW * 0.48, 3);
    ctx.fillRect(ttX - ttW * 0.12, horizonY - ttH * 0.68, ttW * 0.24, 2.5);
    ctx.fillStyle = isNight ? "#0b1224" : pal.nearBldg;
    ctx.fillRect(x, horizonY, w, Math.max(0, y + h - horizonY));
  }

  function drawNewYorkSkyline(ctx, rect, pal, period) {
    const { x, y, w, h } = rect;
    const horizonY = y + h * 0.84;
    const isNight = period === "night" || period === "dusk";

    drawBackdropSkyline(
      ctx, rect, pal, horizonY, 202605,
      [0.28, 0.38, 0.3, 0.42, 0.26, 0.34, 0.24, 0.32, 0.4, 0.3, 0.36, 0.28, 0.34]
    );

    // 1) Empire State Building on left pane
    const esX = x + w * 0.26;
    const esW = Math.max(12, w * 0.056);
    const esH = h * 0.72;
    ctx.fillStyle = pal.nearBldg;
    ctx.fillRect(esX - esW * 0.5, horizonY - esH * 0.45, esW, esH * 0.45);
    ctx.fillRect(esX - esW * 0.34, horizonY - esH * 0.72, esW * 0.68, esH * 0.27);
    ctx.fillRect(esX - esW * 0.18, horizonY - esH * 0.84, esW * 0.36, esH * 0.12);
    ctx.strokeStyle = isNight ? "#fde68a" : "#cbd5e1";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(esX, horizonY - esH * 0.84);
    ctx.lineTo(esX, horizonY - esH);
    ctx.stroke();
    drawBuildingWindows(ctx, esX - esW * 0.38, horizonY - esH * 0.68, esW * 0.76, esH * 0.64, pal, 801);

    // 2) One World Trade Center on right pane
    const owX = x + w * 0.83;
    const owW = Math.max(12, w * 0.054);
    const owH = h * 0.76;
    ctx.fillStyle = isNight ? "#152a4a" : pal.nearBldg;
    ctx.beginPath();
    ctx.moveTo(owX - owW * 0.46, horizonY);
    ctx.lineTo(owX - owW * 0.3, horizonY - owH * 0.82);
    ctx.lineTo(owX + owW * 0.3, horizonY - owH * 0.82);
    ctx.lineTo(owX + owW * 0.46, horizonY);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = isNight ? "#7dd3fc" : "#e0f2fe";
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(owX, horizonY - owH * 0.82);
    ctx.lineTo(owX, horizonY - owH);
    ctx.stroke();
    drawBuildingWindows(ctx, owX - owW * 0.28, horizonY - owH * 0.78, owW * 0.56, owH * 0.74, pal, 802);

    drawWaterStrip(ctx, rect, horizonY, pal, [
      { u: 0.26, w: 0.05, color: isNight ? "rgba(253, 224, 130, 0.36)" : "rgba(255, 255, 255, 0.2)" },
      { u: 0.83, w: 0.055, color: isNight ? "rgba(125, 211, 252, 0.4)" : "rgba(255, 255, 255, 0.2)" },
    ]);
  }

  function drawStreetTreesOverlay(ctx, rect, period) {
    // Cozy low-floor treetops peeking into the bottom of 1F lounge windows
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
      // Warm streetlamp dots peeking through foliage
      ctx.fillStyle = "rgba(253, 224, 130, 0.85)";
      for (const u of [0.14, 0.46, 0.82]) {
        ctx.beginPath();
        ctx.arc(x + w * u, base - h * 0.09, 1.7, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  function drawGlassReflectionSheen(ctx, paneRects, period) {
    // Subtle diagonal glass reflections so painted scenery blends naturally behind office panes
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

      // Thin inner window frame shadow for realistic depth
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
    // Gentle atmospheric grade when user selects explicit morning/dusk/night tint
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
      if (city === "shanghai") drawShanghaiSkyline(ctx, rect, pal, period);
      else if (city === "beijing") drawBeijingSkyline(ctx, rect, pal, period);
      else if (city === "shenzhen") drawShenzhenSkyline(ctx, rect, pal, period);
      else if (city === "tokyo") drawTokyoSkyline(ctx, rect, pal, period);
      else if (city === "newyork") drawNewYorkSkyline(ctx, rect, pal, period);
      else drawShanghaiSkyline(ctx, rect, pal, period);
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
      // Preserve the original painted dusk plate when period is dusk; tint smoothly for other times of day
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
    const r = 999;
    ctx.beginPath();
    const rad = Math.min(r, tw / 2, 10);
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
      // Render stylized classic skyline preview for modal card
      const pal = PALETTES[period] || PALETTES.dusk;
      drawSkyAndAtmosphere(ctx, rect, pal, period);
      drawBackdropSkyline(
        ctx, rect, pal, height * 0.92, 202600,
        [0.34, 0.48, 0.28, 0.56, 0.42, 0.3, 0.5, 0.62, 0.38, 0.44, 0.52, 0.32]
      );
    } else {
      drawCityIntoRect(ctx, rect, city, period, customImg, false);
    }
    // Subtle window mullions overlay for authentic office window preview
    ctx.fillStyle = "rgba(20, 24, 34, 0.72)";
    ctx.fillRect(Math.round(width * 0.33), 0, 3, height);
    ctx.fillRect(Math.round(width * 0.66), 0, 3, height);
    ctx.strokeStyle = "rgba(20, 24, 34, 0.8)";
    ctx.lineWidth = 4;
    ctx.strokeRect(0, 0, width, height);
    return c.toDataURL("image/png");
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
  };
})();
