/**
 * Pure-SVG Chart Builders for Subscription Quota History & Token Usage Analytics
 * - 7d Cycle Quota Trend SVG (with cycle reset dashed verticals & sharp drop dashed-red alerts)
 * - 5h Short-Window Segmented Pulse SVG (split by reset cycle, zero sawtooth distortion)
 * - 7d/14d Daily Stacked Token Bar Chart SVG
 * - 28-Day Activity Heatmap & 24-Hour Peak Usage SVG
 */
(function () {
  const SERIES_PALETTE = ["#38bdf8", "#a78bfa", "#f59e0b", "#10b981", "#fb7185", "#2dd4bf"];

  function esc(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function fmtPct(v) {
    const n = Number(v || 0);
    return Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`;
  }

  function fmtTsShort(tsSec) {
    const d = new Date(tsSec * 1000);
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function fmtDateTick(tsSec) {
    const d = new Date(tsSec * 1000);
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function fmtAxisTick(tsSec, spanSec) {
    return spanSec <= 3 * 86400 ? fmtTsShort(tsSec) : fmtDateTick(tsSec);
  }

  function filterPointsByRange(points, range, customRange = null) {
    if (!Array.isArray(points) || !points.length) return [];
    if (range === "all") return points;
    if (range === "custom" && customRange?.startDay && customRange?.endDay) {
      let s = customRange.startDay, e = customRange.endDay;
      if (s > e) [s, e] = [e, s];
      const startMs = Date.parse(`${s}T00:00:00`);
      const endMs = Date.parse(`${e}T23:59:59.999`);
      if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
        const startSec = Math.floor(startMs / 1000);
        const endSec = Math.floor(endMs / 1000);
        return points.filter((pt) => pt[0] >= startSec && pt[0] <= endSec);
      }
    }
    const days = range === "3d" ? 3 : 7;
    const lastTs = points[points.length - 1][0];
    const cutoff = Math.max(Math.floor(Date.now() / 1000), lastTs) - days * 86400;
    const filtered = points.filter((pt) => pt[0] >= cutoff);
    return filtered.length ? filtered : points.slice(-1);
  }

  function sampleHoverIndices(len, maxCount, mustInclude) {
    if (len <= maxCount) return Array.from({ length: len }, (_, i) => i);
    const out = new Set([0, len - 1, ...(mustInclude || [])]);
    const step = (len - 1) / (maxCount - 1);
    for (let i = 0; i < maxCount; i++) out.add(Math.round(i * step));
    return [...out].filter((i) => i >= 0 && i < len).sort((a, b) => a - b);
  }

  function renderLongHistorySvg(seriesList, mode, range, fmtWindowLabel, tr, customRange = null) {
    const prepared = seriesList
      .map((s, idx) => ({ ...s, color: SERIES_PALETTE[idx % SERIES_PALETTE.length], pts: filterPointsByRange(s.points, range, customRange) }))
      .filter((s) => s.pts.length > 0);
    if (!prepared.length) return "";

    const allTs = prepared.flatMap((s) => s.pts.map((p) => p[0]));
    const minTs = Math.min(...allTs);
    const maxTs = Math.max(minTs + 3600, ...allTs);
    const spanSec = maxTs - minTs;
    const W = 760, H = 166, padL = 38, padR = 16, padT = 18, padB = 24;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const xOf = (ts) => padL + ((ts - minTs) / spanSec) * plotW;
    const valOf = (used) => (mode === "left" ? 100 - used : used);
    const yOf = (used) => padT + plotH * (1 - valOf(used) / 100);

    const grid = [0, 50, 100].map((v) => {
      const y = padT + plotH * (1 - v / 100);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--svg-grid)" stroke-dasharray="2 3"/>
        <text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="9.5" font-family="ui-monospace,monospace">${v}%</text>`;
    });

    const tickN = spanSec <= 3 * 86400 ? 4 : 5;
    const xTicks = Array.from({ length: tickN }, (_, i) => {
      const ts = minTs + (spanSec * i) / (tickN - 1);
      const anchor = i === 0 ? "start" : i === tickN - 1 ? "end" : "middle";
      return `<text x="${xOf(ts).toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" fill="var(--muted)" font-size="9.5" font-family="ui-monospace,monospace">${esc(fmtAxisTick(ts, spanSec))}</text>`;
    });

    const resetMarkers = [], seenResetX = [], paths = [], anomalies = [], dots = [];

    for (const s of prepared) {
      const label = fmtWindowLabel({ id: s.bucketId, label: s.bucketId }, tr);
      // Pre-classify each step i-1 -> i as reset, in-cycle jump, sharp-drop, or normal
      const stepKind = new Array(s.pts.length).fill("normal");
      let cycleStartIdx = 0;
      for (let i = 1; i < s.pts.length; i++) {
        const prev = s.pts[i - 1], cur = s.pts[i];
        const hasBothResets = Boolean(prev[2] && cur[2]);
        const resetChanged = hasBothResets && cur[2] > prev[2] + 60;
        const sameCycle = hasBothResets && Math.abs(cur[2] - prev[2]) <= 60;
        const fallbackReset = !hasBothResets && prev[1] - cur[1] >= 15 && cur[1] <= 12;
        if (resetChanged || fallbackReset) {
          stepKind[i] = "reset";
          cycleStartIdx = i;
        } else if (sameCycle && prev[1] - cur[1] >= 35) {
          stepKind[i] = "jump";
        } else if (cur[1] - prev[1] >= 25) {
          stepKind[i] = "drop";
        } else if (cur[1] > prev[1]) {
          // Rolling 6h rapid plunge within same cycle (>= 40% burned in <= 6h)
          let j = i - 1;
          while (j > cycleStartIdx && stepKind[j] !== "jump" && cur[0] - s.pts[j - 1][0] <= 6 * 3600) j--;
          if (cur[1] - s.pts[j][1] >= 40) {
            for (let k = j + 1; k <= i; k++) {
              if (stepKind[k] === "normal" && s.pts[k][1] > s.pts[k - 1][1]) stepKind[k] = "drop";
            }
          }
        }
      }

      let seg = [];
      const mustKeep = [];

      const flushSeg = () => {
        if (seg.length >= 2) {
          const ptsStr = seg.map((p) => `${xOf(p[0]).toFixed(1)},${yOf(p[1]).toFixed(1)}`).join(" ");
          const x0 = xOf(seg[0][0]).toFixed(1), x1 = xOf(seg[seg.length - 1][0]).toFixed(1), baseY = (padT + plotH).toFixed(1);
          paths.push(`<polygon points="${x0},${baseY} ${ptsStr} ${x1},${baseY}" fill="${s.color}" opacity="0.09"/>`);
          paths.push(`<polyline points="${ptsStr}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`);
        } else if (seg.length === 1) {
          paths.push(`<circle cx="${xOf(seg[0][0]).toFixed(1)}" cy="${yOf(seg[0][1]).toFixed(1)}" r="3" fill="${s.color}"/>`);
        }
        seg = [];
      };

      for (let i = 0; i < s.pts.length; i++) {
        const cur = s.pts[i];
        if (i > 0) {
          const prev = s.pts[i - 1];
          if (stepKind[i] === "reset") {
            flushSeg();
            mustKeep.push(i - 1, i);
            const rx = xOf(cur[0]);
            if (!seenResetX.some((ox) => Math.abs(ox - rx) < 16)) {
              seenResetX.push(rx);
              resetMarkers.push(
                `<line x1="${rx.toFixed(1)}" y1="${padT}" x2="${rx.toFixed(1)}" y2="${(padT + plotH).toFixed(1)}" stroke="var(--muted)" stroke-width="1" stroke-dasharray="3 3" opacity="0.6"/>
                 <text x="${rx.toFixed(1)}" y="${padT - 4}" text-anchor="middle" fill="var(--muted)" font-size="9">↻</text>`
              );
            }
          } else if (stepKind[i] === "drop" || stepKind[i] === "jump") {
            flushSeg();
            mustKeep.push(i - 1, i);
            anomalies.push(
              `<line x1="${xOf(prev[0]).toFixed(1)}" y1="${yOf(prev[1]).toFixed(1)}" x2="${xOf(cur[0]).toFixed(1)}" y2="${yOf(cur[1]).toFixed(1)}" stroke="#f43f5e" stroke-width="2.4" stroke-dasharray="5 3" stroke-linecap="round"/>`
            );
            if (i === s.pts.length - 1 || stepKind[i + 1] !== stepKind[i]) {
              anomalies.push(
                `<circle cx="${xOf(cur[0]).toFixed(1)}" cy="${yOf(cur[1]).toFixed(1)}" r="3.6" fill="var(--card)" stroke="#f43f5e" stroke-width="2"/>`
              );
            }
          }
        }
        seg.push(cur);
      }
      flushSeg();

      for (const idx of sampleHoverIndices(s.pts.length, 42, mustKeep)) {
        const pt = s.pts[idx];
        const left = Math.round((100 - pt[1]) * 10) / 10;
        const resetStr = pt[2] ? ` · ${tr.uqTipReset} ${fmtTsShort(pt[2])}` : "";
        const tip = `${label} · ${fmtTsShort(pt[0])} · ${tr.uqModeLeft} ${fmtPct(left)} / ${tr.uqModeUsed} ${fmtPct(pt[1])}${resetStr}`;
        const cx = xOf(pt[0]).toFixed(1), cy = yOf(pt[1]).toFixed(1);
        dots.push(
          `<circle class="uq-pt-hit" cx="${cx}" cy="${cy}" r="6" fill="transparent" data-uq-tip="${esc(tip)}"/>
           <circle class="uq-pt-vis" cx="${cx}" cy="${cy}" r="${idx === s.pts.length - 1 ? 3 : 1.7}" fill="${s.color}" opacity="${idx === s.pts.length - 1 ? 1 : 0.75}" pointer-events="none"/>`
        );
      }
    }

    const legendItems = prepared.map((s) => {
      const last = s.pts[s.pts.length - 1];
      return `<span><i style="background:${s.color}"></i>${esc(fmtWindowLabel({ id: s.bucketId, label: s.bucketId }, tr))} <b>${esc(fmtPct(valOf(last[1])))}</b> <em class="db-muted">(${s.pts.length})</em></span>`;
    });
    if (resetMarkers.length) legendItems.push(`<span><i class="uq-lg-dash"></i>${esc(tr.uqCycleReset)}</span>`);
    if (anomalies.length) legendItems.push(`<span><i class="uq-lg-drop"></i>${esc(tr.uqSharpDrop)}</span>`);

    return `
      <div class="uq-chart-block">
        <div class="uq-chart-head">
          <span class="uq-chart-title">${esc(tr.uqLongChartTitle)}</span>
          <span class="uq-chart-sub">${esc(mode === "left" ? tr.uqYAxisLeft : tr.uqYAxisUsed)}</span>
        </div>
        <svg class="uq-hist-svg" viewBox="0 0 ${W} ${H}">${grid.join("")}${resetMarkers.join("")}${paths.join("")}${anomalies.join("")}${dots.join("")}${xTicks.join("")}</svg>
        <div class="db-mini-legend">${legendItems.join("")}</div>
      </div>`;
  }

  function renderShortPulseSvg(seriesList, mode, range, fmtWindowLabel, tr, customRange = null) {
    const prepared = seriesList
      .map((s, idx) => ({ ...s, color: SERIES_PALETTE[(idx + 2) % SERIES_PALETTE.length], pts: filterPointsByRange(s.points, range, customRange) }))
      .filter((s) => s.pts.length > 0);
    if (!prepared.length) return "";

    const allTs = prepared.flatMap((s) => s.pts.map((p) => p[0]));
    const minTs = Math.min(...allTs);
    const maxTs = Math.max(minTs + 3600, ...allTs);
    const spanSec = maxTs - minTs;
    const W = 760, H = 122, padL = 38, padR = 16, padT = 12, padB = 22;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const xOf = (ts) => padL + ((ts - minTs) / spanSec) * plotW;
    const valOf = (used) => (mode === "left" ? 100 - used : used);
    const yOf = (used) => padT + plotH * (1 - valOf(used) / 100);
    const baseY = mode === "left" ? padT : padT + plotH;

    const grid = [0, 50, 100].map((v) => {
      const y = padT + plotH * (1 - v / 100);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--svg-grid)" stroke-dasharray="2 3"/>
        <text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="9.5" font-family="ui-monospace,monospace">${v}%</text>`;
    });

    const tickN = spanSec <= 3 * 86400 ? 4 : 5;
    const xTicks = Array.from({ length: tickN }, (_, i) => {
      const ts = minTs + (spanSec * i) / (tickN - 1);
      const anchor = i === 0 ? "start" : i === tickN - 1 ? "end" : "middle";
      return `<text x="${xOf(ts).toFixed(1)}" y="${H - 5}" text-anchor="${anchor}" fill="var(--muted)" font-size="9.5" font-family="ui-monospace,monospace">${esc(fmtAxisTick(ts, spanSec))}</text>`;
    });

    const shapes = [], hits = [];
    for (const s of prepared) {
      const label = fmtWindowLabel({ id: s.bucketId, label: s.bucketId }, tr);
      const segments = [];
      let curSeg = [];
      for (const pt of s.pts) {
        if (curSeg.length > 0) {
          const prev = curSeg[curSeg.length - 1];
          const newReset = prev[2] && pt[2] && Math.abs(pt[2] - prev[2]) > 60;
          if (newReset || pt[0] - prev[0] > 6 * 3600 || prev[1] - pt[1] >= 20) {
            segments.push(curSeg);
            curSeg = [];
          }
        }
        curSeg.push(pt);
      }
      if (curSeg.length) segments.push(curSeg);

      for (const seg of segments) {
        if (seg.length >= 2) {
          const ptsStr = seg.map((p) => `${xOf(p[0]).toFixed(1)},${yOf(p[1]).toFixed(1)}`).join(" ");
          const x0 = xOf(seg[0][0]).toFixed(1), x1 = xOf(seg[seg.length - 1][0]).toFixed(1);
          shapes.push(`<polygon points="${x0},${baseY.toFixed(1)} ${ptsStr} ${x1},${baseY.toFixed(1)}" fill="${s.color}" opacity="0.16"/>`);
          shapes.push(`<polyline points="${ptsStr}" fill="none" stroke="${s.color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`);
        } else {
          const p = seg[0], x = xOf(p[0]).toFixed(1), y = yOf(p[1]).toFixed(1);
          shapes.push(`<line x1="${x}" y1="${baseY.toFixed(1)}" x2="${x}" y2="${y}" stroke="${s.color}" stroke-width="2.5" stroke-linecap="round" opacity="0.7"/>`);
          shapes.push(`<circle cx="${x}" cy="${y}" r="2.4" fill="${s.color}"/>`);
        }
        const peak = seg.reduce((best, p) => (p[1] > best[1] ? p : best), seg[0]);
        const left = Math.round((100 - peak[1]) * 10) / 10;
        const resetStr = peak[2] ? ` · ${tr.uqTipReset} ${fmtTsShort(peak[2])}` : "";
        const tip = `${label} · ${fmtTsShort(peak[0])} · ${tr.uqModeLeft} ${fmtPct(left)} / ${tr.uqModeUsed} ${fmtPct(peak[1])}${resetStr}`;
        hits.push(`<circle class="uq-pt-hit" cx="${xOf(peak[0]).toFixed(1)}" cy="${yOf(peak[1]).toFixed(1)}" r="6" fill="transparent" data-uq-tip="${esc(tip)}"/>`);
      }
    }

    const legendItems = prepared.map((s) => {
      const last = s.pts[s.pts.length - 1];
      return `<span><i style="background:${s.color}"></i>${esc(fmtWindowLabel({ id: s.bucketId, label: s.bucketId }, tr))} <b>${esc(fmtPct(valOf(last[1])))}</b> <em class="db-muted">(${s.pts.length})</em></span>`;
    });

    return `
      <div class="uq-chart-block uq-chart-sep">
        <div class="uq-chart-head">
          <span class="uq-chart-title">${esc(tr.uqShortChartTitle)}</span>
          <span class="uq-chart-sub">${esc(tr.uqShortChartSub)}</span>
        </div>
        <svg class="uq-hist-svg short" viewBox="0 0 ${W} ${H}">${grid.join("")}${shapes.join("")}${hits.join("")}${xTicks.join("")}</svg>
        <div class="db-mini-legend">${legendItems.join("")}</div>
      </div>`;
  }

  function renderDailyTokenBarsSvg(days, engines, provMeta, fmtTokens) {
    if (!Array.isArray(days) || !days.length) return "";
    const W = 760, H = 142, padL = 48, padR = 12, padT = 20, padB = 24;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const maxVal = Math.max(1000, ...days.map((d) => d.totalTokens || 0));
    const step = plotW / days.length;
    const bw = Math.min(34, Math.max(3, step * (days.length > 35 ? 0.72 : 0.56)));

    const grid = [0, 0.5, 1].map((frac) => {
      const y = padT + plotH * (1 - frac);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--svg-grid)" stroke-dasharray="2 3"/>
        <text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="9.5" font-family="ui-monospace,monospace">${frac === 0 ? "0" : esc(fmtTokens(maxVal * frac))}</text>`;
    });

    // Pick spaced peaks so value labels never overlap even on 30d/90d custom ranges
    const peakLimit = days.length <= 8 ? days.length : days.length <= 16 ? 4 : 3;
    const topPeakKeys = new Set();
    const placedPeakX = [];
    for (const d of [...days].map((item, idx) => ({ item, idx })).filter((x) => x.item.totalTokens > 0).sort((a, b) => b.item.totalTokens - a.item.totalTokens)) {
      if (topPeakKeys.size >= peakLimit) break;
      const cx = padL + step * d.idx + step / 2;
      if (days.length > 8 && placedPeakX.some((ox) => Math.abs(ox - cx) < 46)) continue;
      topPeakKeys.add(d.item.key);
      placedPeakX.push(cx);
    }

    const tickStride = days.length <= 8 ? 1 : days.length <= 16 ? 2 : Math.ceil(days.length / 7);
    let lastTickX = -999;

    const bars = days.map((d, i) => {
      const cx = padL + step * i + step / 2, x = cx - bw / 2, tot = d.totalTokens || 0;
      let curY = padT + plotH;
      const segs = [];

      if (tot > 0 && engines.length > 0 && d.byEngine) {
        for (const eng of engines) {
          const ev = Number(d.byEngine[eng] || 0);
          if (ev <= 0) continue;
          const h = Math.max(1.5, (ev / maxVal) * plotH);
          curY -= h;
          segs.push(`<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${bw >= 8 ? 1.8 : 1}" fill="${provMeta(eng).color}" opacity="0.9"/>`);
        }
      } else if (tot > 0) {
        const h = Math.max(2, (tot / maxVal) * plotH);
        curY -= h;
        segs.push(`<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${bw >= 8 ? 2.5 : 1}" fill="#f59e0b" opacity="0.88"/>`);
      }

      const showVal = tot > 0 && topPeakKeys.has(d.key);
      const wantTick = i % tickStride === 0 || i === days.length - 1;
      const showTick = wantTick && (cx - lastTickX >= 44 || (i === days.length - 1 && cx - lastTickX >= 36));
      if (showTick) lastTickX = cx;
      const engDetail = d.byEngine
        ? Object.entries(d.byEngine).filter(([, v]) => v > 0).map(([k, v]) => `${provMeta(k).label} ${fmtTokens(v)}`).join(" · ")
        : "";
      const tip = `${d.key}: ${fmtTokens(tot)} tokens${engDetail ? ` (${engDetail})` : ""}`;

      return `
        <g data-uq-tip="${esc(tip)}" style="cursor:default">
          <rect x="${(cx - step / 2).toFixed(1)}" y="${padT}" width="${step.toFixed(1)}" height="${plotH}" fill="transparent"/>
          ${segs.join("")}
          ${showVal ? `<text x="${cx.toFixed(1)}" y="${Math.max(11, curY - 5).toFixed(1)}" text-anchor="middle" fill="var(--fg-soft)" font-size="9" font-weight="700" font-family="ui-monospace,monospace">${esc(fmtTokens(tot))}</text>` : ""}
          ${showTick ? `<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--muted)" font-size="9.5" font-family="ui-monospace,monospace">${esc(d.label)}</text>` : ""}
        </g>`;
    });

    return `<svg class="uq-tok-svg" viewBox="0 0 ${W} ${H}">${grid.join("")}${bars.join("")}</svg>`;
  }

  function renderUsageHeatmapCard(tok, fmtTokens, tr) {
    if (!tok?.available) return "";
    const days = Array.isArray(tok.heatmap28d) ? tok.heatmap28d : [];
    const hours = Array.isArray(tok.hourly24) ? tok.hourly24 : [];
    if (!days.length && !hours.length) return "";

    const maxDayVal = Math.max(1, ...days.map((d) => d.tokens || d.messages || 0));
    const activeDays = days.filter((d) => (d.tokens || d.messages || 0) > 0).length;
    const peakDay = days.reduce((best, d) => ((d.tokens || 0) > (best?.tokens || 0) ? d : best), null);

    const cell = 18, gap = 4, padX = 2, padY = 4;
    const hmW = padX * 2 + 7 * cell + 6 * gap, hmH = padY * 2 + 4 * cell + 3 * gap;
    const fills = ["var(--svg-track)", "rgba(16,185,129,0.28)", "rgba(16,185,129,0.52)", "rgba(16,185,129,0.78)", "#10b981"];

    const cellsSvg = days.slice(0, 28).map((d, idx) => {
      const r = Math.floor(idx / 7), c = idx % 7;
      const val = d.tokens || d.messages || 0;
      const ratio = val > 0 ? val / maxDayVal : 0;
      const lvl = val <= 0 ? 0 : ratio < 0.2 ? 1 : ratio < 0.48 ? 2 : ratio < 0.78 ? 3 : 4;
      return `<rect x="${padX + c * (cell + gap)}" y="${padY + r * (cell + gap)}" width="${cell}" height="${cell}" rx="4" fill="${fills[lvl]}"><title>${esc(d.label)}: ${esc(fmtTokens(d.tokens))} tokens · ${d.sessions} sessions</title></rect>`;
    }).join("");

    const hrW = 240, hrH = 88, hPadL = 6, hPadR = 6, hPadT = 10, hPadB = 18;
    const hPlotW = hrW - hPadL - hPadR, hPlotH = hrH - hPadT - hPadB;
    const maxHrVal = Math.max(1, ...hours.map((h) => h.tokens || h.messages || 0));
    let peakHr = -1, peakHrV = 0;
    hours.forEach((h) => { const v = h.tokens || h.messages || 0; if (v > peakHrV) { peakHrV = v; peakHr = h.hour; } });
    const bw = hPlotW / 24;
    const hrBars = hours.map((h, i) => {
      const v = h.tokens || h.messages || 0;
      const bh = v > 0 ? Math.max(3, (v / maxHrVal) * hPlotH) : 2;
      const col = v <= 0 ? "var(--svg-track)" : i === peakHr ? "#f59e0b" : "#0ea5e9";
      return `<rect x="${(hPadL + i * bw + 1).toFixed(1)}" y="${(hPadT + hPlotH - bh).toFixed(1)}" width="${Math.max(2, bw - 2).toFixed(1)}" height="${bh.toFixed(1)}" rx="1.8" fill="${col}" opacity="${v > 0 ? 0.9 : 0.7}"><title>${String(i).padStart(2, "0")}:00 — ${esc(fmtTokens(h.tokens))} tokens (${h.sessions})</title></rect>`;
    }).join("");
    const hrTicks = [0, 6, 12, 18, 23].map((h) =>
      `<text x="${(hPadL + h * bw + bw / 2).toFixed(1)}" y="${hrH - 4}" text-anchor="middle" fill="var(--muted)" font-size="8" font-family="ui-monospace,monospace">${String(h).padStart(2, "0")}h</text>`
    ).join("");

    return `
      <div class="db-two-col">
        <div class="db-card">
          <div class="db-card-head">
            <span class="db-card-title">🟩 ${esc(tr.dbSecHeatmap)}</span>
            <span class="db-scope-note">${activeDays}/28 ${esc(tr.dbDayUnit)}</span>
          </div>
          <div class="db-hm-wrap">
            <svg class="db-hm-svg" viewBox="0 0 ${hmW} ${hmH}" width="${hmW}" height="${hmH}">${cellsSvg}</svg>
            <div class="db-hm-foot">
              <span>${peakDay && peakDay.tokens > 0 ? `${esc(tr.dbPeakDay)} ${esc(peakDay.label)} (${esc(fmtTokens(peakDay.tokens))})` : esc(tr.dbNoTokens)}</span>
              <span class="db-hm-scale">${esc(tr.dbLow)} ${fills.map((f) => `<i style="background:${f}"></i>`).join("")} ${esc(tr.dbHigh)}</span>
            </div>
          </div>
        </div>
        <div class="db-card">
          <div class="db-card-head">
            <span class="db-card-title">🕒 ${esc(tr.dbSecPeakHours)}</span>
            <span class="db-scope-note">${peakHr >= 0 ? `${esc(tr.dbPeakHr)} ${String(peakHr).padStart(2, "0")}:00` : "24h"}</span>
          </div>
          <svg class="db-hr-svg" viewBox="0 0 ${hrW} ${hrH}">${hrBars}${hrTicks}</svg>
        </div>
      </div>`;
  }

  window.OfficeDashboardUsageCharts = {
    renderLongHistorySvg,
    renderShortPulseSvg,
    renderDailyTokenBarsSvg,
    renderUsageHeatmapCard,
  };
})();
