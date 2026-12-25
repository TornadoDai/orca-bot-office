import fs from "node:fs";
import path from "node:path";

const DAY_MS = 86_400_000;
const MAX_LOOKBACK_DAYS = 180;
const LOOKBACK_FALLBACK_DAYS = 14;
const TAIL_CHUNK_BYTES = 4 * 1024 * 1024;
const TAIL_SAFETY_MS = 5 * 60_000;
const MAX_FULL_STREAM_BYTES = 512 * 1024 * 1024;

const USAGE_NEEDLE = Buffer.from('"usage"');
const TURN_CONTEXT_NEEDLE = Buffer.from('"turn_context"');
const TOKEN_COUNT_NEEDLE = Buffer.from('"token_count"');
const RE_TIMESTAMP = /"timestamp"\s*:\s*"([^"]+)"/;

// Incremental per-file cache: filePath -> { mtimeMs, size, coveredFromMs, items }
// Only stores aggregated/numeric token counters and timestamps — never conversation text or credentials.
const deltaFileCache = new Map();
const piFileCache = new Map();

export function clearTokenDeltaCache() {
  deltaFileCache.clear();
  piFileCache.clear();
}

export function getTokenDeltaCacheStats() {
  return { deltaFiles: deltaFileCache.size, piFiles: piFileCache.size };
}

