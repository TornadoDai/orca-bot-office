import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearTokenDeltaCache,
  collectClaudeDeltaUsage,
  collectCodexDeltaUsage,
  collectPiSessionRows,
  getTokenDeltaCacheStats,
  parsePiSessionBuffer,
} from "./orca-token-delta.mjs";

export { parsePiSessionBuffer };

const DEFAULT_MAX_USAGE_BYTES = 64 * 1024 * 1024;
const MAX_LOOKBACK_DAYS = 180;
const DAY_MS = 86_400_000;

const LOCAL_USAGE_FILES = [
  { engine: "claude", filename: "orca-claude-usage.json" },
  { engine: "codex", filename: "orca-codex-usage.json" },
  { engine: "muse", filename: "orca-muse-usage.json" },
];

const AGY_NEEDLE = Buffer.from('"input_tokens"');
const RE_CREATED = /"created_at"\s*:\s*"([^"]+)"/;
const RE_MODEL = /"model"\s*:\s*"([^"]+)"/;
const RE_IN = /"input_tokens"\s*:\s*(\d+)/;
const RE_CACHE = /"cache_read_tokens"\s*:\s*(\d+)/;
const RE_OUT = /"output_tokens"\s*:\s*(\d+)/;

// Incremental per-file cache: filePath -> { mtimeMs, size, rows }
// Only stores aggregated (day, model) token counts — never retains conversation text or credentials.
const fileParseCache = new Map();

export function resolveOrcaUserDataDir({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
  userDataDir = null,
} = {}) {
  if (typeof userDataDir === "string" && userDataDir.trim()) return userDataDir.trim();
  const p = platform === "win32" ? path.win32 : path.posix;
  if (platform === "darwin") return p.join(homedir, "Library", "Application Support", "orca");
  if (platform === "win32") return p.join(env?.APPDATA || p.join(homedir, "AppData", "Roaming"), "orca");
  return p.join(env?.XDG_CONFIG_HOME || p.join(homedir, ".config"), "orca");
}

export function clearTokenUsageCache() {
  fileParseCache.clear();
  clearTokenDeltaCache();
}

export function getTokenUsageCacheStats() {
  const delta = getTokenDeltaCacheStats();
  return { entries: fileParseCache.size + delta.piFiles + delta.deltaFiles };
}

const round1 = (v) => Math.round(v * 10) / 10;

