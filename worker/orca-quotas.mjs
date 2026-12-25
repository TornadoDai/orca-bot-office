import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runOrcaJson } from "./orca-data.mjs";

const MAX_SERIES_POINTS = 500;
const DEFAULT_MAX_USAGE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_READINGS_BYTES = 16 * 1024 * 1024;

export const PROVIDER_SPECS = [
  { rlKey: "claude", provider: "claude", label: "Claude", topKey: "claude" },
  { rlKey: "codex", provider: "codex", label: "Codex", topKey: "codex" },
  { rlKey: "antigravity", provider: "antigravity", label: "Antigravity", topKey: "antigravity" },
  { rlKey: "gemini", provider: "gemini", label: "Gemini", topKey: "gemini" },
  { rlKey: "cursor", provider: "cursor", label: "Cursor", topKey: "cursor" },
  { rlKey: "copilot", provider: "copilot", label: "Copilot", topKey: "copilot" },
  { rlKey: "opencodeGo", provider: "opencode-go", label: "OpenCode Go", topKey: "opencode" },
  { rlKey: "kimi", provider: "kimi", label: "Kimi", topKey: "kimi" },
  { rlKey: "minimax", provider: "minimax", label: "MiniMax", topKey: "minimax" },
  { rlKey: "grok", provider: "grok", label: "Grok", topKey: "grok" },
  { rlKey: "zcode", provider: "zcode", label: "ZCode", topKey: "zcode" },
  { rlKey: "muse", provider: "muse", label: "Muse", topKey: "muse" },
  { rlKey: "deepseek", provider: "deepseek", label: "DeepSeek", topKey: "deepseek" },
  { rlKey: "mistralVibe", provider: "mistral-vibe", label: "Mistral Vibe", topKey: "mistralVibe" },
];

const PROVIDER_ALIAS_MAP = new Map([
  ["opencodego", "opencode-go"],
  ["opencode_go", "opencode-go"],
  ["mistralvibe", "mistral-vibe"],
  ["mistral_vibe", "mistral-vibe"],
]);

const PROVIDER_LABEL_MAP = new Map(PROVIDER_SPECS.map((s) => [s.provider, s.label]));

const BUCKET_LABELS = {
  session: { label: "5h Session", group: "Session" },
  weekly: { label: "7d Weekly", group: "Weekly" },
  fableWeekly: { label: "Fable Weekly", group: "Fable" },
  monthly: { label: "Monthly", group: "Monthly" },
  "gemini-weekly": { label: "Gemini Models · Weekly", group: "Gemini Models" },
  "gemini-5h": { label: "Gemini Models · 5h", group: "Gemini Models" },
  "3p-weekly": { label: "Claude & GPT · Weekly", group: "Claude and GPT models" },
  "3p-5h": { label: "Claude & GPT · 5h", group: "Claude and GPT models" },
};

const SIGNED_OUT_ERROR_RE =
  /not signed in|no .*sign-in|not configured|not found on this machine|missing credentials|no .*api key/i;

export function normalizeProviderId(raw) {
  const k = String(raw || "").trim().toLowerCase();
  return PROVIDER_ALIAS_MAP.get(k) || k;
}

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

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round1 = (v) => Math.round(v * 10) / 10;

