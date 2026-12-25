import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import {
  clearAttributionCache,
  enrichSessionUsageWithLocal,
  readAgySessionAttribution,
} from "../worker/orca-session-attribution.mjs";
import {
  clearTokenDeltaCache,
  collectClaudeDeltaUsage,
  collectCodexDeltaUsage,
  parseClaudeJsonlBuffer,
  parseCodexJsonlBuffer,
} from "../worker/orca-token-delta.mjs";
import {
  clearTokenUsageCache,
  collectLocalTokenUsage,
} from "../worker/orca-token-usage.mjs";

// Note: All JSONL, SQLite, and session inputs below are synthetic fixtures (构造样本)
// modeled on native Orca / Claude / Codex / Antigravity / Pi local schemas.

test("parseClaudeJsonlBuffer deduplicates streaming message.id/requestId chunks and filters > lastScanCompletedAt", () => {
  const cursorMs = Date.parse("2026-12-25T06:00:00.000Z");
  const lines = [
    // Message completed BEFORE lastScanCompletedAt -> MUST be excluded (构造)
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-25T05:50:00.000Z",
      requestId: "req_old",
      message: {
        id: "msg_old",
        model: "claude-opus-5-6",
        usage: { input_tokens: 100, output_tokens: 500, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 },
      },
    }),
    // Streaming message spanning 3 chunks with same message.id -> count ONLY final/max usage once (构造)
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-25T06:10:00.000Z",
      requestId: "req_stream",
      message: {
        id: "msg_stream_1",
        model: "claude-opus-5-6",
        usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 },
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-25T06:10:01.000Z",
      requestId: "req_stream",
      message: {
        id: "msg_stream_1",
        model: "claude-opus-5-6",
        usage: { input_tokens: 10, output_tokens: 180, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 },
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-25T06:10:02.000Z",
      requestId: "req_stream",
      message: {
        id: "msg_stream_1",
        model: "claude-opus-5-6",
        usage: { input_tokens: 10, output_tokens: 490, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 },
      },
    }),
    // Message without message.id -> falls back to requestId deduplication (构造)
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-25T06:20:00.000Z",
      requestId: "req_fallback_1",
      message: {
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 50, output_tokens: 100, cache_read_tokens: 200, cache_write_tokens: 50 },
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-25T06:20:01.000Z",
      requestId: "req_fallback_1",
      message: {
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 50, output_tokens: 300, cache_read_tokens: 200, cache_write_tokens: 50 },
      },
    }),
  ].join("\n");

  const items = parseClaudeJsonlBuffer(Buffer.from(lines, "utf8"), { afterMs: cursorMs });
  assert.equal(items.length, 2);
  const m1 = items.find((x) => x.model === "claude-opus-5-6");
  // 10 + 490 + 1000 + 500 = 2000 (not 3x!)
  assert.equal(m1.totalTokens, 2000);
  assert.equal(m1.outputTokens, 490);
  assert.equal(m1.cacheReadTokens, 1000);
  assert.equal(m1.cacheWriteTokens, 500);

  const m2 = items.find((x) => x.model === "claude-sonnet-4-6");
  // 50 + 300 + 200 + 50 = 600
  assert.equal(m2.totalTokens, 600);
});

test("parseCodexJsonlBuffer tracks turn_context model, skips repeated total_token_usage status ticks, and filters > afterMs", () => {
  const cursorMs = Date.parse("2026-12-25T06:00:00.000Z");
  const lines = [
    JSON.stringify({ type: "turn_context", timestamp: "2026-12-25T05:55:00.000Z", payload: { model: "gpt-6.3-astra" } }),
    // Before cursor -> excluded (构造)
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-25T05:56:00.000Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 },
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, total_tokens: 1100 },
        },
      },
    }),
    // After cursor -> counted (构造)
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-25T06:05:00.000Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 200, total_tokens: 2200 },
          total_token_usage: { input_tokens: 3000, cached_input_tokens: 2300, output_tokens: 300, total_tokens: 3300 },
        },
      },
    }),
    // Duplicate status tick with identical total_token_usage -> MUST be skipped (构造)
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-25T06:05:05.000Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 200, total_tokens: 2200 },
          total_token_usage: { input_tokens: 3000, cached_input_tokens: 2300, output_tokens: 300, total_tokens: 3300 },
        },
      },
    }),
    // Model switches in new turn_context (构造)
    JSON.stringify({ type: "turn_context", timestamp: "2026-12-25T06:10:00.000Z", payload: { model: "openai/codex-auto-review" } }),
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-25T06:11:00.000Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 50 },
          total_token_usage: { input_tokens: 3500, cached_input_tokens: 2700, output_tokens: 350, total_tokens: 3850 },
        },
      },
    }),
  ].join("\n");

  const items = parseCodexJsonlBuffer(Buffer.from(lines, "utf8"), { afterMs: cursorMs });
  assert.equal(items.length, 2);
  assert.equal(items[0].model, "gpt-6.3-astra");
  assert.equal(items[0].totalTokens, 2200);
  assert.equal(items[0].cacheReadTokens, 1500);
  assert.equal(items[0].inputTokens, 500);

  assert.equal(items[1].model, "codex-auto-review");
  assert.equal(items[1].totalTokens, 550);
  assert.equal(items[1].cacheReadTokens, 400);
});

