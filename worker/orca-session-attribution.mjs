import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DAY_MS = 86_400_000;

// Read-only SQLite attribution cache: dbPath -> { sig, data }
const sqliteReadCache = new Map();

export function clearAttributionCache() {
  sqliteReadCache.clear();
}

function dayKeyLocal(tsMs) {
  const d = new Date(Number(tsMs));
  if (!Number.isFinite(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function buildLast7TokenDays(nowMs) {
  const days = [];
  const base = new Date(nowMs);
  base.setHours(0, 0, 0, 0);
  for (let i = 6; i >= 0; i--) {
    const d = new Date(base.getTime() - i * DAY_MS);
    const key = dayKeyLocal(d.getTime());
    days.push({ key, label: key.slice(5), tokens: 0, messages: 0, sessions: 0 });
  }
  return days;
}

function buildHeatmap28Days(nowMs) {
  const days = [];
  const base = new Date(nowMs);
  base.setHours(0, 0, 0, 0);
  for (let i = 27; i >= 0; i--) {
    const d = new Date(base.getTime() - i * DAY_MS);
    const key = dayKeyLocal(d.getTime());
    days.push({ key, label: key.slice(5), dow: d.getDay(), tokens: 0, messages: 0, sessions: 0 });
  }
  return days;
}

function buildHourly24() {
  return Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: 0, messages: 0, sessions: 0 }));
}

function normalizeDirPath(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s.replace(/[\\/]+$/, "");
}

function dbFileSig(dbPath) {
  try {
    const st = fs.statSync(dbPath);
    if (!st.isFile()) return null;
    let walPart = "";
    try {
      const wst = fs.statSync(`${dbPath}-wal`);
      walPart = `|${wst.mtimeMs}:${wst.size}`;
    } catch {
      // No WAL file
    }
    return `${st.mtimeMs}:${st.size}${walPart}`;
  } catch {
    return null;
  }
}