function dayKeyLocal(ts) {
  const d = new Date(Number(ts));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function computeWindowPace(win, nowMs = Date.now()) {
  const windowMinutes = Number(win?.windowMinutes || 0);
  const resetsAt = Number(win?.resetsAt || 0);
  const usedPercent = Number(win?.usedPercent);
  if (!Number.isFinite(usedPercent) || windowMinutes <= 0 || resetsAt <= nowMs) return null;

  const windowMs = windowMinutes * 60 * 1000;
  const remainingMs = resetsAt - nowMs;
  const elapsedMs = clamp(windowMs - remainingMs, 0, windowMs);
  const elapsedPct = clamp((elapsedMs / windowMs) * 100, 0, 100);
  const deltaPct = usedPercent - elapsedPct;

  let status = "steady";
  if (usedPercent >= 100) status = "exhausted";
  else if (usedPercent >= 85 || (elapsedPct >= 10 && deltaPct >= 18)) status = "fast";
  else if (elapsedPct >= 20 && elapsedPct - usedPercent >= 20 && usedPercent < 70) status = "spare";

  let depletesInMs = null;
  if (status === "fast" && usedPercent > 0 && usedPercent < 100 && elapsedMs > 0) {
    const linearMs = (elapsedMs * (100 - usedPercent)) / usedPercent;
    if (Number.isFinite(linearMs) && linearMs > 0 && linearMs < remainingMs) {
      depletesInMs = Math.round(linearMs);
    }
  }
  return { status, elapsedPct: Math.round(elapsedPct), deltaPct: Math.round(deltaPct), depletesInMs };
}

function normalizeWindowEntry(raw, defaults, nowMs) {
  if (!raw || typeof raw !== "object") return null;
  const usedNum = Number(raw.usedPercent);
  if (!Number.isFinite(usedNum)) return null;
  const usedPercent = round1(clamp(usedNum, 0, 100));
  const id = String(raw.id || defaults.id || "window");
  const fb = BUCKET_LABELS[id] || {};
  const win = {
    id,
    label: String(raw.name || raw.label || defaults.label || fb.label || id),
    group: String(raw.group || defaults.group || fb.group || ""),
    windowMinutes: Number(raw.windowMinutes || defaults.windowMinutes || 0) || null,
    usedPercent,
    leftPercent: round1(clamp(100 - usedPercent, 0, 100)),
    resetsAt: Number(raw.resetsAt || 0) || null,
    resetDescription: raw.resetDescription ? String(raw.resetDescription) : null,
    fromHistory: Boolean(defaults.fromHistory),
  };
  if (defaults.lastReadingAt) win.lastReadingAt = defaults.lastReadingAt;
  win.pace = computeWindowPace(win, nowMs);
  return win;
}

function buildWindowsFromRateLimit(rl, nowMs) {
  const buckets = Array.isArray(rl?.buckets) ? rl.buckets.filter(Boolean) : [];
  if (buckets.length > 0) {
    const out = buckets.map((b) => normalizeWindowEntry(b, { id: b.id || "bucket" }, nowMs)).filter(Boolean);
    if (out.length > 0) return { windows: out, usesBuckets: true };
  }
  const slots = [
    { key: "session", id: "session", windowMinutes: 300, label: "5h Session", group: "Session" },
    { key: "weekly", id: "weekly", windowMinutes: 10080, label: "7d Weekly", group: "Weekly" },
    { key: "fableWeekly", id: "fableWeekly", windowMinutes: 10080, label: "Fable Weekly", group: "Fable" },
    { key: "monthly", id: "monthly", windowMinutes: 43200, label: "Monthly", group: "Monthly" },
  ];
  const out = slots.map((s) => (rl?.[s.key] ? normalizeWindowEntry(rl[s.key], s, nowMs) : null)).filter(Boolean);
  return { windows: out, usesBuckets: false };
}

function normalizeExtraUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const hasBalance = Number.isFinite(Number(raw.balance));
  if (!hasBalance && !raw.unlimited && raw.enabled !== true) return null;
  return {
    balance: hasBalance ? Number(raw.balance) : null,
    unit: String(raw.unit || "credits"),
    unlimited: Boolean(raw.unlimited),
    enabled: raw.enabled !== false,
    disabledReason: raw.disabledReason ? String(raw.disabledReason) : null,
    resetsAt: Number(raw.resetsAt || 0) || null,
  };
}

function hasUsableBalance(rl) {
  return Boolean(
    normalizeExtraUsage(rl?.extraUsage) ||
      (rl?.prepaidBalance != null && rl.prepaidBalance !== false) ||
      (rl?.apiSpend != null && rl.apiSpend !== false)
  );
}

function shouldKeepAccount(rl, windows) {
  if (!rl || typeof rl !== "object") return false;
  if (windows.length > 0 || hasUsableBalance(rl)) return true;

  const status = String(rl.status || "").toLowerCase();
  const failureKind = String(rl?.usageMetadata?.failureKind || "").toLowerCase();
  if (failureKind === "missing-credentials" || failureKind === "cli-unavailable") return false;
  if (status === "unavailable") {
    if (rl?.usageMetadata?.signedOutAt) return false;
    const err = String(rl.error || "").trim();
    return Boolean(err && !SIGNED_OUT_ERROR_RE.test(err));
  }
  if (status === "error" || status === "rate-limited" || status === "degraded") return Boolean(rl.error);
  return status === "ok";
}