test("collectLocalTokenUsage merges Claude/Codex live delta (including subagents) without double-counting and falls back to 14d when usage JSON is missing", () => {
  clearTokenUsageCache();
  clearTokenDeltaCache();
  const now = Date.parse("2026-12-25T10:00:00.000Z");
  const lastScan = Date.parse("2026-12-25T08:00:00.000Z");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orca-delta-e2e-"));
  const userDataDir = path.join(tmpRoot, "orca");
  const fakeHome = path.join(tmpRoot, "home");

  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    // Orca snapshots scanned at 08:00Z (构造)
    fs.writeFileSync(
      path.join(userDataDir, "orca-claude-usage.json"),
      JSON.stringify({
        scanState: { lastScanCompletedAt: lastScan },
        dailyAggregates: [
          { day: "2026-12-25", model: "claude-opus-5-6", worktreeId: "wt-bot-a", inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0 },
        ],
      })
    );
    fs.writeFileSync(
      path.join(userDataDir, "orca-codex-usage.json"),
      JSON.stringify({
        scanState: { lastScanCompletedAt: lastScan },
        dailyAggregates: [
          { day: "2026-12-25", model: "gpt-6.3-astra", worktreeId: "wt-bot-b", inputTokens: 2000, cachedInputTokens: 1500, outputTokens: 100, totalTokens: 2100 },
        ],
      })
    );

    // Claude main session + subagent JSONL with events before & after 08:00Z (构造)
    const cSubDir = path.join(fakeHome, ".claude", "projects", "proj-a", "sess-1", "subagents");
    fs.mkdirSync(cSubDir, { recursive: true });
    const cSubFile = path.join(cSubDir, "agent-1.jsonl");
    fs.writeFileSync(
      cSubFile,
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-25T07:30:00.000Z",
          message: { id: "m_before", model: "claude-opus-5-6", usage: { input_tokens: 99999, output_tokens: 1, cache_read_input_tokens: 0 } },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-25T09:15:00.000Z",
          message: { id: "m_after", model: "claude-opus-5-6", usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 400 } },
        }),
      ].join("\n")
    );
    fs.utimesSync(cSubFile, new Date(now - 60_000), new Date(now - 60_000));

    // Codex session JSONL with event after 08:00Z (构造)
    const xDir = path.join(fakeHome, ".codex", "sessions", "2026", "12", "25");
    fs.mkdirSync(xDir, { recursive: true });
    const xFile = path.join(xDir, "rollout-1.jsonl");
    fs.writeFileSync(
      xFile,
      [
        JSON.stringify({ type: "turn_context", timestamp: "2026-12-25T09:00:00.000Z", payload: { model: "gpt-6.3-astra" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-25T09:20:00.000Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 500, total_tokens: 3500 },
              total_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 500, total_tokens: 3500 },
            },
          },
        }),
      ].join("\n")
    );
    fs.utimesSync(xFile, new Date(now - 60_000), new Date(now - 60_000));

    const res = collectLocalTokenUsage({ nowMs: now, userDataDir, homedir: fakeHome });
    // Claude: 2000 (snapshot) + 1000 (delta after 08:00Z) = 3000; Codex: 2100 + 3500 = 5600 -> total 8600
    assert.equal(res.totals14d.totalTokens, 8600);
    assert.equal(res.deltaInfo.claudeDeltaTokens, 1000);
    assert.equal(res.deltaInfo.codexDeltaTokens, 3500);
    assert.equal(res.deltaInfo.claudeFullScan, false);
    assert.equal(res.deltaInfo.codexFullScan, false);

    // Verify hourly24 captured exact local hours for delta events
    const hrLocal = new Date("2026-12-25T09:15:00.000Z").getHours();
    assert.equal(res.hourly24[hrLocal].tokens, 4500);

    // Fallback test when orca-claude-usage.json is missing -> scans 14d full (both before & after 08:00Z)
    const fallbackClaude = collectClaudeDeltaUsage({
      claudeProjectsDir: path.join(fakeHome, ".claude", "projects"),
      lastScanCompletedAt: null,
      usageFileExists: false,
      nowMs: now,
    });
    assert.equal(fallbackClaude.fullScan, true);
    assert.equal(fallbackClaude.deltaTokens, 101_000);

    const fallbackCodex = collectCodexDeltaUsage({
      codexSessionsDir: path.join(fakeHome, ".codex", "sessions"),
      lastScanCompletedAt: null,
      usageFileExists: false,
      nowMs: now,
    });
    assert.equal(fallbackCodex.fullScan, true);
    assert.equal(fallbackCodex.deltaTokens, 3500);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    clearTokenUsageCache();
    clearTokenDeltaCache();
  }
});

