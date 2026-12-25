/**
 * Refactored Subscription Quota & Token Usage Dashboard Modules (Pure-SVG, Zero backdrop-filter)
 * Calm, Magpie-inspired signal-over-noise hierarchy:
 *   1. accountQuotas  - Neutral-bordered compact quota cards (Left% default / Used% toggle) + inline SVG history
 *   2. tokenOverview  - Single-line summary + 7d/14d daily stacked bars + restrained Top 5 model bars
 *   3. usageHeatmap   - 28-day activity heatmap + 24-hour peak usage chart
 *   4. tokenRankings  - Merged Team Token Ranking / Top Heavy Sessions tabbed card (unified 4px calm bars)
 */
(function () {
  const PROVIDER_STYLE = {
    claude: { color: "#f59e0b", sym: "✦", label: "Claude" },
    antigravity: { color: "#38bdf8", sym: "◈", label: "Antigravity" },
    codex: { color: "#a78bfa", sym: "⬡", label: "Codex" },
    pi: { color: "#34d399", sym: "π", label: "Pi" },
    gemini: { color: "#60a5fa", sym: "✧", label: "Gemini" },
    cursor: { color: "#2dd4bf", sym: "⌘", label: "Cursor" },
    copilot: { color: "#818cf8", sym: "◎", label: "Copilot" },
    "opencode-go": { color: "#fb923c", sym: "◇", label: "OpenCode Go" },
    kimi: { color: "#10b981", sym: "◐", label: "Kimi" },
    minimax: { color: "#ec4899", sym: "◉", label: "MiniMax" },
    grok: { color: "#94a3b8", sym: "✕", label: "Grok" },
    zcode: { color: "#06b6d4", sym: "⟐", label: "ZCode" },
    muse: { color: "#d946ef", sym: "♫", label: "Muse" },
    deepseek: { color: "#3b82f6", sym: "◆", label: "DeepSeek" },
    "mistral-vibe": { color: "#f97316", sym: "▲", label: "Mistral Vibe" },
    other: { color: "#94a3b8", sym: "•", label: "Agent" },
  };

  const uiState = {
    quotaMode: "left",
    historyRange: "2d",
    historyDays: 5,
    expandedAccountId: null,
    tokenRange: "14d",
    tokenDays: 10,
    rankingTab: "teams",
  };

  function clampDays(raw, min, max, fallback) {
    const n = parseInt(String(raw ?? "").trim(), 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  }

  function dayKeyLocal(ts) {
    const d = new Date(Number(ts));
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function shiftDay(dayStr, deltaDays) {
    const ms = Date.parse(`${dayStr}T00:00:00`);
    return Number.isFinite(ms) ? dayKeyLocal(ms + deltaDays * 86400000) : dayStr;
  }

  const getState = () => ({ ...uiState });
  const setState = (patch) => Object.assign(uiState, patch || {});

  function esc(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function provMeta(provider) {
    const k = String(provider || "").toLowerCase();
    return PROVIDER_STYLE[k] || { color: "#94a3b8", sym: "•", label: provider || "Account" };
  }

  function fmtPct(v) {
    const n = Number(v || 0);
    return Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`;
  }

  function fmtShortDur(ms, tr) {
    const m = Math.max(1, Math.round(ms / 60000));
    if (m < 60) return tr.uqDurM(m);
    const h = Math.floor(m / 60);
    const remM = m % 60;
    if (h < 24) return remM ? tr.uqDurHm(h, remM) : tr.uqDurH(h);
    const d = Math.floor(h / 24);
    const remH = h % 24;
    return remH ? tr.uqDurDh(d, remH) : tr.uqDurD(d);
  }

  function fmtResetCountdown(win, tr, nowMs) {
    if (win.resetsAt && win.resetsAt > nowMs) return tr.uqResetsIn(fmtShortDur(win.resetsAt - nowMs, tr));
    if (win.resetDescription) return tr.uqResetsAt(win.resetDescription);
    return "";
  }

  function fmtWindowLabel(win, tr) {
    const map = {
      session: tr.uqWinSession,
      weekly: tr.uqWinWeekly,
      fableWeekly: tr.uqWinFable,
      monthly: tr.uqWinMonthly,
      "gemini-weekly": tr.uqWinGemini7d,
      "gemini-5h": tr.uqWinGemini5h,
      "3p-weekly": tr.uqWin3p7d,
      "3p-5h": tr.uqWin3p5h,
    };
    return map[String(win.id || "")] || win.label || win.id || "";
  }

  function fmtBalanceNum(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return "";
    if (v >= 1000) return Math.round(v).toLocaleString("en-US");
    return v % 1 === 0 ? String(v) : v.toFixed(2);
  }

  function toneByLeft(leftPercent) {
    if (leftPercent <= 15) return "crit";
    if (leftPercent <= 40) return "warn";
    return "ok";
  }

  function matchProviderFilter(provider, engineFilter) {
    const eng = String(engineFilter || "all").toLowerCase();
    if (eng === "all") return true;
    const p = String(provider || "").toLowerCase();
    return p === eng || (eng === "opencode" && p === "opencode-go") || (eng === "mistral" && p === "mistral-vibe");
  }

  /* ── 1) Account Quotas Card + Inline History Section ── */

  function renderDaysInputPill({ attrInput, attrApply, value, min, max, tr }) {
    return `
      <span class="uq-days-pill">
        <span>${esc(tr.uqDaysPrefix)}</span>
        <input type="number" class="uq-days-inp" ${attrInput} min="${min}" max="${max}" step="1" inputmode="numeric" value="${value}"/>
        <span>${esc(tr.uqDaysSuffix)}</span>
        <button type="button" class="uq-days-apply" ${attrApply} title="${esc(tr.uqDaysApply)}">✓</button>
      </span>`;
  }

  function renderHistoryDrawer(acct, tr) {
    const charts = window.OfficeDashboardUsageCharts;
    const meta = provMeta(acct.provider);
    const series = Object.values(acct.history || {}).filter((s) => Array.isArray(s?.points) && s.points.length > 0);
    const longSeries = series.filter((s) => Number(s.windowMinutes || 10080) >= 1440);
    const shortSeries = series.filter((s) => Number(s.windowMinutes || 300) < 1440);
    const histDays = clampDays(uiState.historyDays, 1, 90, 5);

    const customPill = uiState.historyRange === "custom"
      ? renderDaysInputPill({ attrInput: "data-uq-hist-days", attrApply: "data-uq-hist-apply", value: histDays, min: 1, max: 90, tr })
      : "";

    const body = series.length && charts
      ? `${charts.renderLongHistorySvg(longSeries, uiState.quotaMode, uiState.historyRange, fmtWindowLabel, tr, histDays)}
         ${charts.renderShortPulseSvg(shortSeries, uiState.quotaMode, uiState.historyRange, fmtWindowLabel, tr, histDays)}`
      : `<div class="db-empty" style="border:none;padding:10px">${esc(tr.uqNoHistory)}</div>`;

    return `
      <div class="uq-hist-panel">
        <div class="uq-hist-head">
          <div class="uq-hist-title">
            <span class="uq-prov-dot" style="background:${meta.color}"></span>
            <span class="uq-hist-name">${esc(acct.displayName || meta.label)}</span>
            ${acct.email ? `<span class="uq-hist-email">${esc(acct.email)}</span>` : ""}
          </div>
          <div class="uq-hist-ctrls">
            <div class="uq-seg" role="group" aria-label="History range">
              <button type="button" class="uq-seg-btn ${uiState.historyRange === "2d" ? "active" : ""}" data-uq-range="2d">${esc(tr.uqRange2d)}</button>
              <button type="button" class="uq-seg-btn ${uiState.historyRange === "7d" ? "active" : ""}" data-uq-range="7d">${esc(tr.uqRange7d)}</button>
              <button type="button" class="uq-seg-btn ${uiState.historyRange === "all" ? "active" : ""}" data-uq-range="all">${esc(tr.uqRangeAll)}</button>
              <button type="button" class="uq-seg-btn ${uiState.historyRange === "custom" ? "active" : ""}" data-uq-range="custom">${esc(tr.uqRangeCustom)}</button>
            </div>
            ${customPill}
            <button type="button" class="uq-close-btn" data-uq-close-hist="1" aria-label="Close">×</button>
          </div>
        </div>
        ${body}
        <div class="uq-tooltip" id="uqTooltip" style="display:none"></div>
      </div>`;
  }

  // Signal over Noise: only surface actionable pace warnings (exhausted / fast burn)
  function renderPaceAlert(pace, tr) {
    if (!pace) return "";
    if (pace.status === "exhausted") return `<span class="uq-pace crit">${esc(tr.uqPaceExhausted)}</span>`;
    if (pace.status === "fast") {
      const hint = pace.depletesInMs ? `·${tr.uqDepletesIn(fmtShortDur(pace.depletesInMs, tr))}` : "";
      return `<span class="uq-pace warn">${esc(tr.uqPaceFast + hint)}</span>`;
    }
    return "";
  }

  function renderAccountFooter(acct, tr) {
    const items = [];
    if (acct.extraUsage) {
      const eu = acct.extraUsage;
      if (eu.unlimited) items.push(esc(tr.uqExtraUnlimited));
      else if (eu.balance != null) items.push(`${esc(tr.uqExtraBalance)} <b>${esc(fmtBalanceNum(eu.balance))}</b> ${esc(eu.unit || "credits")}`);
    }
    if (acct.prepaidBalance != null) {
      const val = typeof acct.prepaidBalance === "object" ? acct.prepaidBalance.balance ?? acct.prepaidBalance.amount : acct.prepaidBalance;
      const cur = typeof acct.prepaidBalance === "object" ? acct.prepaidBalance.currency || "" : "";
      if (val != null) items.push(`${esc(tr.uqPrepaid)} <b>${esc(cur)}${esc(fmtBalanceNum(val))}</b>`);
    }
    if (acct.apiSpend != null) {
      const val = typeof acct.apiSpend === "object" ? acct.apiSpend.total ?? acct.apiSpend.amount : acct.apiSpend;
      const cur = typeof acct.apiSpend === "object" ? acct.apiSpend.currency || "$" : "$";
      if (val != null) items.push(`${esc(tr.uqApiSpend)} <b>${esc(cur)}${esc(fmtBalanceNum(val))}</b>`);
    }
    return items.length ? `<div class="uq-acct-foot">${items.map((x) => `<span>${x}</span>`).join(" · ")}</div>` : "";
  }

  function renderAccountQuotasCard(accountQuotas, filters, tr) {
    if (accountQuotas?.disabled) return "";
    const nowMs = Date.now();
    const rawAccounts = Array.isArray(accountQuotas?.accounts) ? accountQuotas.accounts : [];
    const q = String(filters?.searchQuery || "").trim().toLowerCase();
    const eng = String(filters?.engineFilter || "all").toLowerCase();

    const accounts = rawAccounts.filter((a) => {
      if (!matchProviderFilter(a.provider, eng)) return false;
      if (!q) return true;
      return `${a.provider} ${a.displayName} ${a.email || ""} ${a.label || ""} ${a.planType || ""}`.toLowerCase().includes(q);
    });

    const providerCounts = new Map();
    for (const a of accounts) providerCounts.set(a.provider, (providerCounts.get(a.provider) || 0) + 1);
    const highCnt = accounts.filter((a) => a.windows.some((w) => !w.fromHistory && w.usedPercent >= 85)).length;

    const toolbar = `
      <div class="uq-toolbar">
        <div class="uq-tb-left">
          <span class="db-card-title">${esc(tr.uqSecQuotas)}</span>
          <span class="uq-meta-cnt">${esc(tr.uqAcctCount(accounts.length))}</span>
          ${highCnt > 0 ? `<span class="uq-alert-pill">${esc(tr.uqHighAlert(highCnt))}</span>` : ""}
        </div>
        <div class="uq-tb-right">
          <div class="uq-seg" role="group" aria-label="Quota mode">
            <button type="button" class="uq-seg-btn ${uiState.quotaMode === "left" ? "active" : ""}" data-uq-mode="left">${esc(tr.uqModeLeft)}</button>
            <button type="button" class="uq-seg-btn ${uiState.quotaMode === "used" ? "active" : ""}" data-uq-mode="used">${esc(tr.uqModeUsed)}</button>
          </div>
        </div>
      </div>`;

    if (!accountQuotas?.available && !rawAccounts.length) {
      return `<div class="db-card">${toolbar}<div class="db-empty" style="border:none;padding:12px">${esc(tr.uqUnavailHint)}</div></div>`;
    }
    if (!accounts.length) {
      return `<div class="db-card">${toolbar}<div class="db-empty" style="border:none;padding:12px">${esc(rawAccounts.length > 0 ? tr.uqEmptyFiltered : tr.uqEmptyNoLogin)}</div></div>`;
    }

    const expandedAcct = accounts.find((a) => a.id === uiState.expandedAccountId) || null;
    const cardsHtml = accounts.map((acct) => {
      const meta = provMeta(acct.provider);
      const isExpanded = expandedAcct?.id === acct.id;
      const isMulti = (providerCounts.get(acct.provider) || 0) > 1;
      const histCount = Object.keys(acct.history || {}).length;
      const subText = acct.email || acct.label || "";

      // Hide expired history-only windows (e.g. 3p-5h) from live cards; still shown in expanded 5h history chart
      const liveWindows = (acct.windows || []).filter((w) => !(w.fromHistory && (!w.resetsAt || w.resetsAt <= nowMs)));

      const winHtml = liveWindows.length
        ? liveWindows.map((w) => {
            const tone = toneByLeft(w.leftPercent);
            const shownPct = uiState.quotaMode === "left" ? w.leftPercent : w.usedPercent;
            const resetTxt = fmtResetCountdown(w, tr, nowMs);
            const alertHtml = renderPaceAlert(w.pace, tr);
            return `
              <div class="uq-win-row">
                <div class="uq-win-top">
                  <span class="uq-win-left">
                    <span class="uq-win-lbl">${esc(fmtWindowLabel(w, tr))}</span>
                    ${resetTxt ? `<span class="uq-win-reset">${esc(resetTxt)}</span>` : ""}
                  </span>
                  <span class="uq-win-right">
                    ${alertHtml}
                    <span class="uq-win-val ${tone}"><b>${esc(fmtPct(shownPct))}</b></span>
                  </span>
                </div>
                <div class="uq-bar-track"><div class="uq-bar-fill ${tone}" style="width:${Math.max(0, Math.min(100, shownPct))}%"></div></div>
              </div>`;
          }).join("")
        : `<div class="uq-no-win">${esc(acct.error || tr.uqNoWindows)}</div>`;

      return `
        <div class="uq-acct-card ${isExpanded ? "is-expanded" : ""} ${!acct.active ? "is-inactive" : ""}" style="--uq-accent:${meta.color}" data-uq-acct="${esc(acct.id)}">
          <div class="uq-acct-top">
            <div class="uq-acct-prov">
              <span class="uq-prov-dot" style="background:${meta.color}"></span>
              <span class="uq-prov-name">${esc(acct.displayName || meta.label)}</span>
              ${acct.planType ? `<span class="uq-plan-pill">${esc(acct.planType)}</span>` : ""}
              ${isMulti ? (acct.active ? `<span class="uq-act-pill">${esc(tr.uqActiveBadge)}</span>` : `<span class="uq-inact-pill">${esc(tr.uqInactiveBadge)}</span>`) : ""}
            </div>
            ${histCount > 0 ? `<span class="uq-exp-hint">${esc(isExpanded ? tr.uqHideCurve : tr.uqShowCurve)}</span>` : ""}
          </div>
          ${subText ? `<div class="uq-acct-sub">${esc(subText)}</div>` : ""}
          <div class="uq-win-list">${winHtml}</div>
          ${acct.error && liveWindows.length ? `<div class="uq-acct-err">⚠ ${esc(acct.error)}</div>` : ""}
          ${renderAccountFooter(acct, tr)}
        </div>`;
    }).join("");

    return `
      <div class="db-card uq-quotas-card">
        ${toolbar}
        <div class="uq-grid">${cardsHtml}</div>
        ${expandedAcct ? renderHistoryDrawer(expandedAcct, tr) : ""}
      </div>`;
  }

  /* ── 2) Token Usage Overview Card (7d / 14d / 30d / Custom + Multi-Engine) ── */

  function sliceLocalTokenData(localTok, { startDay, endDay, eng }) {
    let s = startDay, e = endDay;
    if (s > e) [s, e] = [e, s];
    const byDay = new Map((localTok.dailyAll || []).map((d) => [d.day, d]));
    const startMs = Date.parse(`${s}T00:00:00`);
    const endMs = Date.parse(`${e}T00:00:00`);
    const span = Number.isFinite(startMs) && Number.isFinite(endMs)
      ? Math.min(180, Math.max(0, Math.round((endMs - startMs) / 86400000)) + 1)
      : 0;

    const days = [];
    const modelMap = new Map();
    const engTotals = new Map();
    let totalTokens = 0, cacheRead = 0, cacheDenom = 0, activeDays = 0;

    for (let i = 0; i < span; i++) {
      const key = dayKeyLocal(startMs + i * 86400000);
      const src = byDay.get(key);
      const slot = { key, label: key.slice(5), totalTokens: 0, byEngine: {} };
      if (src) {
        for (const rawM of src.byModel || []) {
          const m = Array.isArray(rawM)
            ? { engine: rawM[0], model: rawM[1], totalTokens: rawM[2], cacheReadTokens: rawM[3], totalInputForCache: rawM[4] }
            : rawM;
          if (eng !== "all" && String(m.engine || "").toLowerCase() !== eng) continue;
          slot.totalTokens += m.totalTokens;
          slot.byEngine[m.engine] = (slot.byEngine[m.engine] || 0) + m.totalTokens;
          totalTokens += m.totalTokens;
          cacheRead += m.cacheReadTokens || 0;
          cacheDenom += m.totalInputForCache || 0;
          engTotals.set(m.engine, (engTotals.get(m.engine) || 0) + m.totalTokens);

          const mk = `${m.engine}|${m.model}`;
          const prev = modelMap.get(mk) || { engine: m.engine, model: m.model, totalTokens: 0, cacheReadTokens: 0, totalInputForCache: 0 };
          prev.totalTokens += m.totalTokens;
          prev.cacheReadTokens += m.cacheReadTokens || 0;
          prev.totalInputForCache += m.totalInputForCache || 0;
          modelMap.set(mk, prev);
        }
      }
      if (slot.totalTokens > 0) activeDays += 1;
      days.push(slot);
    }

    const denom = Math.max(1, totalTokens);
    const models = [...modelMap.values()]
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .map((m) => ({
        ...m,
        sharePct: Math.round((m.totalTokens / denom) * 1000) / 10,
        cacheHitRate: m.totalInputForCache > 0 ? Math.round((m.cacheReadTokens / m.totalInputForCache) * 1000) / 10 : null,
      }));
    const engines = [...engTotals.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
    return {
      days,
      totalTokens,
      cacheHitRate: cacheDenom > 0 ? Math.round((cacheRead / cacheDenom) * 1000) / 10 : null,
      activeDays,
      avgDaily: activeDays > 0 ? Math.round(totalTokens / activeDays) : 0,
      models,
      engines,
    };
  }

  function renderTokenOverviewCard(tok, localTok, filters, fmtTokens, tr) {
    const charts = window.OfficeDashboardUsageCharts;
    const eng = String(filters?.engineFilter || "all").toLowerCase();
    const useLocal = Boolean(localTok?.hasLocalData);
    const range = ["7d", "14d", "30d", "custom"].includes(uiState.tokenRange) ? uiState.tokenRange : "14d";

    let days = [], totalTokens = 0, cacheHitRate = null, avgDaily = 0, activeDays = 0, models = [], engines = [];
    let scopeLabel = "", tokCustomPill = "";

    if (useLocal) {
      const today = dayKeyLocal(Date.now());
      const tokDays = clampDays(uiState.tokenDays, 1, 180, 10);
      const spanN = range === "7d" ? 7 : range === "30d" ? 30 : range === "custom" ? tokDays : 14;
      const endDay = today;
      const startDay = shiftDay(today, -(spanN - 1));
      if (range === "custom") {
        tokCustomPill = renderDaysInputPill({ attrInput: "data-uq-tok-days", attrApply: "data-uq-tok-apply", value: tokDays, min: 1, max: 180, tr });
      }

      const sliced = Array.isArray(localTok.dailyAll)
        ? sliceLocalTokenData(localTok, { startDay, endDay, eng })
        : {
            days: range === "7d" ? (localTok.daily7d || []) : (localTok.daily14d || []),
            totalTokens: (range === "7d" ? localTok.totals7d : localTok.totals14d)?.totalTokens || 0,
            cacheHitRate: (range === "7d" ? localTok.totals7d : localTok.totals14d)?.cacheHitRate ?? null,
            activeDays: (range === "7d" ? localTok.totals7d : localTok.totals14d)?.activeDays || 0,
            avgDaily: (range === "7d" ? localTok.totals7d : localTok.totals14d)?.avgDailyTokens || 0,
            models: range === "7d" ? (localTok.byModel7d || []) : (localTok.byModel || []),
            engines: (localTok.byEngine || []).map((e) => e.agent),
          };
      ({ days, totalTokens, cacheHitRate, avgDaily, activeDays, models, engines } = sliced);
      const srcNames = (localTok.sources || []).map((s) => provMeta(s).label).join(" / ");
      scopeLabel = tr.uqLocalScope(srcNames);
    } else if (tok?.available) {
      days = (tok.dailyTokens || []).map((d) => ({ key: d.key, label: d.label, totalTokens: d.tokens || 0, byEngine: null }));
      totalTokens = tok.totalTokens || 0;
      activeDays = days.filter((d) => d.totalTokens > 0).length;
      avgDaily = activeDays > 0 ? Math.round(totalTokens / activeDays) : 0;
      scopeLabel = tr.dbTokScope;
    } else {
      return `<div class="db-card"><div class="db-card-head"><span class="db-card-title">${esc(tr.uqSecTokenOverview)}</span></div><div class="db-empty" style="border:none;padding:12px">${esc(tr.dbTokHint)}</div></div>`;
    }

    const summaryParts = [
      `<b>${esc(fmtTokens(totalTokens))}</b> Tokens`,
      cacheHitRate != null ? `${esc(tr.uqCacheHit)} <b class="c-done">${esc(fmtPct(cacheHitRate))}</b>` : "",
      `${esc(tr.uqDailyAvg)} <b>${esc(fmtTokens(avgDaily))}</b> <span class="db-muted">(${activeDays}${esc(tr.uqDayShort)})</span>`,
    ].filter(Boolean);

    const activeSrcLabels = (engines.length ? engines : (localTok?.sources || [])).map((s) => provMeta(s).label).join(" / ");
    const sourceFoot = tr.uqSourcesNote(activeSrcLabels);

    const topModels = models.slice(0, 5);
    const maxModelTok = Math.max(1, ...topModels.map((m) => m.totalTokens || 0));
    const modelHtml = topModels.length
      ? `<div class="uq-sub-head"><span>${esc(tr.uqModelBreakdown)}</span><span class="db-muted">${esc(sourceFoot)}</span></div>
         <div class="uq-model-list">${topModels.map((m) => {
           const meta = provMeta(m.engine);
           const barPct = Math.max(3, Math.round((m.totalTokens / maxModelTok) * 100));
           return `
             <div class="uq-model-row">
               <div class="uq-model-top">
                 <span class="uq-model-name"><i style="background:${meta.color}"></i>${esc(m.model)}</span>
                 <span class="uq-model-stat"><b>${esc(fmtTokens(m.totalTokens))}</b> · ${esc(fmtPct(m.sharePct))}${m.cacheHitRate != null ? ` · <span class="uq-cache-chip">${esc(tr.uqCacheShort)} ${esc(fmtPct(m.cacheHitRate))}</span>` : ""}</span>
               </div>
               <div class="uq-thin-track"><div class="uq-thin-fill" style="width:${barPct}%;background:${meta.color}"></div></div>
             </div>`;
         }).join("")}</div>`
      : `<div class="uq-scope-foot">${esc(sourceFoot)}</div>`;

    const engLegend = engines.length > 1
      ? `<div class="db-mini-legend">${engines.map((e) => `<span><i style="background:${provMeta(e).color}"></i>${esc(provMeta(e).label)}</span>`).join("")}</div>`
      : "";

    return `
      <div class="db-card uq-tok-card">
        <div class="uq-toolbar">
          <div class="uq-tb-left">
            <span class="db-card-title">${esc(tr.uqSecTokenOverview)}</span>
            <span class="uq-meta-cnt">${esc(scopeLabel)}</span>
          </div>
          ${useLocal ? `
            <div class="uq-tb-right">
              <div class="uq-seg">
                <button type="button" class="uq-seg-btn ${range === "7d" ? "active" : ""}" data-uq-tok-range="7d">${esc(tr.uqRange7d)}</button>
                <button type="button" class="uq-seg-btn ${range === "14d" ? "active" : ""}" data-uq-tok-range="14d">${esc(tr.uqRange14d)}</button>
                <button type="button" class="uq-seg-btn ${range === "30d" ? "active" : ""}" data-uq-tok-range="30d">${esc(tr.uqRange30d)}</button>
                <button type="button" class="uq-seg-btn ${range === "custom" ? "active" : ""}" data-uq-tok-range="custom">${esc(tr.uqRangeCustom)}</button>
              </div>
              ${tokCustomPill}
            </div>` : ""}
        </div>
        <div class="uq-summary-line">${summaryParts.join(`<span class="uq-sep">·</span>`)}</div>
        <div class="uq-tok-chart-wrap">
          ${days.some((d) => d.totalTokens > 0) && charts ? charts.renderDailyTokenBarsSvg(days, engines, provMeta, fmtTokens) : `<div class="db-empty" style="border:none;padding:10px">${esc(tr.dbNoTokens)}</div>`}
          <div class="uq-tooltip" id="uqTokTooltip" style="display:none"></div>
        </div>
        ${engLegend}
        ${modelHtml}
      </div>`;
  }

  /* ── 3) Heatmap & 24h Peak Usage (delegates to charts module) ── */

  function renderUsageHeatmapCard(tok, fmtTokens, tr) {
    return window.OfficeDashboardUsageCharts?.renderUsageHeatmapCard(tok, fmtTokens, tr) || "";
  }

  /* ── 4) Merged Team Rankings / Top Heavy Sessions Dual-Tab Card ── */

  function renderTokenRankingsCard(tok, teams, fmtTokens, engPillHtml, relTime, tr, filterTeamIds = null) {
    if (!tok?.available) return "";
    const tab = uiState.rankingTab === "sessions" ? "sessions" : "teams";

    let bodyHtml = "";
    if (tab === "teams") {
      const engChips = (tok.byEngine || []).map((e) => {
        const meta = provMeta(e.agent);
        const valText = e.tokens > 0
          ? `<b>${esc(fmtTokens(e.tokens))}</b>${e.messages > 0 ? ` <span class="db-muted">(${e.messages})</span>` : ""}`
          : `<span class="db-muted">${e.messages} ${esc(tr.dbMsgUnit)}</span>`;
        return `<span class="uq-eng-chip"><i style="background:${meta.color}"></i>${esc(meta.label)} ${valText}</span>`;
      }).join("");

      const tokRows = (teams || [])
        .filter((tm) => tm.tokens > 0 || tm.messages > 0)
        .sort((a, b) => b.tokens - a.tokens || b.messages - a.messages);
      const maxTok = Math.max(1, ...tokRows.map((r) => r.tokens || 0));

      const rowsHtml = tokRows.length
        ? tokRows.slice(0, 7).map((r) => {
            const pct = Math.min(100, Math.max(r.tokens > 0 ? 4 : 0, Math.round((r.tokens / maxTok) * 100)));
            const sessBadge = r.sessions > 0 ? ` <span class="db-muted">(${r.sessions} ${esc(tr.dbSessUnit)})</span>` : "";
            const msgPart = r.messages > 0 ? ` · ${r.messages} ${esc(tr.dbMsgUnit)}` : "";
            return `
              <div class="uq-rank-row clickable" data-card-bot="${esc(r.id)}">
                <div class="db-meter-top">
                  <span class="db-meter-name">${esc(r.name)}${sessBadge}</span>
                  <span class="db-meter-stat"><b>${esc(fmtTokens(r.tokens))}</b>${msgPart}</span>
                </div>
                <div class="uq-thin-track"><div class="uq-thin-fill calm" style="width:${pct}%"></div></div>
              </div>`;
          }).join("")
        : `<div class="db-empty" style="border:none;padding:10px">${esc(tr.dbNoTokens)}</div>`;

      const otherHtml = (tok.otherTeam?.tokens || 0) > 0 || (tok.otherTeam?.messages || 0) > 0
        ? `<div class="db-other-note"><span>${esc(tr.dbOtherWs)}${tok.otherTeam.sessions > 0 ? ` (${tok.otherTeam.sessions} ${esc(tr.dbSessUnit)})` : ""}</span><span><b>${esc(fmtTokens(tok.otherTeam.tokens))}</b>${tok.otherTeam.messages > 0 ? ` · ${tok.otherTeam.messages} ${esc(tr.dbMsgUnit)}` : ""}</span></div>`
        : "";

      bodyHtml = `${engChips ? `<div class="db-eng-tok-bar">${engChips}</div>` : ""}<div class="uq-rank-list">${rowsHtml}</div>${otherHtml}`;
    } else {
      let sessions = tok.topSessions || [];
      if (filterTeamIds) sessions = sessions.filter((s) => s.teamId && filterTeamIds.has(s.teamId));
      const maxTok = Math.max(1, ...sessions.map((s) => s.tokens || 0));
      bodyHtml = sessions.length
        ? `<div class="db-sess-list">${sessions.map((s) => {
            const pct = Math.min(100, Math.max(4, Math.round(((s.tokens || 0) / maxTok) * 100)));
            return `
              <div class="db-sess-row ${s.teamId ? "clickable" : ""}" ${s.teamId ? `data-card-bot="${esc(s.teamId)}"` : ""}>
                <div class="db-sess-top">
                  <span class="db-sess-title">${s.running ? `<span class="db-live-dot"></span>` : ""}${esc(s.title)}</span>
                  <span class="db-meter-stat"><b>${esc(fmtTokens(s.tokens))}</b>${s.messages > 0 ? ` · ${s.messages} ${esc(tr.dbMsgUnit)}` : ""}</span>
                </div>
                <div class="db-sess-meta">
                  ${engPillHtml(s.agent)}
                  ${s.teamName ? `<span class="db-tag">${esc(s.teamName)}</span>` : ""}
                  ${s.updatedAt ? `<span class="db-muted">${esc(relTime(s.updatedAt))}</span>` : ""}
                </div>
                <div class="uq-thin-track"><div class="uq-thin-fill calm" style="width:${pct}%"></div></div>
              </div>`;
          }).join("")}</div>`
        : `<div class="db-empty" style="border:none;padding:10px">${esc(tr.dbNoTokens)}</div>`;
    }

    const rankScope = !tok.excludesAntigravity || tok.local?.hasLocalData ? tr.uqRankScope : tr.dbTokScope;
    return `
      <div class="db-card">
        <div class="uq-toolbar">
          <div class="uq-tb-left">
            <span class="db-card-title">${esc(tr.uqSecRankings)}</span>
            <span class="uq-meta-cnt">${esc(rankScope)}</span>
          </div>
          <div class="uq-seg">
            <button type="button" class="uq-seg-btn ${tab === "teams" ? "active" : ""}" data-uq-rank-tab="teams">${esc(tr.uqTabTeams)}</button>
            <button type="button" class="uq-seg-btn ${tab === "sessions" ? "active" : ""}" data-uq-rank-tab="sessions">${esc(tr.uqTabSessions)}</button>
          </div>
        </div>
        ${bodyHtml}
      </div>`;
  }

  /* ── Interactive Event Bindings & SVG Tooltips ── */

  function positionTip(scopeEl, tipEl, e) {
    const rect = scopeEl.getBoundingClientRect();
    const tw = tipEl.offsetWidth || 180;
    tipEl.style.left = `${Math.max(6, Math.min(rect.width - tw - 6, e.clientX - rect.left - tw / 2))}px`;
    tipEl.style.top = `${Math.max(6, e.clientY - rect.top - 34)}px`;
  }

  function bindTooltipContainer(scopeEl, tipSelector) {
    const tipEl = scopeEl?.querySelector(tipSelector);
    if (!tipEl) return;
    scopeEl.querySelectorAll("[data-uq-tip]").forEach((el) => {
      el.addEventListener("mouseenter", (e) => {
        tipEl.textContent = el.getAttribute("data-uq-tip") || "";
        tipEl.style.display = "block";
        positionTip(scopeEl, tipEl, e);
      });
      el.addEventListener("mousemove", (e) => positionTip(scopeEl, tipEl, e));
      el.addEventListener("mouseleave", () => { tipEl.style.display = "none"; });
    });
  }

  function bindUsageHandlers(container, { onRerender } = {}) {
    if (!container) return;
    const trigger = () => { if (typeof onRerender === "function") onRerender(); };
    const bindClick = (sel, fn) => {
      container.querySelectorAll(sel).forEach((el) => {
        el.addEventListener("click", (e) => { e.stopPropagation(); fn(el); trigger(); });
      });
    };

    bindClick("[data-uq-mode]", (el) => { uiState.quotaMode = el.getAttribute("data-uq-mode") === "used" ? "used" : "left"; });
    bindClick("[data-uq-range]", (el) => {
      const r = el.getAttribute("data-uq-range");
      uiState.historyRange = ["2d", "3d", "7d", "all", "custom"].includes(r) ? r : "2d";
    });
    bindClick("[data-uq-acct]", (el) => {
      const id = el.getAttribute("data-uq-acct");
      uiState.expandedAccountId = uiState.expandedAccountId === id ? null : id;
    });
    bindClick("[data-uq-close-hist]", () => { uiState.expandedAccountId = null; });
    bindClick("[data-uq-tok-range]", (el) => {
      const r = el.getAttribute("data-uq-tok-range");
      uiState.tokenRange = ["7d", "14d", "30d", "custom"].includes(r) ? r : "14d";
    });
    bindClick("[data-uq-rank-tab]", (el) => { uiState.rankingTab = el.getAttribute("data-uq-rank-tab") === "sessions" ? "sessions" : "teams"; });

    // Commit custom N-day input on Enter / blur / change / apply button (never on each keystroke!)
    const bindDaysControl = (inputSel, applySel, stateKey, min, max, fallback) => {
      const inp = container.querySelector(inputSel);
      const btn = container.querySelector(applySel);
      if (!inp) return;
      const commit = (force = false) => {
        const next = clampDays(inp.value, min, max, fallback);
        const changed = next !== uiState[stateKey];
        uiState[stateKey] = next;
        inp.value = String(next);
        if (changed || force) trigger();
      };
      inp.addEventListener("click", (e) => e.stopPropagation());
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); commit(true); }
      });
      inp.addEventListener("change", () => commit(false));
      inp.addEventListener("blur", () => commit(false));
      btn?.addEventListener("click", (e) => { e.stopPropagation(); commit(true); });
    };
    bindDaysControl("[data-uq-hist-days]", "[data-uq-hist-apply]", "historyDays", 1, 90, 5);
    bindDaysControl("[data-uq-tok-days]", "[data-uq-tok-apply]", "tokenDays", 1, 180, 10);

    bindTooltipContainer(container.querySelector(".uq-hist-panel"), "#uqTooltip");
    bindTooltipContainer(container.querySelector(".uq-tok-chart-wrap"), "#uqTokTooltip");
  }

  window.OfficeDashboardUsage = {
    getState,
    setState,
    renderAccountQuotasCard,
    renderTokenOverviewCard,
    renderUsageHeatmapCard,
    renderTokenRankingsCard,
    bindUsageHandlers,
  };
})();