function findTopAccountMeta(result, topKey, accountId) {
  const section = result?.[topKey];
  if (!section || typeof section !== "object") return null;
  const accounts = Array.isArray(section.accounts) ? section.accounts : [];
  if (accountId) {
    const found = accounts.find((a) => a?.id === accountId || a?.accountId === accountId);
    if (found) return found;
  }
  const activeId = section.activeAccountId || section.selectedAccountId || null;
  if (activeId) {
    const found = accounts.find((a) => a?.id === activeId || a?.accountId === activeId);
    if (found) return found;
  }
  return section.currentAccount || section.systemDefault || null;
}

function makeAccountRecord({ provider, rl, item = null, active = true, topMeta = null, nowMs = Date.now(), fallbackIndex = 0 }) {
  const { windows, usesBuckets } = buildWindowsFromRateLimit(rl, nowMs);
  if (!shouldKeepAccount(rl, windows)) return null;

  const meta = rl?.usageMetadata || {};
  const accountId =
    item?.accountId || item?.id || meta?.account?.id || meta?.readingAccount?.accountId || meta?.attemptedAccount?.accountId || null;
  const email = item?.email || rl?.email || meta?.account?.email || topMeta?.email || null;
  const label = item?.label || item?.workspaceLabel || topMeta?.workspaceLabel || email || null;
  const providerAccountId = topMeta?.providerAccountId || null;
  const keySeed =
    (accountId ? String(accountId).trim() : "") ||
    (email ? String(email).trim().toLowerCase() : "") ||
    (active ? "default" : `inactive-${fallbackIndex}`);

  return {
    id: `${provider}:${keySeed}`,
    provider,
    displayName: PROVIDER_LABEL_MAP.get(provider) || provider,
    accountKey: keySeed,
    accountId: accountId ? String(accountId) : null,
    providerAccountId: providerAccountId ? String(providerAccountId) : null,
    email: email ? String(email) : null,
    label: label ? String(label) : null,
    active: Boolean(active),
    status: String(rl.status || "ok"),
    planType: rl.planType || item?.planType || null,
    error: rl.error ? String(rl.error) : null,
    updatedAt: Number(rl.updatedAt || 0) || null,
    usesBuckets,
    windows,
    extraUsage: normalizeExtraUsage(rl.extraUsage),
    prepaidBalance: rl.prepaidBalance ?? null,
    apiSpend: rl.apiSpend ?? null,
    history: {},
  };
}

function mergeAccountRecords(a, b) {
  const score = (x) =>
    (x.active ? 100 : 0) + (x.accountId ? 30 : 0) + (x.email ? 20 : 0) + (x.planType ? 10 : 0) + (x.windows?.length || 0) * 4 + (x.updatedAt ? 2 : 0);
  const [primary, secondary] = score(b) > score(a) ? [b, a] : [a, b];
  return {
    ...secondary,
    ...primary,
    active: Boolean(primary.active || secondary.active),
    accountId: primary.accountId || secondary.accountId || null,
    providerAccountId: primary.providerAccountId || secondary.providerAccountId || null,
    email: primary.email || secondary.email || null,
    label: primary.label || secondary.label || null,
    planType: primary.planType || secondary.planType || null,
    updatedAt: Math.max(Number(primary.updatedAt || 0), Number(secondary.updatedAt || 0)) || null,
    usesBuckets: Boolean(primary.usesBuckets || secondary.usesBuckets),
    windows: primary.windows.length >= secondary.windows.length ? primary.windows : secondary.windows,
    extraUsage: primary.extraUsage || secondary.extraUsage || null,
    prepaidBalance: primary.prepaidBalance ?? secondary.prepaidBalance ?? null,
    apiSpend: primary.apiSpend ?? secondary.apiSpend ?? null,
  };
}