test("readAgySessionAttribution + enrichSessionUsageWithLocal backfill AGY/Codex/Claude attribution, unify heatmap28d & hourly24, and degrade without node:sqlite", async () => {
  clearAttributionCache();
  const { DatabaseSync } = await import("node:sqlite");
  const now = new Date("2026-12-25T16:00:00").getTime();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orca-attr-test-"));
  const userDataDir = path.join(tmpRoot, "orca");
  const fakeHome = path.join(tmpRoot, "home");

  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    // 1) Synthetic agent-session-domain.db (构造)
    const domainDb = new DatabaseSync(path.join(userDataDir, "agent-session-domain.db"));
    domainDb.exec("CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)");
    domainDb
      .prepare("INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)")
      .run(
        "sess-agy-bot1",
        JSON.stringify({
          provider: "antigravity",
          location: { workspaceId: "folder:bot-agy-home" },
          launchDirectory: "/tmp/bots/agy-bot",
          conversationName: "Home",
          providerHandleChain: [
            { handle: { agent: "antigravity", nativeId: "cid-1" } },
            { handle: { agent: "antigravity", nativeId: "cid-2" } },
          ],
        })
      );
    domainDb.close();

    // 2) Synthetic conversation_summaries.db (构造)
    const sumDir = path.join(fakeHome, ".gemini", "antigravity");
    fs.mkdirSync(sumDir, { recursive: true });
    const sumDb = new DatabaseSync(path.join(sumDir, "conversation_summaries.db"));
    sumDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT)");
    sumDb
      .prepare("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)")
      .run("cid-1", "Deploy Pipeline Check", '["file:///tmp/bots/agy-bot"]');
    sumDb
      .prepare("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)")
      .run("cid-unlinked", "Worker Standalone Fix", '["file:///tmp/bots/agy-worker-1"]');
    sumDb.close();

    const attr = await readAgySessionAttribution({ userDataDir, homedir: fakeHome });
    assert.equal(attr.available, true);
    assert.deepEqual(attr.sessionToCids.get("sess-agy-bot1").cids, ["cid-1", "cid-2"]);
    assert.equal(attr.cidToSummary.get("cid-unlinked").title, "Worker Standalone Fix");

    // 3) Synthetic localTokenUsage + rawSessions (构造)
    const bots = [
      { id: "bot-agy", name: "AgyLead", agent: "antigravity", worktreeId: "folder:bot-agy-home", path: "/tmp/bots/agy-bot", workers: [{ worktreeId: "repo::/tmp/bots/agy-worker-1", path: "/tmp/bots/agy-worker-1" }] },
      { id: "bot-claude", name: "ClaudeLead", agent: "claude", worktreeId: "folder:bot-claude-home", path: "/tmp/bots/claude-bot", workers: [] },
    ];
    const localHourly = Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: hour === 14 ? 900_000 : 0, messages: hour === 14 ? 12 : 0, sessions: 0, byEngine: hour === 14 ? { antigravity: 900_000 } : {} }));
    const localTokenUsage = {
      hasLocalData: true,
      excludesAntigravity: false,
      dailyAll: [
        { day: "2026-12-23", totalTokens: 5_000_000, byEngine: { antigravity: 3_000_000, claude: 2_000_000 } },
        { day: "2026-12-25", totalTokens: 2_200_000, byEngine: { antigravity: 900_000, codex: 1_000_000, pi: 300_000 } },
      ],
      byEngine: [
        { agent: "antigravity", totalTokens: 900_000 },
        { agent: "claude", totalTokens: 2_000_000 },
        { agent: "codex", totalTokens: 1_000_000 },
        { agent: "pi", totalTokens: 300_000 },
      ],
      hourly24: localHourly,
      deltaInfo: { claudeLastScanAt: now - 3600_000, codexLastScanAt: now - 3600_000, claudeDeltaTokens: 0, codexDeltaTokens: 0, claudeFullScan: false, codexFullScan: false },
      _attribution: {
        agySessions: [
          { cid: "cid-1", totalTokens: 500_000, tokens14d: 500_000, stepCount: 10, updatedAt: now - 1000, model: "gemini-4-neon-high" },
          { cid: "cid-2", totalTokens: 150_000, tokens14d: 150_000, stepCount: 4, updatedAt: now - 500, model: "gemini-4-neon-high" },
          { cid: "cid-unlinked", totalTokens: 250_000, tokens14d: 250_000, stepCount: 6, updatedAt: now - 2000, model: "gemini-4-neon-xhigh" },
        ],
        worktreeTotals14d: {
          claude: [{ worktreeId: "folder:bot-claude-home", tokens: 2_000_000 }],
          codex: [{ worktreeId: "folder:bot-claude-home", tokens: 1_000_000 }],
        },
      },
    };

    const rawSessions = [
      // Host returned 0 tokens for AGY session -> MUST be backfilled with cid-1 + cid-2 = 650,000
      { sessionId: "sess-agy-bot1", agent: "antigravity", workspaceId: "folder:bot-agy-home", title: "Home", totalTokens: 0, messageCount: 0, updatedAt: now - 500 },
      // Host returned partial 800k Claude tokens for ClaudeLead -> aligned to 2M via Math.max (no double count!)
      { sessionId: "sess-claude-1", agent: "claude", workspaceId: "folder:bot-claude-home", title: "Refactor API", totalTokens: 800_000, messageCount: 20, updatedAt: new Date("2026-12-25T10:30:00").getTime() },
    ];

    const enriched = enrichSessionUsageWithLocal({
      sessionAvailable: true,
      rawSessions,
      localTokenUsage,
      agyAttribution: attr,
      bots,
      nowMs: now,
    });

    // Heatmap28d peak day MUST match localTokenUsage.dailyAll peak day (2026-12-23 = 5,000,000)
    const hmPeak = enriched.heatmap28d.reduce((b, d) => (d.tokens > (b?.tokens || 0) ? d : b), null);
    assert.equal(hmPeak.key, "2026-12-23");
    assert.equal(hmPeak.tokens, 5_000_000);
    assert.equal(enriched.heatmap28d.find((d) => d.key === "2026-12-25").tokens, 2_200_000);

    // Hourly24 includes AGY local hour 14 (900k) AND pre-scan Claude hour 10 (800k) without dropping either
    assert.equal(enriched.hourly24[14].tokens, 900_000);
    assert.equal(enriched.hourly24[10].tokens, 800_000);

    // Team rankings: AgyLead gets cid-1 (500k) + cid-2 (150k) + cid-unlinked via worker path (250k) = 900k (no double count!)
    assert.equal(enriched.byTeamMap.get("bot-agy").tokens, 900_000);
    // ClaudeLead gets max(800k, 2M) Claude + 1M Codex = 3,000,000 (not 3.8M!)
    assert.equal(enriched.byTeamMap.get("bot-claude").tokens, 3_000_000);

    // Engine chips include all 4 engines: claude, codex, antigravity, pi
    const engMap = new Map(enriched.byEngine.map((e) => [e.agent, e.tokens]));
    assert.equal(engMap.get("antigravity"), 900_000);
    assert.equal(engMap.get("claude"), 2_000_000);
    assert.equal(engMap.get("codex"), 1_000_000);
    assert.equal(engMap.get("pi"), 300_000);

    // Heavy sessions include backfilled AGY sessions with real titles
    const agyTop = enriched.topSessions.find((s) => s.sessionId === "sess-agy-bot1");
    assert.equal(agyTop.tokens, 650_000);
    assert.equal(agyTop.teamId, "bot-agy");
    assert.ok(enriched.topSessions.some((s) => s.title === "Worker Standalone Fix" && s.tokens === 250_000));

    // Graceful degradation when node:sqlite is unavailable
    const degraded = await readAgySessionAttribution({
      userDataDir,
      homedir: fakeHome,
      sqliteLoader: async () => {
        throw new Error("ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite");
      },
    });
    assert.equal(degraded.available, false);
    assert.equal(degraded.cidToRecord.size, 0);
    assert.equal(degraded.cidToSummary.size, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    clearAttributionCache();
  }
});