function parseWorkspaceUrisToPaths(raw) {
  if (!raw) return [];
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else {
    const s = String(raw).trim();
    if (!s) return [];
    if (s.startsWith("[")) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        list = [s];
      }
    } else {
      list = [s];
    }
  }
  const paths = [];
  for (const item of list) {
    const u = String(item || "").trim();
    if (!u) continue;
    if (u.startsWith("file://")) {
      try {
        paths.push(normalizeDirPath(fileURLToPath(u)));
      } catch {
        paths.push(normalizeDirPath(decodeURIComponent(u.replace(/^file:\/\//, ""))));
      }
    } else {
      paths.push(normalizeDirPath(u));
    }
  }
  return paths.filter(Boolean);
}

/* ── Read-Only SQLite Attribution for Antigravity Sessions (Zero External Deps) ── */

function readAgentSessionDomainDb(DatabaseSync, dbPath, log) {
  const sig = dbFileSig(dbPath);
  if (!sig) return { cidToRecord: new Map(), sessionToCids: new Map() };
  const cached = sqliteReadCache.get(dbPath);
  if (cached && cached.sig === sig) return cached.data;

  const cidToRecord = new Map();
  const sessionToCids = new Map();
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT session_id, record_json FROM agent_session_records").all();
    for (const r of rows) {
      let rec;
      try {
        rec = JSON.parse(r.record_json);
      } catch {
        continue;
      }
      if (!rec || typeof rec !== "object") continue;
      const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : [];
      const isAgy =
        String(rec.provider || "").toLowerCase() === "antigravity" ||
        chain.some((lk) => String(lk?.handle?.agent || "").toLowerCase() === "antigravity");
      if (!isAgy) continue;

      const workspaceId = rec.location?.workspaceId ? String(rec.location.workspaceId) : null;
      const launchDirectory = rec.launchDirectory || rec.location?.launchDirectory || null;
      const conversationName = rec.conversationName ? String(rec.conversationName) : null;
      const cids = [];
      for (const link of chain) {
        const nid = link?.handle?.nativeId;
        if (!nid) continue;
        const cid = String(nid);
        cids.push(cid);
        cidToRecord.set(cid, {
          sessionId: String(r.session_id),
          workspaceId,
          launchDirectory: launchDirectory ? normalizeDirPath(launchDirectory) : null,
          conversationName,
        });
      }
      if (cids.length > 0 || workspaceId || launchDirectory) {
        sessionToCids.set(String(r.session_id), {
          cids: [...new Set(cids)],
          workspaceId,
          launchDirectory: launchDirectory ? normalizeDirPath(launchDirectory) : null,
          conversationName,
        });
      }
    }
    const data = { cidToRecord, sessionToCids };
    sqliteReadCache.set(dbPath, { sig, data });
    return data;
  } catch (err) {
    log?.(`readAgentSessionDomainDb skipped: ${err?.message || err}`);
    return { cidToRecord, sessionToCids };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

function readConversationSummaryDb(DatabaseSync, dbPath, log) {
  const sig = dbFileSig(dbPath);
  if (!sig) return new Map();
  const cached = sqliteReadCache.get(dbPath);
  if (cached && cached.sig === sig) return cached.data;

  const out = new Map();
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    // Select strictly text metadata columns to avoid int64 nanosecond overflow and raw blobs
    const rows = db.prepare("SELECT conversation_id, title, workspace_uris FROM conversation_summaries").all();
    for (const r of rows) {
      const cid = r?.conversation_id ? String(r.conversation_id) : "";
      if (!cid) continue;
      const title = r?.title ? String(r.title).trim() : "";
      const workspacePaths = parseWorkspaceUrisToPaths(r?.workspace_uris);
      if (title || workspacePaths.length > 0) {
        out.set(cid, { title, workspacePaths });
      }
    }
    sqliteReadCache.set(dbPath, { sig, data: out });
    return out;
  } catch (err) {
    log?.(`readConversationSummaryDb skipped (${path.basename(dbPath)}): ${err?.message || err}`);
    return out;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export async function readAgySessionAttribution({
  userDataDir = null,
  homedir = os.homedir(),
  summaryDbPaths = null,
  sqliteLoader = null,
  log = null,
} = {}) {
  const empty = {
    available: false,
    cidToRecord: new Map(),
    sessionToCids: new Map(),
    cidToSummary: new Map(),
  };

  let DatabaseSync;
  try {
    const mod = await (sqliteLoader ? sqliteLoader() : import("node:sqlite"));
    DatabaseSync = mod?.DatabaseSync;
    if (typeof DatabaseSync !== "function") return empty;
  } catch (err) {
    log?.(`node:sqlite unavailable, degrading attribution silently: ${err?.message || err}`);
    return empty;
  }

  const domainDbPath = userDataDir ? path.join(userDataDir, "agent-session-domain.db") : null;
  const { cidToRecord, sessionToCids } = domainDbPath
    ? readAgentSessionDomainDb(DatabaseSync, domainDbPath, log)
    : { cidToRecord: new Map(), sessionToCids: new Map() };

  const dbPaths = [];
  if (Array.isArray(summaryDbPaths)) {
    dbPaths.push(...summaryDbPaths.filter(Boolean));
  } else {
    if (userDataDir) {
      const agySessDir = path.join(userDataDir, "agy-sessions");
      try {
        if (fs.existsSync(agySessDir)) {
          for (const sub of fs.readdirSync(agySessDir)) {
            const p = path.join(agySessDir, sub, "conversation_summaries.db");
            if (fs.existsSync(p)) dbPaths.push(p);
          }
        }
      } catch {
        // ignore missing dir
      }
    }
    if (homedir) {
      const cliDb = path.join(homedir, ".gemini", "antigravity", "conversation_summaries.db");
      if (fs.existsSync(cliDb)) dbPaths.push(cliDb);
    }
  }

  const cidToSummary = new Map();
  for (const p of dbPaths) {
    const partial = readConversationSummaryDb(DatabaseSync, p, log);
    for (const [cid, info] of partial) {
      const prev = cidToSummary.get(cid);
      if (!prev) {
        cidToSummary.set(cid, info);
      } else {
        cidToSummary.set(cid, {
          title: prev.title || info.title,
          workspacePaths: prev.workspacePaths.length >= info.workspacePaths.length ? prev.workspacePaths : info.workspacePaths,
        });
      }
    }
  }

  return { available: true, cidToRecord, sessionToCids, cidToSummary };
}

/* ── Unified Multi-Engine Session / Team / Heatmap28d / Hourly24 Enrichment ── */

function buildBotWorkspaceResolver(bots, extraWorktrees) {
  const wsToBot = new Map();
  const pathToBot = new Map();
  const botNameById = new Map();
  const botIdByName = new Map();

  const registerWs = (botId, worktreeId, dirPath) => {
    if (!botId) return;
    if (worktreeId) {
      wsToBot.set(worktreeId, botId);
      const sepIdx = worktreeId.indexOf("::");
      if (sepIdx !== -1) {
        const suffix = normalizeDirPath(worktreeId.slice(sepIdx + 2));
        if (suffix) pathToBot.set(suffix, botId);
      }
    }
    const norm = normalizeDirPath(dirPath);
    if (norm) pathToBot.set(norm, botId);
  };

  for (const b of bots || []) {
    botNameById.set(b.id, b.name);
    botIdByName.set(b.name, b.id);
    registerWs(b.id, b.worktreeId, b.path);
    for (const w of b.workers || []) {
      registerWs(b.id, w.worktreeId, w.path);
    }
  }
  for (const w of extraWorktrees || []) {
    const botId = w?.botId || (w?.bot ? botIdByName.get(w.bot) : null);
    if (botId) registerWs(botId, w.worktreeId, w.path);
  }

  const resolveBotId = (workspaceId, candidatePaths = []) => {
    if (workspaceId && wsToBot.has(workspaceId)) return wsToBot.get(workspaceId);
    if (workspaceId && workspaceId.includes("::")) {
      const suffix = normalizeDirPath(workspaceId.slice(workspaceId.indexOf("::") + 2));
      if (suffix && pathToBot.has(suffix)) return pathToBot.get(suffix);
    }
    for (const p of candidatePaths) {
      const norm = normalizeDirPath(p);
      if (norm && pathToBot.has(norm)) return pathToBot.get(norm);
    }
    return null;
  };

  return { botNameById, resolveBotId };
}

function cleanTitle(raw, fallback = "Session") {
  const s = String(raw || fallback).replace(/\s+/g, " ").trim() || fallback;
  return s.length > 68 ? `${s.slice(0, 67)}…` : s;
}

export function enrichSessionUsageWithLocal({
  sessionAvailable = false,
  rawSessions = [],
  localTokenUsage = null,
  agyAttribution = null,
  bots = [],
  extraWorktrees = [],
  nowMs = Date.now(),
} = {}) {
  const { botNameById, resolveBotId } = buildBotWorkspaceResolver(bots, extraWorktrees);
  const cutoff14d = nowMs - 14 * DAY_MS;

  const agySessions = Array.isArray(localTokenUsage?._attribution?.agySessions)
    ? localTokenUsage._attribution.agySessions
    : [];
  const agyByCid = new Map(agySessions.map((s) => [s.cid, s]));
  const cidToRecord = agyAttribution?.cidToRecord || new Map();
  const sessionToCids = agyAttribution?.sessionToCids || new Map();
  const cidToSummary = agyAttribution?.cidToSummary || new Map();
  const attributedCids = new Set();

  let totalTokens = 0;
  let totalMessages = 0;
  let runningSessions = 0;
  const engineAgg = new Map();
  const byTeamMap = new Map();
  const teamByEngine = new Map();
  const otherTeam = { tokens: 0, messages: 0, sessions: 0 };
  const otherByEngine = new Map();
  const dailyTokens = buildLast7TokenDays(nowMs);
  const dailyMap = new Map(dailyTokens.map((d) => [d.key, d]));
  const sessionHeat28 = buildHeatmap28Days(nowMs);
  const sessionHeatMap = new Map(sessionHeat28.map((d) => [d.key, d]));
  const sessionHourly24 = buildHourly24();
  const heavyList = [];

  const deltaInfo = localTokenUsage?.deltaInfo || {};
  const addEngineStat = (agent, tok, msgs, sessDelta) => {
    const row = engineAgg.get(agent) || { agent, tokens: 0, messages: 0, sessions: 0 };
    row.tokens += tok;
    row.messages += msgs;
    row.sessions += sessDelta;
    engineAgg.set(agent, row);
  };
  const addTeamStat = (botId, agent, tok, msgs, sessDelta) => {
    if (botId) {
      const tRow = byTeamMap.get(botId) || { tokens: 0, messages: 0, sessions: 0 };
      tRow.tokens += tok;
      tRow.messages += msgs;
      tRow.sessions += sessDelta;
      byTeamMap.set(botId, tRow);
      const k = `${botId}|${agent}`;
      teamByEngine.set(k, (teamByEngine.get(k) || 0) + tok);
    } else {
      otherTeam.tokens += tok;
      otherTeam.messages += msgs;
      otherTeam.sessions += sessDelta;
      otherByEngine.set(agent, (otherByEngine.get(agent) || 0) + tok);
    }
  };

  // 1) Process Orca host agent.listSessions, backfilling Antigravity totalTokens === 0 via cid map
  for (const s of rawSessions || []) {
    const agent = String(s?.agent || "other").toLowerCase();
    let tokens = Math.max(0, Number(s?.totalTokens || 0));
    let messages = Math.max(0, Number(s?.messageCount || 0));
    let title = String(s?.title || s?.branch || "Session");
    let workspaceId = s?.workspaceId || null;
    const candidateDirs = [];

    if (agent === "antigravity" && tokens === 0) {
      const rec = sessionToCids.get(s.sessionId) || null;
      if (!workspaceId && rec?.workspaceId) workspaceId = rec.workspaceId;
      if (rec?.launchDirectory) candidateDirs.push(rec.launchDirectory);

      const cids = rec?.cids?.length ? rec.cids : agyByCid.has(s.sessionId) ? [s.sessionId] : [];
      let sumTok = 0;
      let sumSteps = 0;
      let latestCid = null;
      let latestUpdated = 0;
      for (const cid of cids) {
        if (attributedCids.has(cid)) continue;
        const agyS = agyByCid.get(cid);
        if (!agyS) continue;
        attributedCids.add(cid);
        const contrib = agyS.tokens14d != null ? agyS.tokens14d : agyS.updatedAt >= cutoff14d ? agyS.totalTokens : 0;
        if (contrib <= 0) continue;
        sumTok += contrib;
        sumSteps += agyS.stepCount || 0;
        if ((agyS.updatedAt || 0) >= latestUpdated) {
          latestUpdated = agyS.updatedAt || 0;
          latestCid = cid;
        }
        const sumMeta = cidToSummary.get(cid);
        if (sumMeta?.workspacePaths?.length) candidateDirs.push(...sumMeta.workspacePaths);
      }
      if (sumTok > 0) {
        tokens = sumTok;
        if (messages === 0 && sumSteps > 0) messages = sumSteps;
      }
      const sumTitle = latestCid ? cidToSummary.get(latestCid)?.title : "";
      if ((!s?.title || s.title === "Home" || s.title === "Session") && (sumTitle || rec?.conversationName)) {
        title = sumTitle || rec.conversationName;
      }
    }

    totalTokens += tokens;
    totalMessages += messages;
    if (s?.running) runningSessions += 1;

    addEngineStat(agent, tokens, messages, 1);
    const botId = resolveBotId(workspaceId, candidateDirs);
    addTeamStat(botId, agent, tokens, messages, 1);

    if (s?.updatedAt) {
      const tsNum = Number(s.updatedAt);
      const dayK = dayKeyLocal(tsNum);
      const dk = dailyMap.get(dayK);
      if (dk) {
        dk.tokens += tokens;
        dk.messages += messages;
        dk.sessions += 1;
      }
      const hk = sessionHeatMap.get(dayK);
      if (hk) {
        hk.tokens += tokens;
        hk.messages += messages;
        hk.sessions += 1;
      }

      // Safely contribute non-overlapping session hours (exclude antigravity/pi & already-scanned delta)
      const hr = new Date(tsNum).getHours();
      if (hr >= 0 && hr < 24 && tsNum >= cutoff14d) {
        sessionHourly24[hr].sessions += 1;
        const coveredByLocal =
          agent === "antigravity" ||
          agent === "pi" ||
          (agent === "claude" &&
            (deltaInfo.claudeFullScan ||
              (deltaInfo.claudeLastScanAt > 0 && tsNum > deltaInfo.claudeLastScanAt && deltaInfo.claudeDeltaTokens > 0))) ||
          (agent === "codex" &&
            (deltaInfo.codexFullScan ||
              (deltaInfo.codexLastScanAt > 0 && tsNum > deltaInfo.codexLastScanAt && deltaInfo.codexDeltaTokens > 0)));
        if (!coveredByLocal) {
          sessionHourly24[hr].tokens += tokens;
          sessionHourly24[hr].messages += messages;
        }
      }
    }

    if (tokens > 0 || messages > 0) {
      heavyList.push({
        sessionId: String(s?.sessionId || ""),
        title: cleanTitle(title),
        agent,
        teamId: botId || null,
        teamName: botId ? botNameById.get(botId) || "" : "",
        tokens,
        messages,
        updatedAt: s?.updatedAt || null,
        running: Boolean(s?.running),
      });
    }
  }

  // 2) Add remaining recent 14d Antigravity sessions not already backfilled into agent.listSessions
  for (const agyS of agySessions) {
    if (attributedCids.has(agyS.cid)) continue;
    const tok = agyS.tokens14d != null ? agyS.tokens14d : agyS.updatedAt >= cutoff14d ? agyS.totalTokens : 0;
    if (tok <= 0) continue;
    attributedCids.add(agyS.cid);

    const rec = cidToRecord.get(agyS.cid) || null;
    const sum = cidToSummary.get(agyS.cid) || null;
    const dirs = [rec?.launchDirectory, ...(sum?.workspacePaths || [])].filter(Boolean);
    const botId = resolveBotId(rec?.workspaceId || null, dirs);

    totalTokens += tok;
    totalMessages += agyS.stepCount || 0;
    addEngineStat("antigravity", tok, agyS.stepCount || 0, 1);
    addTeamStat(botId, "antigravity", tok, agyS.stepCount || 0, 1);

    heavyList.push({
      sessionId: rec?.sessionId || agyS.cid,
      title: cleanTitle(sum?.title || rec?.conversationName || agyS.model || "Antigravity Session"),
      agent: "antigravity",
      teamId: botId || null,
      teamName: botId ? botNameById.get(botId) || "" : "",
      tokens: tok,
      messages: agyS.stepCount || 0,
      updatedAt: agyS.updatedAt || null,
      running: false,
    });
  }

  // 3) Align near-14d worktreeId team attribution from orca-claude-usage / orca-codex-usage (deduped via Math.max)
  const wtTotals = localTokenUsage?._attribution?.worktreeTotals14d || {};
  for (const eng of ["claude", "codex"]) {
    const entries = Array.isArray(wtTotals[eng]) ? wtTotals[eng] : [];
    if (!entries.length) continue;
    const localByBot = new Map();
    let localOther = 0;
    for (const { worktreeId, tokens } of entries) {
      const botId = resolveBotId(worktreeId, []);
      if (botId) localByBot.set(botId, (localByBot.get(botId) || 0) + tokens);
      else localOther += tokens;
    }
    for (const [botId, localTok] of localByBot) {
      const fromSess = teamByEngine.get(`${botId}|${eng}`) || 0;
      if (localTok > fromSess) {
        const deficit = localTok - fromSess;
        const tRow = byTeamMap.get(botId) || { tokens: 0, messages: 0, sessions: 0 };
        tRow.tokens += deficit;
        byTeamMap.set(botId, tRow);
        teamByEngine.set(`${botId}|${eng}`, localTok);
        totalTokens += deficit;
      }
    }
    const otherFromSess = otherByEngine.get(eng) || 0;
    if (localOther > otherFromSess) {
      const deficit = localOther - otherFromSess;
      otherTeam.tokens += deficit;
      otherByEngine.set(eng, localOther);
      totalTokens += deficit;
    }
  }

  // 4) Align top-level byEngine chips with 14d localTokenUsage.byEngine (shows agy, Claude, Codex, Pi without double-count)
  for (const le of localTokenUsage?.byEngine || []) {
    const agent = String(le.agent || "").toLowerCase();
    if (!agent || !(le.totalTokens > 0)) continue;
    const existing = engineAgg.get(agent);
    if (existing) {
      existing.tokens = Math.max(existing.tokens, le.totalTokens);
    } else {
      engineAgg.set(agent, { agent, tokens: le.totalTokens, messages: 0, sessions: 0 });
    }
  }

  // 5) Unify 28-day heatmap with localTokenUsage.dailyAll (100% consistent with Token Overview chart)
  let heatmap28d = sessionHeat28;
  if (localTokenUsage?.hasLocalData && Array.isArray(localTokenUsage.dailyAll)) {
    const localByDay = new Map(localTokenUsage.dailyAll.map((d) => [d.day, d]));
    heatmap28d = sessionHeat28.map((d) => {
      const ld = localByDay.get(d.key);
      return {
        ...d,
        tokens: ld ? ld.totalTokens || 0 : 0,
      };
    });
  }

  // 6) Merge local multi-engine hourly24 (exact step/message timestamps) + non-overlapping sessionHourly24
  const localHourly = Array.isArray(localTokenUsage?.hourly24) ? localTokenUsage.hourly24 : null;
  const hasLocalHourly = Boolean(localHourly && localHourly.some((h) => h.tokens > 0));
  const hourly24 = buildHourly24().map((slot, hr) => {
    const lh = localHourly?.[hr];
    const sh = sessionHourly24[hr];
    if (hasLocalHourly) {
      return {
        hour: hr,
        tokens: (lh?.tokens || 0) + (sh?.tokens || 0),
        messages: (lh?.messages || 0) + (sh?.messages || 0),
        sessions: sh?.sessions || 0,
      };
    }
    return { ...sh };
  });

  const byEngine = [...engineAgg.values()].sort((a, b) => b.tokens - a.tokens || b.messages - a.messages);
  const topSessions = heavyList.sort((a, b) => b.tokens - a.tokens || b.messages - a.messages).slice(0, 6);

  return {
    available: Boolean(sessionAvailable || localTokenUsage?.hasLocalData),
    excludesAntigravity: localTokenUsage ? localTokenUsage.excludesAntigravity : true,
    totalTokens,
    totalMessages,
    sessionCount: (rawSessions || []).length + (sessionAvailable ? 0 : attributedCids.size),
    runningSessions,
    byEngine,
    byTeamMap,
    otherTeam,
    dailyTokens,
    heatmap28d,
    hourly24,
    topSessions,
  };
}