export function parseUsageReadingsObject(raw) {
  const seriesObj = raw?.series;
  if (!seriesObj || typeof seriesObj !== "object") return [];
  const parsed = [];
  for (const [key, value] of Object.entries(seriesObj)) {
    const parts = String(key || "").split("|");
    if (parts.length < 4) continue;
    const [scope, rawProvider, accountId] = parts;
    const provider = normalizeProviderId(rawProvider);
    const bucketId = parts.slice(3).join("|");
    const rawPoints = Array.isArray(value) ? value : Array.isArray(value?.points) ? value.points : [];
    const windowMinutes =
      (!Array.isArray(value) && Number(value?.windowMinutes)) ||
      (bucketId.includes("5h") || bucketId === "session" ? 300 : bucketId.includes("month") ? 43200 : 10080);

    const points = [];
    for (const pt of rawPoints) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const tsSec = Number(pt[0]);
      const used = Number(pt[1]);
      const resetAtSec = pt[2] == null ? null : Number(pt[2]);
      if (!Number.isFinite(tsSec) || !Number.isFinite(used)) continue;
      points.push([
        Math.round(tsSec),
        round1(clamp(used, 0, 100)),
        Number.isFinite(resetAtSec) && resetAtSec > 0 ? Math.round(resetAtSec) : null,
      ]);
    }
    if (!points.length) continue;
    points.sort((a, b) => a[0] - b[0]);
    parsed.push({
      key,
      scope,
      provider,
      accountId,
      bucketId,
      windowMinutes,
      points: points.length > MAX_SERIES_POINTS ? points.slice(-MAX_SERIES_POINTS) : points,
    });
  }
  return parsed;
}

