/**
 * City Landmark Skyline Drawers for Bot Office Dynamic Windows
 * - Shanghai (Lujiazui), Beijing (CBD), Shenzhen (Bay), Tokyo (Minato), New York (Midtown)
 * - Loaded before panel/office-windows.js and exposed on window.OfficeWindowLandmarks.
 */
(function () {
  function seeded(seed) {
    let s = seed | 0;
    return () => {
      s = (s * 1664525 + 1013904223) | 0;
      return ((s >>> 0) % 10000) / 10000;
    };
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

  function drawShanghaiSkyline(ctx, rect, pal, period) {
    const { x, y, w, h } = rect;
    const horizonY = y + h * 0.83;
    const isNight = period === "night" || period === "dusk";

    drawBackdropSkyline(
      ctx, rect, pal, horizonY, 202601,
      [0.24, 0.34, 0.2, 0.28, 0.36, 0.22, 0.31, 0.26, 0.35, 0.24, 0.3, 0.38, 0.25, 0.32, 0.22]
    );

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

    // 1) Oriental Pearl Tower
    const opX = x + w * 0.24;
    const opBaseY = horizonY;
    const opH = h * 0.72;
    const opTopY = opBaseY - opH;
    const rBig = Math.max(4.6, Math.min(9.5, h * 0.082));
    const rMid = rBig * 0.74;
    const rTop = rBig * 0.36;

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

    ctx.fillStyle = isNight ? "#fb7185" : "#e11d48";
    ctx.beginPath();
    ctx.arc(opX, opTopY, 1.8, 0, Math.PI * 2);
    ctx.fill();

    // 2) Jin Mao Tower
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

    // 3) Shanghai World Financial Center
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

    // 4) Shanghai Tower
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

    // 1) CCTV Headquarters
    const ccX = x + w * 0.27;
    const ccW = Math.max(20, w * 0.11);
    const ccH = h * 0.52;
    const ccTop = horizonY - ccH;
    ctx.fillStyle = pal.nearBldg;
    ctx.beginPath();
    ctx.moveTo(ccX - ccW * 0.48, horizonY);
    ctx.lineTo(ccX - ccW * 0.3, ccTop);
    ctx.lineTo(ccX - ccW * 0.08, ccTop);
    ctx.lineTo(ccX - ccW * 0.22, horizonY);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(ccX + ccW * 0.18, horizonY);
    ctx.lineTo(ccX + ccW * 0.08, ccTop + ccH * 0.12);
    ctx.lineTo(ccX + ccW * 0.32, ccTop + ccH * 0.12);
    ctx.lineTo(ccX + ccW * 0.44, horizonY);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(ccX - ccW * 0.3, ccTop);
    ctx.lineTo(ccX + ccW * 0.42, ccTop + ccH * 0.08);
    ctx.lineTo(ccX + ccW * 0.34, ccTop + ccH * 0.27);
    ctx.lineTo(ccX - ccW * 0.22, ccTop + ccH * 0.2);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = isNight ? "rgba(251, 191, 36, 0.45)" : "rgba(226, 232, 240, 0.35)";
    ctx.lineWidth = 0.8;
    ctx.strokeRect(ccX - ccW * 0.24, ccTop + ccH * 0.05, ccW * 0.54, ccH * 0.14);

    // 2) China World Trade Center III
    const cwX = x + w * 0.765;
    const cwW = Math.max(10, w * 0.046);
    const cwH = h * 0.58;
    ctx.fillStyle = pal.midBldg;
    ctx.fillRect(cwX - cwW / 2, horizonY - cwH, cwW, cwH);
    drawBuildingWindows(ctx, cwX - cwW * 0.42, horizonY - cwH + 4, cwW * 0.84, cwH - 6, pal, 601);

    // 3) CITIC Tower (China Zun)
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

    // 1) China Resources Tower (Spring Bamboo)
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

    // 2) Ping An Finance Centre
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
    const isNight = period === "night";
    const isDark = isNight || period === "dusk";

    // 1) Mount Fuji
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

    // 2) Tokyo Tower
    const ttX = x + w * 0.82;
    const ttW = Math.max(14, w * 0.062);
    const ttH = h * 0.72;
    const ttTop = horizonY - ttH;
    const towerCol = isDark ? "#fb923c" : "#ef4444";
    if (isDark) {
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
    ctx.fillStyle = isDark ? "#fef3c7" : "#f8fafc";
    ctx.fillRect(ttX - ttW * 0.24, horizonY - ttH * 0.42, ttW * 0.48, 3);
    ctx.fillRect(ttX - ttW * 0.12, horizonY - ttH * 0.68, ttW * 0.24, 2.5);
    ctx.fillStyle = isDark ? "#0b1224" : pal.nearBldg;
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

    // 1) Empire State Building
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

    // 2) One World Trade Center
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

  function drawCitySkyline(city, ctx, rect, pal, period) {
    if (city === "shanghai") drawShanghaiSkyline(ctx, rect, pal, period);
    else if (city === "beijing") drawBeijingSkyline(ctx, rect, pal, period);
    else if (city === "shenzhen") drawShenzhenSkyline(ctx, rect, pal, period);
    else if (city === "tokyo") drawTokyoSkyline(ctx, rect, pal, period);
    else if (city === "newyork") drawNewYorkSkyline(ctx, rect, pal, period);
    else drawShanghaiSkyline(ctx, rect, pal, period);
  }

  window.OfficeWindowLandmarks = {
    seeded,
    drawBuildingWindows,
    drawBackdropSkyline,
    drawWaterStrip,
    drawCitySkyline,
  };
})();