export function dayKeyLocal(ts) {
  const d = new Date(Number(ts));
  if (!Number.isFinite(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function normalizeModelName(rawModel, fallback = "unknown") {
  const s = String(rawModel || "").trim();
  if (!s) return fallback;
  return s.replace(/^(?:claude|openai|codex|anthropic|muse|antigravity|pi)\//i, "") || fallback;
}

function buildLastNDays(nowMs, count) {
  const days = [];
  const base = new Date(nowMs);
  base.setHours(0, 0, 0, 0);
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(base.getTime() - i * DAY_MS);
    const key = dayKeyLocal(d.getTime());
    days.push({
      key,
      label: key.slice(5),
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalInputForCache: 0,
      byEngine: {},
    });
  }
  return days;
}

function parseDailyAggregateRow(row) {
  if (!row || typeof row !== "object") return null;
  const day = String(row.day || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const rawInput = Math.max(0, Number(row.inputTokens || 0));
  const rawOutput = Math.max(0, Number(row.outputTokens || 0));

  let inputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, totalInputForCache = 0, totalTokens = 0;
  if (row.cachedInputTokens != null) {
    cacheReadTokens = Math.max(0, Number(row.cachedInputTokens || 0));
    totalInputForCache = Math.max(rawInput, cacheReadTokens);
    inputTokens = Math.max(0, totalInputForCache - cacheReadTokens);
    const rawTot = Number(row.totalTokens);
    totalTokens = Number.isFinite(rawTot) && rawTot > 0 ? rawTot : totalInputForCache + rawOutput;
  } else {
    cacheReadTokens = Math.max(0, Number(row.cacheReadTokens || 0));
    cacheWriteTokens = Math.max(0, Number(row.cacheWriteTokens || 0));
    inputTokens = rawInput;
    totalInputForCache = inputTokens + cacheReadTokens + cacheWriteTokens;
    const rawTot = Number(row.totalTokens);
    totalTokens = Number.isFinite(rawTot) && rawTot > 0 ? rawTot : totalInputForCache + rawOutput;
  }
  return {
    day,
    model: normalizeModelName(row.model),
    totalTokens,
    inputTokens,
    outputTokens: rawOutput,
    cacheReadTokens,
    cacheWriteTokens,
    totalInputForCache,
  };
}

function addBucketRow(bucketMap, day, model, { totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalInputForCache }) {
  if (!day || totalTokens <= 0) return;
  const key = `${day}|${model}`;
  let slot = bucketMap.get(key);
  if (!slot) {
    slot = { day, model, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalInputForCache: 0 };
    bucketMap.set(key, slot);
  }
  slot.totalTokens += totalTokens;
  slot.inputTokens += inputTokens;
  slot.outputTokens += outputTokens;
  slot.cacheReadTokens += cacheReadTokens;
  slot.cacheWriteTokens += cacheWriteTokens;
  slot.totalInputForCache += totalInputForCache;
}

function addHourlyRow(hourlyMap, day, hour, tokens, messages = 1) {
  if (!day || tokens <= 0 || hour < 0 || hour > 23) return;
  const key = `${day}|${hour}`;
  let slot = hourlyMap.get(key);
  if (!slot) {
    slot = { day, hour, tokens: 0, messages: 0 };
    hourlyMap.set(key, slot);
  }
  slot.tokens += tokens;
  slot.messages += messages;
}

/* ── Antigravity transcript.jsonl Parser (Strictly never reads transcript_full.jsonl) ── */

export function parseAgyTranscriptDetailed(buf) {
  const buckets = new Map();
  const hourlyMap = new Map();
  const modelTotals = new Map();
  let sessionTotalTokens = 0;
  let stepCount = 0;
  let maxTsMs = 0;
  let idx = 0;
  while ((idx = buf.indexOf(AGY_NEEDLE, idx)) !== -1) {
    // Skip escaped \"input_tokens\" inside JSON string values (e.g., conversation text)
    if (idx > 0 && buf[idx - 1] === 92) {
      idx += AGY_NEEDLE.length;
      continue;
    }
    let lineStart = buf.lastIndexOf(10, idx);
    lineStart = lineStart === -1 ? 0 : lineStart + 1;
    let lineEnd = buf.indexOf(10, idx);
    if (lineEnd === -1) lineEnd = buf.length;
    const nextIdx = lineEnd + 1;

    const lineLen = lineEnd - lineStart;
    let createdAt = null;
    let model = "antigravity";
    let inputTokens = null;
    let cacheReadTokens = 0;
    let outputTokens = 0;

    if (lineLen <= 8192) {
      try {
        const obj = JSON.parse(buf.toString("utf8", lineStart, lineEnd));
        if (obj && obj.input_tokens != null && obj.created_at) {
          createdAt = obj.created_at;
          model = normalizeModelName(obj.model, "antigravity");
          inputTokens = Math.max(0, Number(obj.input_tokens || 0));
          cacheReadTokens = Math.max(0, Number(obj.cache_read_tokens || 0));
          outputTokens = Math.max(0, Number(obj.output_tokens || 0));
        }
      } catch {
        // Malformed JSONL line — skip safely
      }
    } else {
      // Fast header extraction for huge transcript lines (metadata fields precede content/thinking)
      const headEnd = Math.min(lineEnd, Math.max(lineStart + 1024, idx + 256));
      const head = buf.toString("utf8", lineStart, headEnd);
      const mIn = RE_IN.exec(head);
      const mCr = RE_CREATED.exec(head);
      const mOut = RE_OUT.exec(head);
      if (mIn && mCr && mOut) {
        const mCa = RE_CACHE.exec(head);
        const mMod = RE_MODEL.exec(head);
        createdAt = mCr[1];
        model = normalizeModelName(mMod?.[1], "antigravity");
        inputTokens = Math.max(0, Number(mIn[1]));
        cacheReadTokens = mCa ? Math.max(0, Number(mCa[1])) : 0;
        outputTokens = Math.max(0, Number(mOut[1]));
      } else {
        try {
          const obj = JSON.parse(buf.toString("utf8", lineStart, lineEnd));
          if (obj && obj.input_tokens != null && obj.created_at) {
            createdAt = obj.created_at;
            model = normalizeModelName(obj.model, "antigravity");
            inputTokens = Math.max(0, Number(obj.input_tokens || 0));
            cacheReadTokens = Math.max(0, Number(obj.cache_read_tokens || 0));
            outputTokens = Math.max(0, Number(obj.output_tokens || 0));
          }
        } catch {
          // Malformed JSONL line — skip safely
        }
      }
    }

    idx = nextIdx;
    if (inputTokens == null || !createdAt) continue;
    const tsMs = Date.parse(createdAt);
    const day = Number.isFinite(tsMs) ? dayKeyLocal(tsMs) : null;
    if (!day) continue;
    const totalInputForCache = inputTokens + cacheReadTokens;
    const totalTokens = inputTokens + cacheReadTokens + outputTokens;
    addBucketRow(buckets, day, model, {
      totalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      totalInputForCache,
    });
    if (totalTokens > 0) {
      addHourlyRow(hourlyMap, day, new Date(tsMs).getHours(), totalTokens, 1);
      sessionTotalTokens += totalTokens;
      stepCount += 1;
      if (tsMs > maxTsMs) maxTsMs = tsMs;
      modelTotals.set(model, (modelTotals.get(model) || 0) + totalTokens);
    }
  }
  let topModel = "antigravity";
  let topModelTok = -1;
  for (const [m, t] of modelTotals) {
    if (t > topModelTok) {
      topModel = m;
      topModelTok = t;
    }
  }
  return {
    rows: [...buckets.values()],
    hourlyRows: [...hourlyMap.values()],
    summary: { totalTokens: sessionTotalTokens, stepCount, updatedAt: maxTsMs || null, model: topModel },
  };
}

export function parseAgyTranscriptBuffer(buf) {
  return parseAgyTranscriptDetailed(buf).rows;
}

function collectAgyTranscriptRows({ userDataDir, homedir, agyBrainDirs = null, nowMs, maxBytes, log }) {
  const brainDirs = [];
  if (Array.isArray(agyBrainDirs)) {
    brainDirs.push(...agyBrainDirs.filter(Boolean));
  } else {
    if (userDataDir) {
      const orcaAgy = path.join(userDataDir, "agy-sessions");
      try {
        if (fs.existsSync(orcaAgy)) {
          for (const sub of fs.readdirSync(orcaAgy)) {
            brainDirs.push(path.join(orcaAgy, sub, "brain"));
          }
        }
      } catch (err) {
        log?.(`scan orca agy-sessions failed: ${err?.message || err}`);
      }
    }
    if (homedir) {
      brainDirs.push(path.join(homedir, ".gemini", "antigravity", "brain"));
    }
  }

  const cutoffMs = nowMs - MAX_LOOKBACK_DAYS * DAY_MS;
  // Deduplicate by session <cid>, preferring newest mtimeMs / largest size
  const filesByCid = new Map();
  for (const brainDir of brainDirs) {
    try {
      if (!fs.existsSync(brainDir)) continue;
      for (const cid of fs.readdirSync(brainDir)) {
        const filePath = path.join(brainDir, cid, ".system_generated", "logs", "transcript.jsonl");
        let st;
        try {
          st = fs.statSync(filePath);
        } catch {
          continue;
        }
        if (!st.isFile() || st.size === 0 || st.size > maxBytes || st.mtimeMs < cutoffMs) continue;
        const prev = filesByCid.get(cid);
        if (!prev || st.mtimeMs > prev.mtimeMs || (st.mtimeMs === prev.mtimeMs && st.size > prev.size)) {
          filesByCid.set(cid, { cid, filePath, mtimeMs: st.mtimeMs, size: st.size });
        }
      }
    } catch (err) {
      log?.(`scan agy brain dir failed: ${err?.message || err}`);
    }
  }

  const baseDate = new Date(nowMs);
  baseDate.setHours(0, 0, 0, 0);
  const minDay14 = dayKeyLocal(baseDate.getTime() - 13 * DAY_MS);
  const todayKey = dayKeyLocal(baseDate.getTime());

  const allRows = [];
  const allHourly = [];
  const sessions = [];
  for (const { cid, filePath, mtimeMs, size } of filesByCid.values()) {
    let parsed = fileParseCache.get(filePath);
    if (!parsed || parsed.mtimeMs !== mtimeMs || parsed.size !== size || !parsed.summary) {
      try {
        const detail = parseAgyTranscriptDetailed(fs.readFileSync(filePath));
        parsed = { mtimeMs, size, ...detail };
        fileParseCache.set(filePath, parsed);
      } catch (err) {
        log?.(`parse agy transcript failed (${path.basename(filePath)}): ${err?.message || err}`);
        continue;
      }
    }
    let tokens14d = 0;
    for (const r of parsed.rows) {
      allRows.push(r);
      if (r.day >= minDay14 && r.day <= todayKey) tokens14d += r.totalTokens;
    }
    for (const h of parsed.hourlyRows) allHourly.push(h);
    if (parsed.summary.totalTokens > 0) {
      sessions.push({
        cid,
        totalTokens: parsed.summary.totalTokens,
        tokens14d,
        stepCount: parsed.summary.stepCount,
        updatedAt: parsed.summary.updatedAt || mtimeMs,
        model: parsed.summary.model,
      });
    }
  }
  return { rows: allRows, hourlyRows: allHourly, sessions };
}

/* ── Unified Multi-Engine Aggregation (180d dailyAll + 14d/7d rollups) ── */

function summarizeDays(days) {
  let totalTokens = 0, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, totalInputForCache = 0, activeDays = 0;
  for (const d of days) {
    totalTokens += d.totalTokens;
    inputTokens += d.inputTokens;
    outputTokens += d.outputTokens;
    cacheReadTokens += d.cacheReadTokens;
    cacheWriteTokens += d.cacheWriteTokens;
    totalInputForCache += d.totalInputForCache;
    if (d.totalTokens > 0) activeDays += 1;
  }
  return {
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalInputForCache,
    cacheHitRate: totalInputForCache > 0 ? round1((cacheReadTokens / totalInputForCache) * 100) : null,
    activeDays,
    avgDailyTokens: activeDays > 0 ? Math.round(totalTokens / activeDays) : 0,
  };
}

function finalizeModels(modelMap, totalDenom) {
  const denom = Math.max(1, totalDenom);
  return [...modelMap.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 8)
    .map((m) => ({
      model: m.model,
      engine: m.engine,
      totalTokens: m.totalTokens,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cacheReadTokens: m.cacheReadTokens,
      cacheHitRate: m.totalInputForCache > 0 ? round1((m.cacheReadTokens / m.totalInputForCache) * 100) : null,
      sharePct: round1((m.totalTokens / denom) * 100),
    }));
}

export function aggregateLocalDailyUsage(engineRowsMap, { nowMs = Date.now() } = {}) {
  const baseDate = new Date(nowMs);
  baseDate.setHours(0, 0, 0, 0);
  const minDay180 = dayKeyLocal(baseDate.getTime() - (MAX_LOOKBACK_DAYS - 1) * DAY_MS);
  const todayKey = dayKeyLocal(baseDate.getTime());

  const daily14d = buildLastNDays(nowMs, 14);
  const dayMap14 = new Map(daily14d.map((d) => [d.key, d]));
  const last7Keys = new Set(daily14d.slice(-7).map((d) => d.key));
  const allDayMap = new Map();
  const modelMap14 = new Map();
  const modelMap7 = new Map();
  const engineMap = new Map();
  const sourceSet = new Set();
  let matchedRows180 = 0;

  const addModel = (map, engine, r) => {
    const key = `${engine}|${r.model}`;
    const row = map.get(key) || { model: r.model, engine, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalInputForCache: 0 };
    row.totalTokens += r.totalTokens;
    row.inputTokens += r.inputTokens;
    row.outputTokens += r.outputTokens;
    row.cacheReadTokens += r.cacheReadTokens;
    row.cacheWriteTokens += r.cacheWriteTokens;
    row.totalInputForCache += r.totalInputForCache;
    map.set(key, row);
  };

  for (const [engine, rows] of Object.entries(engineRowsMap || {})) {
    if (!Array.isArray(rows)) continue;
    for (const rawRow of rows) {
      const r = rawRow?.totalInputForCache != null && rawRow?.totalTokens != null
        ? rawRow
        : parseDailyAggregateRow(rawRow);
      if (!r || r.totalTokens <= 0) continue;
      if (r.day < minDay180 || r.day > todayKey) continue;

      matchedRows180 += 1;
      sourceSet.add(engine);

      // 180-day full detail map (only days with > 0 tokens)
      let dAll = allDayMap.get(r.day);
      if (!dAll) {
        dAll = {
          day: r.day,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalInputForCache: 0,
          byEngine: {},
          _models: new Map(),
        };
        allDayMap.set(r.day, dAll);
      }
      dAll.totalTokens += r.totalTokens;
      dAll.inputTokens += r.inputTokens;
      dAll.outputTokens += r.outputTokens;
      dAll.cacheReadTokens += r.cacheReadTokens;
      dAll.cacheWriteTokens += r.cacheWriteTokens;
      dAll.totalInputForCache += r.totalInputForCache;
      dAll.byEngine[engine] = (dAll.byEngine[engine] || 0) + r.totalTokens;
      addModel(dAll._models, engine, r);

      // 14-day & 7-day fast rollups
      const daySlot14 = dayMap14.get(r.day);
      if (daySlot14) {
        daySlot14.totalTokens += r.totalTokens;
        daySlot14.inputTokens += r.inputTokens;
        daySlot14.outputTokens += r.outputTokens;
        daySlot14.cacheReadTokens += r.cacheReadTokens;
        daySlot14.cacheWriteTokens += r.cacheWriteTokens;
        daySlot14.totalInputForCache += r.totalInputForCache;
        daySlot14.byEngine[engine] = (daySlot14.byEngine[engine] || 0) + r.totalTokens;
        addModel(modelMap14, engine, r);
        if (last7Keys.has(r.day)) addModel(modelMap7, engine, r);

        const eRow = engineMap.get(engine) || { agent: engine, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalInputForCache: 0 };
        eRow.totalTokens += r.totalTokens;
        eRow.inputTokens += r.inputTokens;
        eRow.outputTokens += r.outputTokens;
        eRow.cacheReadTokens += r.cacheReadTokens;
        eRow.cacheWriteTokens += r.cacheWriteTokens;
        eRow.totalInputForCache += r.totalInputForCache;
        engineMap.set(engine, eRow);
      }
    }
  }

  const dailyAll = [...allDayMap.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((d) => ({
      day: d.day,
      totalTokens: d.totalTokens,
      cacheReadTokens: d.cacheReadTokens,
      totalInputForCache: d.totalInputForCache,
      byEngine: d.byEngine,
      // Compact tuple [engine, model, totalTokens, cacheReadTokens, totalInputForCache] keeps 180d payload ~25-35 KB
      byModel: [...d._models.values()]
        .sort((a, b) => b.totalTokens - a.totalTokens)
        .map((m) => [m.engine, m.model, m.totalTokens, m.cacheReadTokens, m.totalInputForCache]),
    }));

  const daily7d = daily14d.slice(-7);
  const totals14d = summarizeDays(daily14d);
  const totals7d = summarizeDays(daily7d);
  const byEngine = [...engineMap.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((e) => ({ ...e, cacheHitRate: e.totalInputForCache > 0 ? round1((e.cacheReadTokens / e.totalInputForCache) * 100) : null }));

  const sources = [...sourceSet];
  return {
    hasLocalData: matchedRows180 > 0,
    excludesAntigravity: !sourceSet.has("antigravity"),
    sources,
    minDay: dailyAll.length ? dailyAll[0].day : minDay180,
    maxDay: dailyAll.length ? dailyAll[dailyAll.length - 1].day : todayKey,
    dailyAll,
    daily14d,
    daily7d,
    totals14d,
    totals7d,
    byModel: finalizeModels(modelMap14, totals14d.totalTokens),
    byModel7d: finalizeModels(modelMap7, totals7d.totalTokens),
    byEngine,
  };
}

export function queryDailyUsageRange(localUsage, { startDay, endDay, engineFilter = "all" } = {}) {
  let s = String(startDay || "").trim();
  let e = String(endDay || "").trim();
  let swapped = false;
  if (s && e && s > e) {
    [s, e] = [e, s];
    swapped = true;
  }
  const eng = String(engineFilter || "all").toLowerCase();
  const byDay = new Map((localUsage?.dailyAll || []).map((d) => [d.day, d]));

  const days = [];
  const startMs = Date.parse(`${s}T00:00:00`);
  const endMs = Date.parse(`${e}T00:00:00`);
  const modelMap = new Map();
  const engineTotals = new Map();

  if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
    const spanDays = Math.min(MAX_LOOKBACK_DAYS, Math.max(0, Math.round((endMs - startMs) / DAY_MS)) + 1);
    for (let i = 0; i < spanDays; i++) {
      const key = dayKeyLocal(startMs + i * DAY_MS);
      const src = byDay.get(key);
      const slot = {
        key,
        label: key.slice(5),
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalInputForCache: 0,
        byEngine: {},
      };
      if (src) {
        for (const rawM of src.byModel || []) {
          const m = Array.isArray(rawM)
            ? { engine: rawM[0], model: rawM[1], totalTokens: rawM[2], cacheReadTokens: rawM[3], totalInputForCache: rawM[4] }
            : rawM;
          if (eng !== "all" && String(m.engine || "").toLowerCase() !== eng) continue;
          slot.totalTokens += m.totalTokens;
          slot.inputTokens += m.inputTokens || 0;
          slot.outputTokens += m.outputTokens || 0;
          slot.cacheReadTokens += m.cacheReadTokens;
          slot.cacheWriteTokens += m.cacheWriteTokens || 0;
          slot.totalInputForCache += m.totalInputForCache;
          slot.byEngine[m.engine] = (slot.byEngine[m.engine] || 0) + m.totalTokens;
          engineTotals.set(m.engine, (engineTotals.get(m.engine) || 0) + m.totalTokens);

          const mk = `${m.engine}|${m.model}`;
          const prev = modelMap.get(mk) || { model: m.model, engine: m.engine, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalInputForCache: 0 };
          prev.totalTokens += m.totalTokens;
          prev.inputTokens += m.inputTokens || 0;
          prev.outputTokens += m.outputTokens || 0;
          prev.cacheReadTokens += m.cacheReadTokens;
          prev.totalInputForCache += m.totalInputForCache;
          modelMap.set(mk, prev);
        }
      }
      days.push(slot);
    }
  }

  const totals = summarizeDays(days);
  const engines = [...engineTotals.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  return {
    startDay: s,
    endDay: e,
    swapped,
    days,
    totals,
    byModel: finalizeModels(modelMap, totals.totalTokens),
    engines,
  };
}

export function queryLastNDaysUsage(localUsage, { days = 14, nowMs = Date.now(), engineFilter = "all" } = {}) {
  const n = Math.min(MAX_LOOKBACK_DAYS, Math.max(1, Math.round(Number(days) || 14)));
  const base = new Date(nowMs);
  base.setHours(0, 0, 0, 0);
  const endDay = dayKeyLocal(base.getTime());
  const startDay = dayKeyLocal(base.getTime() - (n - 1) * DAY_MS);
  return { ...queryDailyUsageRange(localUsage, { startDay, endDay, engineFilter }), requestedDays: n };
}

function buildHourly24FromEngineRows(hourlyByEngine, nowMs) {
  const base = new Date(nowMs);
  base.setHours(0, 0, 0, 0);
  const minDay14 = dayKeyLocal(base.getTime() - 13 * DAY_MS);
  const todayKey = dayKeyLocal(base.getTime());
  const hourly24 = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    tokens: 0,
    messages: 0,
    sessions: 0,
    byEngine: {},
  }));
  for (const [engine, rows] of Object.entries(hourlyByEngine || {})) {
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      if (!r || r.tokens <= 0 || r.hour < 0 || r.hour > 23) continue;
      if (r.day < minDay14 || r.day > todayKey) continue;
      hourly24[r.hour].tokens += r.tokens;
      hourly24[r.hour].messages += r.messages || 0;
      hourly24[r.hour].byEngine[engine] = (hourly24[r.hour].byEngine[engine] || 0) + r.tokens;
    }
  }
  return hourly24;
}

function summarizeWorktreeTotals14d(worktreeRows, nowMs) {
  const base = new Date(nowMs);
  base.setHours(0, 0, 0, 0);
  const minDay14 = dayKeyLocal(base.getTime() - 13 * DAY_MS);
  const todayKey = dayKeyLocal(base.getTime());
  const byWs = new Map();
  for (const r of worktreeRows || []) {
    if (!r || !r.worktreeId || r.totalTokens <= 0) continue;
    if (r.day < minDay14 || r.day > todayKey) continue;
    byWs.set(r.worktreeId, (byWs.get(r.worktreeId) || 0) + r.totalTokens);
  }
  return [...byWs.entries()].map(([worktreeId, tokens]) => ({ worktreeId, tokens }));
}

export function collectLocalTokenUsage({
  nowMs = Date.now(),
  userDataDir = null,
  homedir = undefined,
  agyBrainDirs = null,
  piSessionsDir = null,
  claudeProjectsDir = null,
  codexSessionsDir = null,
  maxBytes = DEFAULT_MAX_USAGE_BYTES,
  log = null,
} = {}) {
  const isolatedTestMode = Boolean(userDataDir) && homedir === undefined;
  const effectiveHome = isolatedTestMode ? null : (homedir ?? os.homedir());
  const dir = resolveOrcaUserDataDir({ userDataDir, homedir: effectiveHome || os.homedir() });
  const engineRowsMap = {};
  const usageFileState = {
    claude: { exists: false, lastScanCompletedAt: null, worktreeRows: [] },
    codex: { exists: false, lastScanCompletedAt: null, worktreeRows: [] },
  };

  if (dir) {
    for (const spec of LOCAL_USAGE_FILES) {
      const filePath = path.join(dir, spec.filename);
      try {
        if (!fs.existsSync(filePath)) continue;
        const st = fs.statSync(filePath);
        if (!st.isFile() || st.size > maxBytes) {
          if (st.size > maxBytes) log?.(`skipping ${spec.filename}: exceeds ${maxBytes} bytes`);
          continue;
        }
        let parsedCache = fileParseCache.get(filePath);
        if (!parsedCache || parsedCache.mtimeMs !== st.mtimeMs || parsedCache.size !== st.size || !("lastScanCompletedAt" in parsedCache)) {
          const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
          const buckets = new Map();
          const wsBuckets = new Map();
          if (Array.isArray(parsed?.dailyAggregates)) {
            for (const rawRow of parsed.dailyAggregates) {
              const r = parseDailyAggregateRow(rawRow);
              if (!r) continue;
              addBucketRow(buckets, r.day, r.model, r);
              const wtId = rawRow?.worktreeId ? String(rawRow.worktreeId).trim() : "";
              if (wtId && r.totalTokens > 0) {
                const wk = `${r.day}|${wtId}`;
                const prev = wsBuckets.get(wk);
                if (prev) prev.totalTokens += r.totalTokens;
                else wsBuckets.set(wk, { day: r.day, worktreeId: wtId, totalTokens: r.totalTokens });
              }
            }
          }
          const rawScanTs = Number(parsed?.scanState?.lastScanCompletedAt);
          parsedCache = {
            mtimeMs: st.mtimeMs,
            size: st.size,
            rows: [...buckets.values()],
            lastScanCompletedAt: Number.isFinite(rawScanTs) && rawScanTs > 0 ? rawScanTs : null,
            worktreeRows: [...wsBuckets.values()],
          };
          fileParseCache.set(filePath, parsedCache);
        }
        if (parsedCache.rows.length > 0) engineRowsMap[spec.engine] = [...parsedCache.rows];
        if (usageFileState[spec.engine]) {
          usageFileState[spec.engine] = {
            exists: true,
            lastScanCompletedAt: parsedCache.lastScanCompletedAt,
            worktreeRows: parsedCache.worktreeRows,
          };
        }
      } catch (err) {
        log?.(`collectLocalTokenUsage(${spec.filename}) skipped: ${err?.message || err}`);
      }
    }
  }

  // Real-time incremental delta补扫 for Claude & Codex (eliminates 1~2h Orca scan lag)
  const claudeDelta = collectClaudeDeltaUsage({
    homedir: effectiveHome,
    claudeProjectsDir,
    lastScanCompletedAt: usageFileState.claude.lastScanCompletedAt,
    usageFileExists: usageFileState.claude.exists,
    nowMs,
    log,
  });
  if (claudeDelta.rows.length > 0) {
    engineRowsMap.claude = [...(engineRowsMap.claude || []), ...claudeDelta.rows];
  }

  const codexDelta = collectCodexDeltaUsage({
    homedir: effectiveHome,
    codexSessionsDir,
    lastScanCompletedAt: usageFileState.codex.lastScanCompletedAt,
    usageFileExists: usageFileState.codex.exists,
    nowMs,
    log,
  });
  if (codexDelta.rows.length > 0) {
    engineRowsMap.codex = [...(engineRowsMap.codex || []), ...codexDelta.rows];
  }

  const agy = collectAgyTranscriptRows({ userDataDir: dir, homedir: effectiveHome, agyBrainDirs, nowMs, maxBytes, log });
  if (agy.rows.length > 0) engineRowsMap.antigravity = agy.rows;

  const pi = collectPiSessionRows({ homedir: effectiveHome, piSessionsDir, nowMs, maxBytes, log });
  if (pi.rows.length > 0) engineRowsMap.pi = pi.rows;

  const aggregated = aggregateLocalDailyUsage(engineRowsMap, { nowMs });
  const hourly24 = buildHourly24FromEngineRows(
    {
      antigravity: agy.hourlyRows,
      pi: pi.hourlyRows,
      claude: claudeDelta.hourlyRows,
      codex: codexDelta.hourlyRows,
    },
    nowMs
  );

  return {
    ...aggregated,
    hourly24,
    deltaInfo: {
      claudeLastScanAt: usageFileState.claude.lastScanCompletedAt,
      codexLastScanAt: usageFileState.codex.lastScanCompletedAt,
      claudeDeltaTokens: claudeDelta.deltaTokens,
      codexDeltaTokens: codexDelta.deltaTokens,
      claudeFullScan: claudeDelta.fullScan,
      codexFullScan: codexDelta.fullScan,
    },
    _attribution: {
      agySessions: agy.sessions,
      worktreeTotals14d: {
        claude: summarizeWorktreeTotals14d(usageFileState.claude.worktreeRows, nowMs),
        codex: summarizeWorktreeTotals14d(usageFileState.codex.worktreeRows, nowMs),
      },
    },
  };
}