export function readUsageReadingsSeries(userDataDir, { maxBytes = DEFAULT_MAX_READINGS_BYTES, log = null } = {}) {
  if (!userDataDir) return [];
  const filePath = path.join(userDataDir, "orca-usage-readings.json");
  try {
    if (!fs.existsSync(filePath)) return [];
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return [];
    return parseUsageReadingsObject(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch (err) {
    log?.(`readUsageReadingsSeries failed: ${err?.message || err}`);
    return [];
  }
}

export function attachHistoryToAccounts(accounts, parsedSeries, nowMs = Date.now()) {
  if (!Array.isArray(accounts) || !accounts.length || !Array.isArray(parsedSeries) || !parsedSeries.length) return accounts;

  for (const series of parsedSeries) {
    const candidates = accounts.filter((a) => a.provider === series.provider);
    if (!candidates.length) continue;

    let target = null;
    if (series.accountId === "default") {
      target = candidates.find((a) => a.active) || null;
    } else {
      const sidLower = String(series.accountId).toLowerCase();
      target =
        candidates.find(
          (a) =>
            a.accountId === series.accountId ||
            a.providerAccountId === series.accountId ||
            (a.email && a.email.toLowerCase() === sidLower)
        ) ||
        candidates.find((a) => a.active && !a.accountId) ||
        null;
    }

    if (!target) continue;
    if (!target.history) target.history = {};
    const existing = target.history[series.bucketId];
    if (!existing || series.points.length >= existing.points.length) {
      target.history[series.bucketId] = {
        bucketId: series.bucketId,
        windowMinutes: series.windowMinutes,
        points: series.points,
      };
    }
  }

  for (const acct of accounts) {
    if (!acct.usesBuckets || !acct.history) continue;
    const existingIds = new Set(acct.windows.map((w) => w.id));
    for (const [bucketId, ser] of Object.entries(acct.history)) {
      if (existingIds.has(bucketId) || !ser?.points?.length) continue;
      const last = ser.points[ser.points.length - 1];
      const fb = BUCKET_LABELS[bucketId] || {};
      const win = normalizeWindowEntry(
        { id: bucketId, usedPercent: last[1], windowMinutes: ser.windowMinutes, resetsAt: last[2] ? last[2] * 1000 : null },
        { id: bucketId, label: fb.label || bucketId, group: fb.group || "", windowMinutes: ser.windowMinutes, fromHistory: true, lastReadingAt: last[0] * 1000 },
        nowMs
      );
      if (win) acct.windows.push(win);
    }
  }
  return accounts;
}

export function parseAccountListResult(result, { nowMs = Date.now(), historySeries = [] } = {}) {
  const rateLimits = result?.rateLimits;
  if (!rateLimits || typeof rateLimits !== "object") {
    return {
      available: false,
      accounts: [],
      summary: { totalAccounts: 0, activeAccounts: 0, highUsageAccounts: 0, exhaustedAccounts: 0, providers: [] },
    };
  }

  const rawAccounts = [];
  for (const spec of PROVIDER_SPECS) {
    const rl = rateLimits[spec.rlKey];
    if (!rl || typeof rl !== "object") continue;
    const activeId = rl?.usageMetadata?.account?.id || rl?.usageMetadata?.readingAccount?.accountId || null;
    const rec = makeAccountRecord({
      provider: normalizeProviderId(rl.provider || spec.provider),
      rl,
      active: true,
      topMeta: findTopAccountMeta(result, spec.topKey, activeId),
      nowMs,
    });
    if (rec) rawAccounts.push(rec);
  }

  const multiArrays = [
    { key: "antigravityAccounts", provider: "antigravity", topKey: "antigravity", defaultActive: false },
    { key: "inactiveAntigravityReads", provider: "antigravity", topKey: "antigravity", defaultActive: false },
    { key: "inactiveClaudeAccounts", provider: "claude", topKey: "claude", defaultActive: false },
    { key: "inactiveCodexAccounts", provider: "codex", topKey: "codex", defaultActive: false },
  ];
  for (const arrSpec of multiArrays) {
    const list = Array.isArray(rateLimits[arrSpec.key]) ? rateLimits[arrSpec.key] : [];
    list.forEach((item, idx) => {
      if (!item || typeof item !== "object") return;
      const rl = item.rateLimits && typeof item.rateLimits === "object" ? item.rateLimits : item;
      const active = typeof item.active === "boolean" ? item.active : arrSpec.defaultActive;
      const rec = makeAccountRecord({
        provider: normalizeProviderId(rl.provider || arrSpec.provider),
        rl,
        item,
        active,
        topMeta: findTopAccountMeta(result, arrSpec.topKey, item.accountId || item.id || null),
        nowMs,
        fallbackIndex: idx + 1,
      });
      if (rec) rawAccounts.push(rec);
    });
  }

  const byKey = new Map();
  for (const acct of rawAccounts) {
    const k = `${acct.provider}|${acct.accountKey}`;
    const prev = byKey.get(k);
    byKey.set(k, prev ? mergeAccountRecords(prev, acct) : acct);
  }

  const deduped = [...byKey.values()];
  const collapsed = [];
  for (const acct of deduped) {
    if (acct.accountKey === "default" && acct.active) {
      const namedActive = deduped.find(
        (other) => other !== acct && other.provider === acct.provider && other.active && other.accountKey !== "default"
      );
      if (namedActive) {
        Object.assign(namedActive, mergeAccountRecords(acct, namedActive));
        continue;
      }
    }
    collapsed.push(acct);
  }

  attachHistoryToAccounts(collapsed, historySeries, nowMs);

  const providerRank = new Map(PROVIDER_SPECS.map((s, i) => [s.provider, i]));
  collapsed.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    const pa = providerRank.get(a.provider) ?? 99;
    const pb = providerRank.get(b.provider) ?? 99;
    return pa !== pb ? pa - pb : String(a.email || a.accountKey).localeCompare(String(b.email || b.accountKey));
  });

  const highUsageAccounts = collapsed.filter((a) => a.windows.some((w) => !w.fromHistory && w.usedPercent >= 85)).length;
  const exhaustedAccounts = collapsed.filter((a) => a.windows.some((w) => !w.fromHistory && w.usedPercent >= 100)).length;
  return {
    available: true,
    updatedAt: nowMs,
    accounts: collapsed,
    summary: {
      totalAccounts: collapsed.length,
      activeAccounts: collapsed.filter((a) => a.active).length,
      highUsageAccounts,
      exhaustedAccounts,
      providers: [...new Set(collapsed.map((a) => a.provider))],
    },
  };
}

export async function collectOrcaQuotas(
  orcaBin,
  { nowMs = Date.now(), userDataDir = null, runJson = runOrcaJson, log = null } = {}
) {
  const empty = {
    available: false,
    updatedAt: nowMs,
    accounts: [],
    summary: { totalAccounts: 0, activeAccounts: 0, highUsageAccounts: 0, exhaustedAccounts: 0, providers: [] },
  };
  try {
    const resolvedDir = resolveOrcaUserDataDir({ userDataDir });
    const [accountRes, historySeries] = await Promise.all([
      runJson(orcaBin, ["account", "list"], 10000),
      Promise.resolve(readUsageReadingsSeries(resolvedDir, { log })),
    ]);
    return parseAccountListResult(accountRes, { nowMs, historySeries });
  } catch (err) {
    log?.(`collectOrcaQuotas failed: ${err?.message || err}`);
    return { ...empty, error: String(err?.message || err) };
  }
}

/* ── Local Daily Token & Model / Cache Aggregation (Read-Only dailyAggregates) ── */

