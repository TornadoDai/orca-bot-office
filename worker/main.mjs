import { spawn } from "node:child_process";
import { collectOfficeAnalytics } from "./orca-analytics.mjs";
import { collectBotAvatars } from "./orca-avatars.mjs";
import {
  fetchMarketCatalog,
  getOrCreateClientId,
  openOrcaBotShareDeepLink,
  postMarketAction,
} from "./orca-market.mjs";
import { buildRandomMascotAvatar, prepareLocalBotShareDraft } from "./orca-sanitizer.mjs";
import {
  buildExecEnv,
  collectOfficeSnapshot,
  computeSnapshotHash,
  locateOrcaBinary,
  runOrcaJson,
} from "./orca-data.mjs";

let pollTimer = null;
let debounceTimer = null;
let windowSnapshotTimer = null;

const VALID_WINDOW_CITIES = new Set([
  "default", "shanghai", "beijing", "shenzhen", "tokyo", "newyork", "custom",
]);
const VALID_WINDOW_TIME_MODES = new Set(["auto", "morning", "day", "dusk", "night"]);

async function fetchLiveWindowSnapshot(rawUrl) {
  const str = String(rawUrl || "").trim();
  if (!str) return null;
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    throw new Error("Invalid snapshot URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Only http:// or https:// image URLs are supported");
  }
  // Cache-bust live webcam snapshot endpoints gently
  parsed.searchParams.set("_bo_t", String(Math.floor(Date.now() / 15000)));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch(parsed.toString(), {
      signal: ctrl.signal,
      headers: { Accept: "image/*,*/*;q=0.8" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!ct.startsWith("image/")) {
      throw new Error(`Expected image/* response, got ${ct || "unknown"}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error("Empty image response");
    if (buf.length > 2 * 1024 * 1024) throw new Error("Snapshot image exceeds 2 MB limit");
    return `data:${ct};base64,${buf.toString("base64")}`;
  } finally {
    clearTimeout(timer);
  }
}

function copyTextToSystemClipboard(text) {
  const val = String(text ?? "");
  if (!val) return Promise.resolve({ ok: false });
  const candidates =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : process.platform === "win32"
        ? [["clip", []]]
        : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
  return new Promise((resolve) => {
    const tryNext = (idx) => {
      if (idx >= candidates.length) return resolve({ ok: false });
      const [cmd, args] = candidates[idx];
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        if (ok) resolve({ ok: true, method: cmd });
        else tryNext(idx + 1);
      };
      try {
        const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"], env: buildExecEnv() });
        child.on("error", () => finish(false));
        child.on("close", (code) => finish(code === 0));
        child.stdin.on("error", () => finish(false));
        child.stdin.end(val, "utf8");
      } catch {
        finish(false);
      }
    };
    tryNext(0);
  });
}

function formatStatusBar(summary) {
  const activeBots = summary.workingBots || 0;
  const totalBots = summary.totalBots || 0;
  const workers = summary.workingWorkers || 0;
  const decisions = summary.decisionCount || 0;

  const parts = [`${activeBots}/${totalBots}`];
  if (workers > 0) parts.push(`${workers}w`);
  if (decisions > 0) parts.push(`🔴 ${decisions}`);

  let tone = "neutral";
  if (decisions > 0) tone = "danger";
  else if (activeBots > 0 || workers > 0) tone = "accent";

  return {
    id: "bot-office-status",
    icon: "bot",
    text: parts.join(" · "),
    tone,
    tooltip: `Bot Office: ${activeBots}/${totalBots} active, ${workers}/${summary.totalWorkers || 0} workers running, ${decisions} decisions waiting`,
    visible: true,
  };
}

function buildTeamHireLines({ name, purpose, collaboration, teamMembers, isZh }) {
  const lines = [
    isZh
      ? `【Owner 在 Bot Office 人才市场招入了一个 Bot 组合小队（共 ${teamMembers.length} 位）】`
      : `[Owner hired a Bot Squad (${teamMembers.length} Bots) from Bot Talent Market]`,
  ];
  if (name) lines.push(`${isZh ? "小队名称" : "Squad Name"}: ${name}`);
  if (purpose) lines.push(`${isZh ? "小队目标" : "Squad Purpose"}: ${purpose}`);
  if (collaboration) lines.push(`${isZh ? "协作分工与交接流程" : "Collaboration & Handoff"}: ${collaboration}`);
  lines.push("");
  teamMembers.forEach((m, idx) => {
    lines.push(`--- ${idx + 1}. ${m.name}${m.role ? ` (${m.role})` : ""} [${m.agentHint || "claude"}] ---`);
    if (m.purpose) lines.push(`${isZh ? "职责" : "Purpose"}: ${m.purpose}`);
    if (m.automations?.length) {
      const autoText = m.automations.map((a) => `${a.name} (${a.rrule})`).join("; ");
      lines.push(`${isZh ? "定时任务" : "Automations"}: ${autoText}`);
    }
    if (m.skills?.length) lines.push(`${isZh ? "技能" : "Skills"}: ${m.skills.map((s) => s.name).join(", ")}`);
    if (m.tools?.length) lines.push(`${isZh ? "工具/MCP" : "Tools"}: ${m.tools.map((t) => t.name).join(", ")}`);
    if (m.memory?.length) lines.push(`${isZh ? "记忆参考" : "Memory"}: ${m.memory.map((x) => x.topic).join(", ")}`);
    if (m.soulMd) lines.push(`SOUL:\n${String(m.soulMd).slice(0, 1200)}`);
    lines.push("");
  });
  lines.push(
    isZh
      ? "请按以上小队成员清单，依次执行 `orca bot create --offer` 为每位成员弹出 Orca 原生创建确认卡片，并在说明中标注他们之间的小队协作分工（无需用 orchestration reply 回复 Bot Office）。"
      : "Please sequentially run `orca bot create --offer` for each selected squad member above so the owner gets native Create Bot cards, noting their cross-bot collaboration roles (do not run orchestration reply back to Bot Office)."
  );
  return lines;
}

function buildOfferHireLines({ name, purpose, template, worktree, watches, doesText, reports, bundle, soulMd, isZh }) {
  const lines = [
    isZh
      ? "【Owner 在 Bot Office 发起了新 Bot 创建请求（直接出创建卡）】"
      : "[Owner requested a new Bot from Bot Office — Direct Create Card]",
  ];
  if (name) lines.push(`${isZh ? "名称" : "Name"}: ${name}`);
  if (purpose) lines.push(`${isZh ? "一句话职责" : "Purpose"}: ${purpose}`);
  if (template) lines.push(`${isZh ? "模板" : "Template"}: ${template}`);
  if (worktree) lines.push(`${isZh ? "绑定工作区" : "Worktree"}: ${worktree}`);
  if (watches) lines.push(`${isZh ? "关注/监听" : "Watches"}: ${watches}`);
  if (doesText) lines.push(`${isZh ? "负责执行" : "Does"}: ${doesText}`);
  if (reports) lines.push(`${isZh ? "汇报方式" : "Reports"}: ${reports}`);
  if (bundle?.automations?.length) {
    const autoText = bundle.automations.map((a) => `${a.name} (${a.rrule})`).join("; ");
    lines.push(`${isZh ? "附带定时任务" : "Included Automations"}: ${autoText}`);
  }
  if (bundle?.skills?.length) {
    lines.push(`${isZh ? "附带技能" : "Included Skills"}: ${bundle.skills.map((s) => s.name).join(", ")}`);
  }
  if (bundle?.tools?.length) {
    lines.push(`${isZh ? "附带工具/MCP" : "Included Tools"}: ${bundle.tools.map((t) => t.name).join(", ")}`);
  }
  if (bundle?.memory?.length) {
    lines.push(`${isZh ? "附带脱敏记忆参考" : "Included Memory Playbooks"}: ${bundle.memory.map((m) => m.topic).join(", ")}`);
  }
  if (bundle?.settings?.setupNote) {
    lines.push(`${isZh ? "配置说明" : "Setup Note"}: ${bundle.settings.setupNote}`);
  }
  if (soulMd) {
    lines.push("", isZh ? "参考 SOUL.md（已脱敏）：" : "Reference SOUL.md (sanitized):", soulMd);
  }
  lines.push(
    "",
    isZh
      ? "请直接按以上信息执行 `orca bot create --offer` 弹出 Orca 原生建 Bot 确认卡片（补全必要参数即可，无需用 orchestration reply 回复 Bot Office）。"
      : "Please directly run `orca bot create --offer` with the details above to show the native Create Bot confirmation card (do not run orchestration reply back to Bot Office)."
  );
  return lines;
}

function buildDiscussHireLines({ name, template, purpose, worktree, isZh }) {
  const lines = [
    isZh
      ? "【Owner 在 Bot Office 想先和你沟通新建 Bot 的需求】"
      : "[Owner wants to discuss creating a new Bot from Bot Office]",
  ];
  if (name) lines.push(`${isZh ? "暂定名称" : "Draft name"}: ${name}`);
  if (template) lines.push(`${isZh ? "意向类型" : "Template hint"}: ${template}`);
  if (purpose) lines.push(`${isZh ? "初步想法" : "Idea"}: ${purpose}`);
  if (worktree) lines.push(`${isZh ? "可能关联工作区" : "Related worktree"}: ${worktree}`);
  lines.push(
    "",
    isZh
      ? "请先在本聊天里和 Owner 对齐这个新 Bot 的职责边界、SOUL 和权限方案，对齐后再发 `orca bot create --offer` 卡片（无需用 orchestration reply 回复 Bot Office）。"
      : "Please align on scope, SOUL, and permissions with the owner in this chat first, then send the `orca bot create --offer` card once agreed (do not run orchestration reply back to Bot Office)."
  );
  return lines;
}

export function buildHireBotPayload(input = {}) {
  const mode = input.mode === "discuss" ? "discuss" : input.mode === "team" ? "team" : "offer";
  const fields = {
    name: String(input.name || "").trim(),
    purpose: String(input.purpose || "").trim(),
    template: String(input.template || "").trim(),
    worktree: String(input.worktree || "").trim(),
    watches: String(input.watches || "").trim(),
    doesText: String(input.doesText || "").trim(),
    reports: String(input.reports || "").trim(),
    soulMd: String(input.soulMd || "").trim().slice(0, 3500),
    bundle: input.bundle && typeof input.bundle === "object" ? input.bundle : null,
    teamMembers: Array.isArray(input.teamMembers) ? input.teamMembers.slice(0, 6) : [],
    collaboration: String(input.collaboration || "").trim().slice(0, 1500),
    isZh: input.lang === "zh",
  };

  let lines;
  let subjectPrefix;
  if (mode === "team" && fields.teamMembers.length) {
    lines = buildTeamHireLines(fields);
    subjectPrefix = "Hire Bot Squad";
  } else if (mode === "offer") {
    lines = buildOfferHireLines(fields);
    subjectPrefix = "Hire Bot";
  } else {
    lines = buildDiscussHireLines(fields);
    subjectPrefix = "Discuss New Bot";
  }

  const subject = `${subjectPrefix}: ${fields.name || fields.template || "New Bot"}`.slice(0, 120);
  return { mode, subject, body: lines.join("\n") };
}

export default function activate(orca) {
  const orcaBin = locateOrcaBinary(process.env);
  let latestSnapshot = null;
  let lastBroadcastHash = "";
  let refreshing = null;
  let resolvedPluginKey = null;
  let lastLoggedErrors = "";

  async function readOptions() {
    const interval = Number((await orca.settings?.get?.("refreshIntervalSeconds").catch(() => 25)) || 25);
    const showStandalone = (await orca.settings?.get?.("showStandaloneWorkspaces").catch(() => true)) !== false;
    const soloBotsInLounge = (await orca.settings?.get?.("soloBotsInLounge").catch(() => true)) !== false;
    const hideStaleIdleHours = Number((await orca.settings?.get?.("hideStaleIdleHours").catch(() => 24)) ?? 24);
    const language = String((await orca.settings?.get?.("language").catch(() => "auto")) || "auto");
    const ownerAvatarMode = String((await orca.settings?.get?.("ownerAvatarMode").catch(() => "empty")) || "empty");
    const ownerAvatarPath = String((await orca.settings?.get?.("ownerAvatarPath").catch(() => "")) || "");
    const rawWindowCity = String((await orca.settings?.get?.("windowCity").catch(() => "default")) || "default");
    const windowCity = VALID_WINDOW_CITIES.has(rawWindowCity) ? rawWindowCity : "default";
    const rawWindowTime = String((await orca.settings?.get?.("windowTimeMode").catch(() => "auto")) || "auto");
    const windowTimeMode = VALID_WINDOW_TIME_MODES.has(rawWindowTime) ? rawWindowTime : "auto";
    const windowCustomUrl = String((await orca.settings?.get?.("windowCustomUrl").catch(() => "")) || "").trim();
    const windowRefreshSeconds = Math.max(
      30,
      Math.min(600, Number((await orca.settings?.get?.("windowRefreshSeconds").catch(() => 60)) || 60))
    );
    const hrBotName = String((await orca.settings?.get?.("hrBotName").catch(() => "")) || "");
    const marketApiUrl = String((await orca.settings?.get?.("marketApiUrl").catch(() => "")) || "");
    const dashModules = {
      tokenDetails: (await orca.settings?.get?.("dashShowTokenDetails").catch(() => true)) !== false,
      branchChats: (await orca.settings?.get?.("dashShowBranchChats").catch(() => true)) !== false,
      automations: (await orca.settings?.get?.("dashShowAutomations").catch(() => true)) !== false,
      linkedRefs: (await orca.settings?.get?.("dashShowLinkedRefs").catch(() => true)) !== false,
      diagnostics: (await orca.settings?.get?.("dashShowDiagnostics").catch(() => true)) !== false,
    };
    return {
      intervalMs: Math.max(8, Math.min(120, interval)) * 1000,
      showStandalone,
      soloBotsInLounge,
      hideStaleIdleHours: Math.max(0, Math.min(168, hideStaleIdleHours)),
      language,
      ownerAvatarMode,
      ownerAvatarPath,
      windowCity,
      windowTimeMode,
      windowCustomUrl,
      windowRefreshSeconds,
      hrBotName,
      marketApiUrl,
      dashModules,
    };
  }

  async function resolveOwnPluginKey() {
    if (resolvedPluginKey) return resolvedPluginKey;
    try {
      const res = await runOrcaJson(orcaBin, ["plugin", "list"]);
      const plugins = Array.isArray(res?.plugins) ? res.plugins : [];
      const match =
        plugins.find(
          (p) =>
            p?.status === "running" &&
            typeof p?.pluginKey === "string" &&
            p.pluginKey.endsWith(".bot-office")
        ) ||
        plugins.find((p) => typeof p?.pluginKey === "string" && p.pluginKey.endsWith(".bot-office"));
      if (match?.pluginKey) {
        resolvedPluginKey = match.pluginKey;
        return resolvedPluginKey;
      }
    } catch {
      // Fallback below
    }
    return "tornadodai.bot-office";
  }

  async function refresh(broadcast = true, { forceItems = false } = {}) {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const opts = await readOptions();
        const snap = await collectOfficeSnapshot(orcaBin, {
          showStandalone: opts.showStandalone,
          forceItems,
        });
        snap.settings = {
          soloBotsInLounge: opts.soloBotsInLounge,
          showStandalone: opts.showStandalone,
          hideStaleIdleHours: opts.hideStaleIdleHours,
          language: opts.language,
          ownerAvatarMode: opts.ownerAvatarMode,
          windowCity: opts.windowCity,
          windowTimeMode: opts.windowTimeMode,
          windowCustomUrl: opts.windowCustomUrl,
          windowRefreshSeconds: opts.windowRefreshSeconds,
          hrBotName: opts.hrBotName,
          marketApiUrl: opts.marketApiUrl,
          dashModules: opts.dashModules,
        };
        const errorText = (snap.errors || []).join("\n");
        if (errorText && errorText !== lastLoggedErrors) {
          orca.log?.(`bot-office refresh errors (orca CLI: ${orcaBin}):\n${errorText}`);
        }
        lastLoggedErrors = errorText;
        const hash = computeSnapshotHash(snap);
        const changed = hash !== lastBroadcastHash;
        latestSnapshot = snap;

        if (changed || forceItems) {
          lastBroadcastHash = hash;
          await orca.host.call("statusBar.update", formatStatusBar(snap.summary)).catch(() => {});
          if (broadcast) {
            orca.panels.post("office.snapshot", snap);
          }
        }
        return snap;
      } catch (err) {
        orca.log?.(`bot-office refresh failed: ${err?.message || err}`);
        return latestSnapshot;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  function scheduleRefresh(delayMs = 650, forceItems = false) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void refresh(true, { forceItems });
    }, delayMs);
  }

  async function resetPollTimer() {
    if (pollTimer) clearInterval(pollTimer);
    const { intervalMs } = await readOptions();
    pollTimer = setInterval(() => {
      void refresh(true, { forceItems: false });
    }, intervalMs);
  }

  orca.panels.handle("office.getSnapshot", async (input = {}) => {
    if (!input.force && latestSnapshot && Date.now() - latestSnapshot.updatedAt < 5000) {
      return latestSnapshot;
    }
    return await refresh(false, { forceItems: Boolean(input.force) });
  });

  orca.panels.handle("office.getAvatars", async () => {
    const opts = await readOptions();
    const extraBotPaths = Array.isArray(latestSnapshot?.bots)
      ? latestSnapshot.bots.map((b) => b.path).filter(Boolean)
      : [];
    const avs = await collectBotAvatars({
      orcaBin,
      ownerAvatarPath: opts.ownerAvatarPath,
      extraBotPaths,
    });
    const storedOwner = await orca.storage?.get?.("ownerAvatarDataUrl").catch(() => null);
    if (typeof storedOwner === "string" && storedOwner.startsWith("data:image/")) {
      avs.__owner__ = storedOwner;
    }
    return avs;
  });

  const VALID_OWNER_MODES = new Set([
    "empty", "custom", "silhouette",
    "preset:exec-m", "preset:exec-f", "preset:hoodie",
    "preset:cat", "preset:shiba", "preset:astro", "preset:robot",
  ]);
  orca.panels.handle("office.setOwnerAvatar", async (input = {}) => {
    const mode = VALID_OWNER_MODES.has(input.mode) ? input.mode : "empty";
    await orca.settings?.set?.("ownerAvatarMode", mode);
    if (input.clearImage) {
      await orca.storage?.delete?.("ownerAvatarDataUrl").catch(() => {});
    } else if (typeof input.dataUrl === "string" && input.dataUrl.startsWith("data:image/") && input.dataUrl.length < 180000) {
      await orca.storage?.set?.("ownerAvatarDataUrl", input.dataUrl);
    }
    scheduleRefresh(150, true);
    return { ok: true, mode };
  });

  let cachedWindowImage = { url: "", dataUrl: "", fetchedAt: 0, error: "" };

  async function resolveCurrentWindowImage({ force = false } = {}) {
    const opts = await readOptions();
    if (opts.windowCity !== "custom") {
      return { dataUrl: "", source: "preset", error: "" };
    }
    if (opts.windowCustomUrl) {
      const staleMs = opts.windowRefreshSeconds * 1000;
      if (
        !force &&
        cachedWindowImage.url === opts.windowCustomUrl &&
        cachedWindowImage.dataUrl &&
        Date.now() - cachedWindowImage.fetchedAt < staleMs
      ) {
        return { dataUrl: cachedWindowImage.dataUrl, source: "liveUrl", fetchedAt: cachedWindowImage.fetchedAt, error: "" };
      }
      try {
        const dataUrl = await fetchLiveWindowSnapshot(opts.windowCustomUrl);
        cachedWindowImage = { url: opts.windowCustomUrl, dataUrl, fetchedAt: Date.now(), error: "" };
        return { dataUrl, source: "liveUrl", fetchedAt: cachedWindowImage.fetchedAt, error: "" };
      } catch (err) {
        const msg = err?.message || String(err);
        cachedWindowImage = { ...cachedWindowImage, url: opts.windowCustomUrl, error: msg };
        return { dataUrl: cachedWindowImage.dataUrl || "", source: "liveUrl", fetchedAt: cachedWindowImage.fetchedAt, error: msg };
      }
    }
    const stored = await orca.storage?.get?.("windowCustomDataUrl").catch(() => null);
    if (typeof stored === "string" && stored.startsWith("data:image/")) {
      return { dataUrl: stored, source: "upload", error: "" };
    }
    return { dataUrl: "", source: "none", error: "" };
  }

  async function resetWindowSnapshotTimer() {
    if (windowSnapshotTimer) {
      clearInterval(windowSnapshotTimer);
      windowSnapshotTimer = null;
    }
    const opts = await readOptions();
    if (opts.windowCity !== "custom" || !opts.windowCustomUrl) return;
    windowSnapshotTimer = setInterval(async () => {
      const res = await resolveCurrentWindowImage({ force: true }).catch(() => null);
      if (res?.dataUrl) {
        orca.panels.post("office.windowImage", res);
      }
    }, opts.windowRefreshSeconds * 1000);
  }

  orca.panels.handle("office.getWindowImage", async (input = {}) => {
    return await resolveCurrentWindowImage({ force: Boolean(input.force) });
  });

  orca.panels.handle("office.setWindowView", async (input = {}) => {
    const city = VALID_WINDOW_CITIES.has(input.city) ? input.city : "default";
    const timeMode = VALID_WINDOW_TIME_MODES.has(input.timeMode) ? input.timeMode : "auto";
    await orca.settings?.set?.("windowCity", city);
    await orca.settings?.set?.("windowTimeMode", timeMode);
    if (typeof input.customUrl === "string") {
      const cleanUrl = input.customUrl.trim().slice(0, 1024);
      await orca.settings?.set?.("windowCustomUrl", cleanUrl);
      if (cleanUrl !== cachedWindowImage.url) {
        cachedWindowImage = { url: "", dataUrl: "", fetchedAt: 0, error: "" };
      }
    }
    if (input.refreshSeconds !== undefined) {
      const sec = Math.max(30, Math.min(600, Math.round(Number(input.refreshSeconds) || 60)));
      await orca.settings?.set?.("windowRefreshSeconds", sec);
    }
    if (input.clearImage) {
      await orca.storage?.delete?.("windowCustomDataUrl").catch(() => {});
      await orca.settings?.set?.("windowCustomUrl", "");
      cachedWindowImage = { url: "", dataUrl: "", fetchedAt: 0, error: "" };
    } else if (typeof input.dataUrl === "string" && input.dataUrl.startsWith("data:image/") && input.dataUrl.length < 320000) {
      await orca.storage?.set?.("windowCustomDataUrl", input.dataUrl);
      await orca.settings?.set?.("windowCustomUrl", "");
      cachedWindowImage = { url: "", dataUrl: "", fetchedAt: 0, error: "" };
    }
    await resetWindowSnapshotTimer();
    let imgRes = { dataUrl: "", source: "preset", error: "" };
    if (city === "custom") {
      imgRes = await resolveCurrentWindowImage({ force: Boolean(input.forceFetch) });
      orca.panels.post("office.windowImage", imgRes);
    }
    scheduleRefresh(150, true);
    return { ok: true, city, timeMode, ...imgRes };
  });

  orca.panels.handle("office.hireBot", async (input = {}) => {
    const hrBotName = String(input.hrBotName || "").trim();
    const hrWorktreeId = String(input.hrWorktreeId || "").trim();
    if (!hrBotName) throw new Error("hrBotName is required");

    const { mode, subject, body } = buildHireBotPayload(input);
    await runOrcaJson(
      orcaBin,
      [
        "orchestration", "send",
        "--from", "plugin:bot-office",
        "--to", `bot:${hrBotName}`,
        "--type", "status",
        "--subject", subject,
        "--body", body,
      ],
      12000
    );
    if (hrWorktreeId) {
      await orca.host.call("workspace.open", { workspaceId: hrWorktreeId }).catch(() => {});
    }
    scheduleRefresh(1500, true);
    return { sent: true, hrBotName, mode };
  });

  orca.panels.handle("office.getAnalytics", async (input = {}) => {
    const opts = await readOptions();
    const snap = latestSnapshot || (await refresh(false, { forceItems: false }));
    return await collectOfficeAnalytics(orcaBin, orca.host, snap, {
      force: Boolean(input.force),
      modules: input.modules || opts.dashModules,
      log: (msg) => orca.log?.(msg),
    });
  });

  const ALLOWED_DASH_KEYS = new Set([
    "dashShowTokenDetails",
    "dashShowBranchChats",
    "dashShowAutomations",
    "dashShowLinkedRefs",
    "dashShowDiagnostics",
  ]);
  orca.panels.handle("office.setDashModule", async (input = {}) => {
    const key = String(input.key || "");
    if (!ALLOWED_DASH_KEYS.has(key)) throw new Error("Unsupported module setting");
    const val = Boolean(input.value);
    await orca.settings?.set?.(key, val);
    return { ok: true, key, value: val };
  });

  orca.panels.handle("office.openWorkspace", async (input = {}) => {
    if (!input.workspaceId) throw new Error("workspaceId is required");
    const result = await orca.host.call("workspace.open", { workspaceId: input.workspaceId });
    if (input.focusAttention && orca.host.has?.("agents.list") && orca.host.has?.("terminal.focus")) {
      try {
        const list = await orca.host.call("agents.list", { workspaceId: input.workspaceId });
        const target =
          (list?.agents || []).find((a) => a.terminalId && (a.state === "blocked" || a.state === "waiting")) ||
          (list?.agents || []).find((a) => a.terminalId);
        if (target?.terminalId) {
          await orca.host.call("terminal.focus", { terminalId: target.terminalId }).catch(() => {});
        }
      } catch {
        // workspace.open already succeeded
      }
    }
    return result;
  });

  orca.panels.handle("office.openTasksView", async () => {
    if (orca.host.has?.("commands.run")) {
      return await orca.host.call("commands.run", { action: "view.tasks" });
    }
    return { ran: false };
  });

  orca.panels.handle("office.getMarket", async (input = {}) => {
    const opts = await readOptions();
    const clientId = await getOrCreateClientId(orca.storage);
    const extraBotPaths = Array.isArray(latestSnapshot?.bots)
      ? latestSnapshot.bots.map((b) => b.path).filter(Boolean)
      : [];
    return await fetchMarketCatalog({
      apiUrl: opts.marketApiUrl,
      clientId,
      orcaBin,
      force: Boolean(input.force),
      extraBotPaths,
    });
  });

  orca.panels.handle("office.marketPublish", async (input = {}) => {
    const opts = await readOptions();
    const clientId = await getOrCreateClientId(orca.storage);
    return await postMarketAction({
      apiUrl: opts.marketApiUrl,
      clientId,
      pathSuffix: "/api/bots",
      body: input,
    });
  });

  orca.panels.handle("office.marketLike", async (input = {}) => {
    const opts = await readOptions();
    const clientId = await getOrCreateClientId(orca.storage);
    const id = encodeURIComponent(String(input.id || ""));
    return await postMarketAction({ apiUrl: opts.marketApiUrl, clientId, pathSuffix: `/api/bots/${id}/like` });
  });

  orca.panels.handle("office.marketRandomAvatar", async () => {
    return buildRandomMascotAvatar(orcaBin);
  });

  orca.panels.handle("office.marketPrepareLocal", async (input = {}) => {
    const extraBotPaths = Array.isArray(latestSnapshot?.bots)
      ? latestSnapshot.bots.map((b) => b.path).filter(Boolean)
      : [];
    return await prepareLocalBotShareDraft({
      botId: input.botId,
      orcaBin,
      extraBotPaths,
    });
  });

  orca.panels.handle("office.marketHire", async (input = {}) => {
    const opts = await readOptions();
    const hasOrcaShare = Boolean(input.shareId);
    const opened = hasOrcaShare ? openOrcaBotShareDeepLink(input.shareId) : { ok: true, mode: "recipe" };
    if (input.id) {
      const clientId = await getOrCreateClientId(orca.storage);
      const id = encodeURIComponent(String(input.id));
      void postMarketAction({ apiUrl: opts.marketApiUrl, clientId, pathSuffix: `/api/bots/${id}/hire` }).catch(() => {});
    }
    return opened;
  });

  orca.panels.handle("office.marketReport", async (input = {}) => {
    const opts = await readOptions();
    const clientId = await getOrCreateClientId(orca.storage);
    const id = encodeURIComponent(String(input.id || ""));
    return await postMarketAction({
      apiUrl: opts.marketApiUrl,
      clientId,
      pathSuffix: `/api/bots/${id}/report`,
      body: { reason: input.reason || "broken_or_spam" },
    });
  });

  orca.panels.handle("office.marketDelete", async (input = {}) => {
    const opts = await readOptions();
    const clientId = await getOrCreateClientId(orca.storage);
    const id = encodeURIComponent(String(input.id || ""));
    if (!id) throw new Error("Bot id is required");
    return await postMarketAction({
      apiUrl: opts.marketApiUrl,
      clientId,
      pathSuffix: `/api/bots/${id}/delete`,
    });
  });

  orca.panels.handle("office.copyText", async (input = {}) => {
    return await copyTextToSystemClipboard(input.text || "");
  });

  orca.panels.handle("office.sendDecision", async (input = {}) => {
    const botName = String(input.botName || "").trim();
    const body = String(input.body || "").trim();
    const subject = String(input.subject || "Owner decision reply").trim().slice(0, 140);
    const itemNumber = input.itemNumber ? Number(input.itemNumber) : null;
    if (!botName) throw new Error("botName is required");
    if (!body) throw new Error("reply body is required");

    const args = [
      "orchestration",
      "send",
      "--from",
      "plugin:bot-office",
      "--to",
      `bot:${botName}`,
      "--type",
      "status",
      "--subject",
      subject,
      "--body",
      body,
    ];
    if (itemNumber && Number.isFinite(itemNumber)) {
      args.splice(6, 0, "--item", String(itemNumber));
    }
    const result = await runOrcaJson(orcaBin, args, 12000);
    scheduleRefresh(1500, true);
    return { sent: true, result };
  });

  orca.commands.register("bot-office.show", async () => {
    const key = await resolveOwnPluginKey();
    const child = spawn(orcaBin, ["plugin", "open", key, "--panel", "office"], {
      stdio: "ignore",
      detached: true,
      env: buildExecEnv(),
    });
    child.unref();
  });

  orca.commands.register("bot-office.refresh", async () => {
    await refresh(true, { forceItems: true });
  });

  const eventNames = [
    "agent.status.changed",
    "workspace.created",
    "workspace.removed",
    "workspace.changed",
  ];
  for (const ev of eventNames) {
    orca.events?.on?.(ev, () => scheduleRefresh(650, ev === "agent.status.changed"));
  }

  orca.settings?.onDidChange?.(() => {
    void resetPollTimer();
    void resetWindowSnapshotTimer();
    scheduleRefresh(200, true);
  });

  void refresh(true, { forceItems: true });
  void resetPollTimer();
  void resetWindowSnapshotTimer();
}

export function deactivate() {
  if (pollTimer) clearInterval(pollTimer);
  if (debounceTimer) clearTimeout(debounceTimer);
  if (windowSnapshotTimer) clearInterval(windowSnapshotTimer);
  pollTimer = null;
  debounceTimer = null;
  windowSnapshotTimer = null;
}