function dayKeyLocal(tsMs) {
  const d = new Date(Number(tsMs));
  if (!Number.isFinite(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function normalizeModelName(rawModel, fallback = "unknown") {
  const s = String(rawModel || "").trim();
  if (!s) return fallback;
  return s.replace(/^(?:claude|openai|codex|anthropic|muse|antigravity|pi)\//i, "") || fallback;
}

function walkJsonlFiles(baseDir, maxDepth = 4, minDatePrefix = null) {
  const out = [];
  if (!baseDir) return out;
  const minY = minDatePrefix ? minDatePrefix.slice(0, 4) : null;
  const minYM = minDatePrefix ? minDatePrefix.slice(0, 7) : null;
  const walk = (dir, depth, dateParts) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const fp = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        // Fast date-tree pruning for ~/.codex/sessions/YYYY/MM/DD
        if (minDatePrefix) {
          if (depth === 0 && /^\d{4}$/.test(ent.name)) {
            if (ent.name < minY) continue;
            walk(fp, depth + 1, [ent.name]);
            continue;
          }
          if (depth === 1 && dateParts.length === 1 && /^\d{2}$/.test(ent.name)) {
            if (`${dateParts[0]}-${ent.name}` < minYM) continue;
            walk(fp, depth + 1, [dateParts[0], ent.name]);
            continue;
          }
          if (depth === 2 && dateParts.length === 2 && /^\d{2}$/.test(ent.name)) {
            if (`${dateParts[0]}-${dateParts[1]}-${ent.name}` < minDatePrefix) continue;
            walk(fp, depth + 1, [...dateParts, ent.name]);
            continue;
          }
        }
        walk(fp, depth + 1, []);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = fs.statSync(fp);
          if (st.isFile() && st.size > 0) out.push({ filePath: fp, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // File may have been removed concurrently
        }
      }
    }
  };
  walk(baseDir, 0, []);
  return out;
}

function extractFirstTimestampMs(buf, startOffset = 0) {
  const sampleEnd = Math.min(buf.length, startOffset + 32768);
  const m = RE_TIMESTAMP.exec(buf.toString("utf8", startOffset, sampleEnd));
  if (!m) return NaN;
  return Date.parse(m[1]);
}

function readInitialCodexModel(fd, fileSize) {
  const headLen = Math.min(fileSize, 65536);
  if (headLen <= 0) return "codex";
  const headBuf = Buffer.allocUnsafe(headLen);
  fs.readSync(fd, headBuf, 0, headLen, 0);
  let pos = 0;
  let model = "codex";
  while (pos < headBuf.length) {
    let nl = headBuf.indexOf(10, pos);
    if (nl === -1) nl = headBuf.length;
    if (headBuf.subarray(pos, nl).includes(TURN_CONTEXT_NEEDLE)) {
      try {
        const obj = JSON.parse(headBuf.toString("utf8", pos, nl));
        const m = obj?.payload?.model || obj?.model;
        if (m) model = normalizeModelName(m, "codex");
      } catch {
        // Ignore truncated last line of head sample
      }
    }
    pos = nl + 1;
  }
  return model;
}

function readTailBuffer(filePath, fileSize, afterMs, { needInitialCodexModel = false } = {}) {
  const fd = fs.openSync(filePath, "r");
  try {
    const initialModel = needInitialCodexModel ? readInitialCodexModel(fd, fileSize) : "codex";
    const targetMs = afterMs - TAIL_SAFETY_MS;
    const chunks = [];
    let endPos = fileSize;
    let reachedStart = false;
    let totalRead = 0;

    while (endPos > 0 && totalRead < MAX_FULL_STREAM_BYTES) {
      const readLen = Math.min(TAIL_CHUNK_BYTES, endPos);
      const startPos = endPos - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, startPos);
      const slice = bytesRead === readLen ? buf : buf.subarray(0, bytesRead);
      chunks.push(slice);
      totalRead += bytesRead;
      endPos = startPos;

      if (startPos === 0) {
        reachedStart = true;
        break;
      }
      const firstNl = slice.indexOf(10);
      const sampleStart = firstNl === -1 ? 0 : firstNl + 1;
      const firstTs = extractFirstTimestampMs(slice, sampleStart);
      if (Number.isFinite(firstTs) && firstTs < targetMs) break;
    }

    chunks.reverse();
    let combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    if (!reachedStart) {
      const firstNl = combined.indexOf(10);
      if (firstNl !== -1) combined = combined.subarray(firstNl + 1);
    }
    return {
      buf: combined,
      coveredFromMs: reachedStart ? 0 : targetMs,
      initialModel,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/* ── Claude JSONL Real-Time Delta Parser (Strict message.id deduplication) ── */

export function parseClaudeJsonlBuffer(buf, { afterMs = 0 } = {}) {
  const byMsg = new Map();
  let idx = 0;
  while ((idx = buf.indexOf(USAGE_NEEDLE, idx)) !== -1) {
    if (idx > 0 && buf[idx - 1] === 92) {
      idx += USAGE_NEEDLE.length;
      continue;
    }
    let lineStart = buf.lastIndexOf(10, idx);
    lineStart = lineStart === -1 ? 0 : lineStart + 1;
    let lineEnd = buf.indexOf(10, idx);
    if (lineEnd === -1) lineEnd = buf.length;
    idx = lineEnd + 1;

    let obj;
    try {
      obj = JSON.parse(buf.toString("utf8", lineStart, lineEnd));
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const usage = obj.message?.usage || obj.usage;
    if (!usage || typeof usage !== "object") continue;

    const rawTs = obj.timestamp ?? obj.message?.timestamp;
    const tsMs = typeof rawTs === "number" ? rawTs : Date.parse(String(rawTs || ""));
    if (!Number.isFinite(tsMs)) continue;

    const inputTokens = Math.max(0, Number(usage.input_tokens ?? usage.inputTokens ?? 0));
    const outputTokens = Math.max(0, Number(usage.output_tokens ?? usage.outputTokens ?? 0));
    const cacheReadTokens = Math.max(
      0,
      Number(usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.cacheReadTokens ?? 0)
    );
    const cacheWriteTokens = Math.max(
      0,
      Number(usage.cache_creation_input_tokens ?? usage.cache_write_tokens ?? usage.cacheWriteTokens ?? 0)
    );
    const totalInputForCache = inputTokens + cacheReadTokens + cacheWriteTokens;
    const totalTokens = totalInputForCache + outputTokens;
    if (totalTokens <= 0) continue;

    const model = normalizeModelName(obj.message?.model || obj.model, "claude");
    const dedupKey = obj.message?.id || obj.requestId || `line:${lineStart}`;
    const prev = byMsg.get(dedupKey);
    if (!prev) {
      byMsg.set(dedupKey, {
        tsMs,
        model,
        totalTokens,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalInputForCache,
      });
    } else {
      const nextTs = Math.max(prev.tsMs, tsMs);
      const takeCur =
        totalTokens > prev.totalTokens ||
        (totalTokens === prev.totalTokens && (outputTokens > prev.outputTokens || tsMs >= prev.tsMs));
      if (takeCur) {
        byMsg.set(dedupKey, {
          tsMs: nextTs,
          model: model !== "claude" ? model : prev.model,
          totalTokens,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          totalInputForCache,
        });
      } else {
        prev.tsMs = nextTs;
      }
    }
  }

  const out = [];
  for (const m of byMsg.values()) {
    if (afterMs > 0 && m.tsMs <= afterMs) continue;
    const day = dayKeyLocal(m.tsMs);
    if (!day) continue;
    const hour = new Date(m.tsMs).getHours();
    out.push({ ...m, day, hour });
  }
  return out;
}

/* ── Codex JSONL Real-Time Delta Parser (turn_context + event_msg token_count) ── */

export function parseCodexJsonlBuffer(buf, { afterMs = 0, initialModel = "codex" } = {}) {
  const out = [];
  let currentModel = normalizeModelName(initialModel, "codex");
  let prevTotalSig = null;
  let pos = 0;

  while (pos < buf.length) {
    let lineEnd = buf.indexOf(10, pos);
    if (lineEnd === -1) lineEnd = buf.length;
    const slice = buf.subarray(pos, lineEnd);
    pos = lineEnd + 1;
    if (slice.length < 12) continue;

    const hasTurn = slice.includes(TURN_CONTEXT_NEEDLE);
    const hasTok = !hasTurn && slice.includes(TOKEN_COUNT_NEEDLE);
    if (!hasTurn && !hasTok) continue;

    let obj;
    try {
      obj = JSON.parse(slice.toString("utf8"));
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;

    if (obj.type === "turn_context") {
      const m = obj.payload?.model || obj.model;
      if (m) currentModel = normalizeModelName(m, "codex");
      continue;
    }

    if (obj.type !== "event_msg" || obj.payload?.type !== "token_count") continue;
    const info = obj.payload?.info;
    const last = info?.last_token_usage;
    if (!last || typeof last !== "object") continue;

    // Skip repeated status ticks emitting the exact same cumulative total_token_usage
    const tot = info?.total_token_usage;
    if (tot && typeof tot === "object") {
      const sig = `${tot.total_tokens ?? ""}|${tot.input_tokens ?? ""}|${tot.output_tokens ?? ""}|${tot.cached_input_tokens ?? ""}`;
      if (sig === prevTotalSig) continue;
      prevTotalSig = sig;
    }

    const rawTs = obj.timestamp;
    const tsMs = typeof rawTs === "number" ? rawTs : Date.parse(String(rawTs || ""));
    if (!Number.isFinite(tsMs)) continue;
    if (afterMs > 0 && tsMs <= afterMs) continue;

    const rawInput = Math.max(0, Number(last.input_tokens || 0));
    const cacheReadTokens = Math.max(0, Number(last.cached_input_tokens || 0));
    const cacheWriteTokens = Math.max(0, Number(last.cache_write_input_tokens || 0));
    const outputTokens = Math.max(0, Number(last.output_tokens || 0));
    const reasoningTokens = Math.max(0, Number(last.reasoning_output_tokens || 0));
    const totalInputForCache = Math.max(rawInput, cacheReadTokens);
    const inputTokens = Math.max(0, totalInputForCache - cacheReadTokens);
    const rawTot = Number(last.total_tokens);
    const totalTokens =
      Number.isFinite(rawTot) && rawTot > 0
        ? rawTot
        : totalInputForCache + cacheWriteTokens + outputTokens + reasoningTokens;
    if (totalTokens <= 0) continue;

    const day = dayKeyLocal(tsMs);
    if (!day) continue;
    const hour = new Date(tsMs).getHours();
    out.push({
      tsMs,
      day,
      hour,
      model: currentModel,
      totalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalInputForCache,
    });
  }
  return out;
}

function aggregateItemsToBuckets(items, { afterMs = 0 } = {}) {
  const dayModelMap = new Map();
  const dayHourMap = new Map();
  let deltaTokens = 0;

  for (const it of items) {
    if (afterMs > 0 && it.tsMs <= afterMs) continue;
    deltaTokens += it.totalTokens;

    const dk = `${it.day}|${it.model}`;
    let dSlot = dayModelMap.get(dk);
    if (!dSlot) {
      dSlot = {
        day: it.day,
        model: it.model,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalInputForCache: 0,
      };
      dayModelMap.set(dk, dSlot);
    }
    dSlot.totalTokens += it.totalTokens;
    dSlot.inputTokens += it.inputTokens;
    dSlot.outputTokens += it.outputTokens;
    dSlot.cacheReadTokens += it.cacheReadTokens;
    dSlot.cacheWriteTokens += it.cacheWriteTokens;
    dSlot.totalInputForCache += it.totalInputForCache;

    if (it.hour >= 0 && it.hour < 24) {
      const hk = `${it.day}|${it.hour}`;
      let hSlot = dayHourMap.get(hk);
      if (!hSlot) {
        hSlot = { day: it.day, hour: it.hour, tokens: 0, messages: 0 };
        dayHourMap.set(hk, hSlot);
      }
      hSlot.tokens += it.totalTokens;
      hSlot.messages += 1;
    }
  }

  return {
    rows: [...dayModelMap.values()],
    hourlyRows: [...dayHourMap.values()],
    deltaTokens,
  };
}

function parseJsonlFileCached(fileInfo, afterMs, engine, log) {
  const { filePath, mtimeMs, size } = fileInfo;
  const cached = deltaFileCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size && cached.coveredFromMs <= afterMs) {
    return cached.items;
  }

  try {
    let buf;
    let coveredFromMs = 0;
    let initialModel = "codex";

    if (afterMs > 0 && size > TAIL_CHUNK_BYTES) {
      const tail = readTailBuffer(filePath, size, afterMs, { needInitialCodexModel: engine === "codex" });
      buf = tail.buf;
      coveredFromMs = tail.coveredFromMs;
      initialModel = tail.initialModel;
    } else if (size > MAX_FULL_STREAM_BYTES) {
      log?.(`skipping oversized ${engine} jsonl (${path.basename(filePath)})`);
      return [];
    } else {
      buf = fs.readFileSync(filePath);
    }

    const items =
      engine === "claude"
        ? parseClaudeJsonlBuffer(buf, { afterMs: coveredFromMs })
        : parseCodexJsonlBuffer(buf, { afterMs: coveredFromMs, initialModel });

    deltaFileCache.set(filePath, { mtimeMs, size, coveredFromMs, items });
    return items;
  } catch (err) {
    log?.(`parse ${engine} delta failed (${path.basename(filePath)}): ${err?.message || err}`);
    return [];
  }
}

export function collectClaudeDeltaUsage({
  homedir = null,
  claudeProjectsDir = null,
  lastScanCompletedAt = null,
  usageFileExists = true,
  nowMs = Date.now(),
  log = null,
} = {}) {
  const baseDir = claudeProjectsDir || (homedir ? path.join(homedir, ".claude", "projects") : null);
  if (!baseDir) return { rows: [], hourlyRows: [], deltaTokens: 0, fullScan: false };

  const hasValidCursor = Number.isFinite(lastScanCompletedAt) && lastScanCompletedAt > 0;
  if (usageFileExists && !hasValidCursor) {
    return { rows: [], hourlyRows: [], deltaTokens: 0, fullScan: false };
  }

  const fullScan = !usageFileExists;
  const afterMs = fullScan ? 0 : lastScanCompletedAt;
  const mtimeCutoff = fullScan ? nowMs - LOOKBACK_FALLBACK_DAYS * DAY_MS : lastScanCompletedAt - 60_000;
  const files = walkJsonlFiles(baseDir, 4).filter((f) => f.mtimeMs >= mtimeCutoff);

  const allItems = [];
  for (const f of files) {
    const items = parseJsonlFileCached(f, afterMs, "claude", log);
    for (const it of items) allItems.push(it);
  }
  return { ...aggregateItemsToBuckets(allItems, { afterMs }), fullScan };
}

export function collectCodexDeltaUsage({
  homedir = null,
  codexSessionsDir = null,
  lastScanCompletedAt = null,
  usageFileExists = true,
  nowMs = Date.now(),
  log = null,
} = {}) {
  const baseDir = codexSessionsDir || (homedir ? path.join(homedir, ".codex", "sessions") : null);
  if (!baseDir) return { rows: [], hourlyRows: [], deltaTokens: 0, fullScan: false };

  const hasValidCursor = Number.isFinite(lastScanCompletedAt) && lastScanCompletedAt > 0;
  if (usageFileExists && !hasValidCursor) {
    return { rows: [], hourlyRows: [], deltaTokens: 0, fullScan: false };
  }

  const fullScan = !usageFileExists;
  const afterMs = fullScan ? 0 : lastScanCompletedAt;
  const mtimeCutoff = fullScan ? nowMs - LOOKBACK_FALLBACK_DAYS * DAY_MS : lastScanCompletedAt - 60_000;
  const minDatePrefix = dayKeyLocal(mtimeCutoff - 2 * DAY_MS);
  const files = walkJsonlFiles(baseDir, 5, minDatePrefix).filter((f) => f.mtimeMs >= mtimeCutoff);

  const allItems = [];
  for (const f of files) {
    const items = parseJsonlFileCached(f, afterMs, "codex", log);
    for (const it of items) allItems.push(it);
  }
  return { ...aggregateItemsToBuckets(allItems, { afterMs }), fullScan };
}

// ── Pi ~/.pi/agent/sessions/*/*.jsonl Parser ──

export function parsePiSessionDetailed(buf) {
  const buckets = new Map();
  const hourlyMap = new Map();
  let idx = 0;
  while ((idx = buf.indexOf(USAGE_NEEDLE, idx)) !== -1) {
    if (idx > 0 && buf[idx - 1] === 92) {
      idx += USAGE_NEEDLE.length;
      continue;
    }
    let lineStart = buf.lastIndexOf(10, idx);
    lineStart = lineStart === -1 ? 0 : lineStart + 1;
    let lineEnd = buf.indexOf(10, idx);
    if (lineEnd === -1) lineEnd = buf.length;
    idx = lineEnd + 1;

    let obj;
    try {
      obj = JSON.parse(buf.toString("utf8", lineStart, lineEnd));
    } catch {
      continue;
    }
    if (!obj || obj.type !== "message") continue;
    const usage = obj.message?.usage || obj.usage;
    if (!usage || typeof usage !== "object") continue;

    const rawTs = obj.timestamp ?? obj.message?.timestamp;
    const tsMs = typeof rawTs === "number" ? rawTs : Date.parse(String(rawTs || ""));
    const day = Number.isFinite(tsMs) ? dayKeyLocal(tsMs) : null;
    if (!day) continue;

    const inputTokens = Math.max(0, Number(usage.input || 0));
    const outputTokens = Math.max(0, Number(usage.output || 0));
    const cacheReadTokens = Math.max(0, Number(usage.cacheRead || 0));
    const cacheWriteTokens = Math.max(0, Number(usage.cacheWrite || 0));
    const reasoning = Math.max(0, Number(usage.reasoning || 0));
    const rawTot = Number(usage.totalTokens);
    const totalTokens =
      Number.isFinite(rawTot) && rawTot > 0
        ? rawTot
        : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoning;
    if (totalTokens <= 0) continue;

    const totalInputForCache = inputTokens + cacheReadTokens + cacheWriteTokens;
    const model = normalizeModelName(obj.message?.model || obj.model, "pi");
    const bk = `${day}|${model}`;
    let slot = buckets.get(bk);
    if (!slot) {
      slot = { day, model, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalInputForCache: 0 };
      buckets.set(bk, slot);
    }
    slot.totalTokens += totalTokens;
    slot.inputTokens += inputTokens;
    slot.outputTokens += outputTokens;
    slot.cacheReadTokens += cacheReadTokens;
    slot.cacheWriteTokens += cacheWriteTokens;
    slot.totalInputForCache += totalInputForCache;

    const hr = new Date(tsMs).getHours();
    if (hr >= 0 && hr < 24) {
      const hk = `${day}|${hr}`;
      let hSlot = hourlyMap.get(hk);
      if (!hSlot) {
        hSlot = { day, hour: hr, tokens: 0, messages: 0 };
        hourlyMap.set(hk, hSlot);
      }
      hSlot.tokens += totalTokens;
      hSlot.messages += 1;
    }
  }
  return { rows: [...buckets.values()], hourlyRows: [...hourlyMap.values()] };
}

export function parsePiSessionBuffer(buf) {
  return parsePiSessionDetailed(buf).rows;
}

export function collectPiSessionRows({ homedir, piSessionsDir = null, nowMs, maxBytes, log }) {
  const baseDir = piSessionsDir || (homedir ? path.join(homedir, ".pi", "agent", "sessions") : null);
  if (!baseDir) return { rows: [], hourlyRows: [] };
  const cutoffMs = nowMs - MAX_LOOKBACK_DAYS * DAY_MS;
  const allRows = [];
  const allHourly = [];

  let subDirs = [];
  try {
    if (!fs.existsSync(baseDir)) return { rows: [], hourlyRows: [] };
    subDirs = fs.readdirSync(baseDir);
  } catch (err) {
    log?.(`scan pi sessions failed: ${err?.message || err}`);
    return { rows: [], hourlyRows: [] };
  }

  for (const sub of subDirs) {
    const subPath = path.join(baseDir, sub);
    let stSub;
    try {
      stSub = fs.statSync(subPath);
    } catch {
      continue;
    }
    const files = stSub.isDirectory()
      ? fs.readdirSync(subPath).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(subPath, f))
      : sub.endsWith(".jsonl")
        ? [subPath]
        : [];

    for (const filePath of files) {
      let st;
      try {
        st = fs.statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > maxBytes || st.mtimeMs < cutoffMs) continue;
      let parsed = piFileCache.get(filePath);
      if (!parsed || parsed.mtimeMs !== st.mtimeMs || parsed.size !== st.size) {
        try {
          const detail = parsePiSessionDetailed(fs.readFileSync(filePath));
          parsed = { mtimeMs: st.mtimeMs, size: st.size, ...detail };
          piFileCache.set(filePath, parsed);
        } catch (err) {
          log?.(`parse pi session failed (${path.basename(filePath)}): ${err?.message || err}`);
          continue;
        }
      }
      for (const r of parsed.rows) allRows.push(r);
      for (const h of parsed.hourlyRows) allHourly.push(h);
    }
  }
  return { rows: allRows, hourlyRows: allHourly };
}