const LOCAL_USAGE_FILES = [
  { engine: "claude", filename: "orca-claude-usage.json" },
  { engine: "codex", filename: "orca-codex-usage.json" },
  { engine: "muse", filename: "orca-muse-usage.json" },
];

function buildLastNDays(nowMs, count) {
  const days = [];
  const base = new Date(nowMs);
  base.setHours(0, 0, 0, 0);
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(base.getTime() - i * 86400000);
    days.push({
      key: dayKeyLocal(d.getTime()),
      label: `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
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

function normalizeModelName(rawModel) {
  const s = String(rawModel || "").trim();
  return s ? s.replace(/^(?:claude|openai|codex|anthropic|muse)\//i, "") : "unknown";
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
  return { day, model: normalizeModelName(row.model), totalTokens, inputTokens, outputTokens: rawOutput, cacheReadTokens, cacheWriteTokens, totalInputForCache };
}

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
  const daily14d = buildLastNDays(nowMs, 14);
  const dayMap = new Map(daily14d.map((d) => [d.key, d]));
  const last7Keys = new Set(daily14d.slice(-7).map((d) => d.key));
  const modelMap14 = new Map();
  const modelMap7 = new Map();
  const engineMap = new Map();
  const sources = [];
  let matchedRows = 0;

  const addModel = (map, engine, r) => {
    const key = `${engine}|${r.model}`;
    const row = map.get(key) || { model: r.model, engine, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalInputForCache: 0 };
    row.totalTokens += r.totalTokens;
    row.inputTokens += r.inputTokens;
    row.outputTokens += r.outputTokens;
    row.cacheReadTokens += r.cacheReadTokens;
    row.totalInputForCache += r.totalInputForCache;
    map.set(key, row);
  };

  for (const [engine, rows] of Object.entries(engineRowsMap || {})) {
    if (!Array.isArray(rows)) continue;
    if (rows.length > 0) sources.push(engine);
    for (const rawRow of rows) {
      const r = parseDailyAggregateRow(rawRow);
      if (!r || r.totalTokens <= 0) continue;
      const daySlot = dayMap.get(r.day);
      if (!daySlot) continue;
      matchedRows += 1;

      daySlot.totalTokens += r.totalTokens;
      daySlot.inputTokens += r.inputTokens;
      daySlot.outputTokens += r.outputTokens;
      daySlot.cacheReadTokens += r.cacheReadTokens;
      daySlot.cacheWriteTokens += r.cacheWriteTokens;
      daySlot.totalInputForCache += r.totalInputForCache;
      daySlot.byEngine[engine] = (daySlot.byEngine[engine] || 0) + r.totalTokens;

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

  const daily7d = daily14d.slice(-7);
  const totals14d = summarizeDays(daily14d);
  const totals7d = summarizeDays(daily7d);
  const byEngine = [...engineMap.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((e) => ({ ...e, cacheHitRate: e.totalInputForCache > 0 ? round1((e.cacheReadTokens / e.totalInputForCache) * 100) : null }));

  return {
    hasLocalData: matchedRows > 0,
    excludesAntigravity: true,
    sources,
    daily14d,
    daily7d,
    totals14d,
    totals7d,
    byModel: finalizeModels(modelMap14, totals14d.totalTokens),
    byModel7d: finalizeModels(modelMap7, totals7d.totalTokens),
    byEngine,
  };
}

export function collectLocalTokenUsage({ nowMs = Date.now(), userDataDir = null, maxBytes = DEFAULT_MAX_USAGE_BYTES, log = null } = {}) {
  const dir = resolveOrcaUserDataDir({ userDataDir });
  const engineRowsMap = {};
  for (const spec of LOCAL_USAGE_FILES) {
    const filePath = path.join(dir, spec.filename);
    try {
      if (!fs.existsSync(filePath)) continue;
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size > maxBytes) {
        if (st.size > maxBytes) log?.(`skipping ${spec.filename}: exceeds ${maxBytes} bytes`);
        continue;
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(parsed?.dailyAggregates)) engineRowsMap[spec.engine] = parsed.dailyAggregates;
    } catch (err) {
      log?.(`collectLocalTokenUsage(${spec.filename}) skipped: ${err?.message || err}`);
    }
  }
  return aggregateLocalDailyUsage(engineRowsMap, { nowMs });
}