test("Subscription quota history defaults to 2d window with MM-DD HH:mm ticks, 2d|7d|All|Custom controls, and zh/en i18n parity", () => {
  const ctx = vm.createContext({ window: {}, Date, Math, Number, String, Array, Object, Map, Set, parseInt, isFinite });
  for (const rel of ["panel/i18n.js", "panel/dashboard-usage-charts.js", "panel/dashboard-usage.js"]) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    vm.runInContext(src, ctx, { filename: rel });
  }

  const { OFFICE_I18N, OfficeDashboardUsage, OfficeDashboardUsageCharts } = ctx.window;

  // 1) zh & en i18n keys must match 100%
  assert.deepEqual(Object.keys(OFFICE_I18N.zh).sort(), Object.keys(OFFICE_I18N.en).sort());
  assert.equal(OFFICE_I18N.zh.uqRange2d, "2天");
  assert.equal(OFFICE_I18N.en.uqRange2d, "2d");

  // 2) Default history range is "2d"
  assert.equal(OfficeDashboardUsage.getState().historyRange, "2d");

  // 3) filterPointsByRange("2d") keeps only points within 2 * 86400 seconds (构造)
  const nowSec = Math.floor(Date.now() / 1000);
  const pts = [
    [nowSec - 5 * 86400, 10, null],
    [nowSec - 3 * 86400, 20, null],
    [nowSec - 36 * 3600, 35, null],
    [nowSec - 6 * 3600, 60, null],
    [nowSec - 600, 75, null],
  ];
  const filtered2d = OfficeDashboardUsageCharts.filterPointsByRange(pts, "2d");
  assert.equal(filtered2d.length, 3);
  assert.equal(filtered2d[0][1], 35);

  const filtered7d = OfficeDashboardUsageCharts.filterPointsByRange(pts, "7d");
  assert.equal(filtered7d.length, 5);

  // 4) Rendered history drawer highlights 2天/2d first and uses HH:mm axis ticks
  OfficeDashboardUsage.setState({ expandedAccountId: "claude:default" });
  const mockQuotas = {
    available: true,
    accounts: [
      {
        id: "claude:default",
        provider: "claude",
        displayName: "Claude",
        active: true,
        windows: [{ id: "weekly", label: "7d Weekly", usedPercent: 75, leftPercent: 25 }],
        history: { weekly: { bucketId: "weekly", windowMinutes: 10080, points: pts } },
      },
    ],
  };
  const htmlZh = OfficeDashboardUsage.renderAccountQuotasCard(mockQuotas, {}, OFFICE_I18N.zh);
  assert.match(htmlZh, /class="uq-seg-btn active" data-uq-range="2d">2天<\/button>/);
  assert.ok(htmlZh.indexOf('data-uq-range="2d"') < htmlZh.indexOf('data-uq-range="7d"'));
  assert.ok(htmlZh.indexOf('data-uq-range="7d"') < htmlZh.indexOf('data-uq-range="all"'));
  assert.ok(htmlZh.indexOf('data-uq-range="all"') < htmlZh.indexOf('data-uq-range="custom"'));
  // High-resolution MM-DD HH:mm X-axis tick present
  assert.match(htmlZh, />\d{2}-\d{2} \d{2}:\d{2}<\/text>/);

  const htmlEn = OfficeDashboardUsage.renderAccountQuotasCard(mockQuotas, {}, OFFICE_I18N.en);
  assert.match(htmlEn, /class="uq-seg-btn active" data-uq-range="2d">2d<\/button>/);
});
