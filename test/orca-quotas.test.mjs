import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PROVIDER_SPECS,
  aggregateLocalDailyUsage,
  collectLocalTokenUsage,
  collectOrcaQuotas,
  computeWindowPace,
  parseAccountListResult,
  parseUsageReadingsObject,
  resolveOrcaUserDataDir,
} from "../worker/orca-quotas.mjs";

// Note on test fixtures:
// - Schema shapes match real `orca account list --json`, `orca-usage-readings.json`,
//   `orca-claude-usage.json`, and `orca-codex-usage.json` observed on macOS Orca runtime,
//   with anonymized/synthetic values (构造样本) so no personal emails or tokens enter the repo.

test("resolveOrcaUserDataDir resolves macOS, Windows, Linux, and explicit override paths", () => {
  assert.equal(
    resolveOrcaUserDataDir({ platform: "darwin", homedir: "/Users/alice", env: {} }),
    "/Users/alice/Library/Application Support/orca"
  );
  assert.equal(
    resolveOrcaUserDataDir({ platform: "win32", homedir: "C:\\Users\\alice", env: { APPDATA: "D:\\AppData\\Roaming" } }),
    "D:\\AppData\\Roaming\\orca"
  );
  assert.equal(
    resolveOrcaUserDataDir({ platform: "win32", homedir: "C:\\Users\\alice", env: {} }),
    "C:\\Users\\alice\\AppData\\Roaming\\orca"
  );
  assert.equal(
    resolveOrcaUserDataDir({ platform: "linux", homedir: "/home/alice", env: { XDG_CONFIG_HOME: "/home/alice/.xdg" } }),
    "/home/alice/.xdg/orca"
  );
  assert.equal(
    resolveOrcaUserDataDir({ platform: "linux", homedir: "/home/alice", env: {} }),
    "/home/alice/.config/orca"
  );
  assert.equal(
    resolveOrcaUserDataDir({ platform: "darwin", homedir: "/Users/alice", userDataDir: "/tmp/custom-orca" }),
    "/tmp/custom-orca"
  );
});

test("PROVIDER_SPECS covers all 14 Orca rate-limit providers", () => {
  assert.equal(PROVIDER_SPECS.length, 14);
  const providers = new Set(PROVIDER_SPECS.map((s) => s.provider));
  for (const expected of [
    "claude",
    "codex",
    "antigravity",
    "gemini",
    "cursor",
    "copilot",
    "opencode-go",
    "kimi",
    "minimax",
    "grok",
    "zcode",
    "muse",
    "deepseek",
    "mistral-vibe",
  ]) {
    assert.ok(providers.has(expected), `missing provider ${expected}`);
  }
});

test("computeWindowPace classifies exhausted, fast (+depletesInMs), steady, spare, and expired windows", () => {
  const now = 1_800_000_000_000;
  const hourMs = 3_600_000;
  const weekMs = 7 * 24 * hourMs;

  // 1) Exhausted (构造)
  const exh = computeWindowPace({ usedPercent: 100, windowMinutes: 10080, resetsAt: now + 24 * hourMs }, now);
  assert.equal(exh.status, "exhausted");
  assert.equal(exh.depletesInMs, null);

  // 2) Fast burn: 20% time elapsed, 55% used -> projected to deplete before reset (构造)
  const fast = computeWindowPace({ usedPercent: 55, windowMinutes: 10080, resetsAt: now + weekMs * 0.8 }, now);
  assert.equal(fast.status, "fast");
  assert.equal(fast.elapsedPct, 20);
  assert.ok(fast.depletesInMs > 0 && fast.depletesInMs < weekMs * 0.8);

  // 3) Steady: 45% elapsed, 48% used (构造)
  const steady = computeWindowPace({ usedPercent: 48, windowMinutes: 10080, resetsAt: now + weekMs * 0.55 }, now);
  assert.equal(steady.status, "steady");

  // 4) Spare: 60% elapsed, 15% used (构造)
  const spare = computeWindowPace({ usedPercent: 15, windowMinutes: 10080, resetsAt: now + weekMs * 0.4 }, now);
  assert.equal(spare.status, "spare");

  // 5) Expired window returns null (构造)
  assert.equal(computeWindowPace({ usedPercent: 40, windowMinutes: 300, resetsAt: now - 1000 }, now), null);
});

test("parseAccountListResult parses all 14 providers, filters signed-out slots, deduplicates multi-accounts, and enriches metadata", () => {
  const now = 1_798_169_409_000;
  // Synthetic fixture (构造样本) modeled directly on real `orca account list --json` output structure
  const fixture = {
    codex: {
      accounts: [],
      activeAccountId: null,
      systemDefault: { hasAuth: true, email: "codex-active@example.com", providerAccountId: "codex-sub-1" },
    },
    antigravity: {
      accounts: [
        { id: "agy-uuid-1", email: "agy-main@example.com" },
        { id: "agy-uuid-2", email: "agy-alt@example.com" },
      ],
      activeAccountId: "agy-uuid-1",
    },
    rateLimits: {
      claude: {
        provider: "claude",
        status: "ok",
        planType: "pro",
        session: { usedPercent: 26, windowMinutes: 300, resetsAt: now + 1_200_000, resetDescription: "11:50 AM" },
        weekly: { usedPercent: 53, windowMinutes: 10080, resetsAt: now + 458_991_000, resetDescription: "Wed 7:00 PM" },
        updatedAt: now,
      },
      codex: {
        provider: "codex",
        status: "ok",
        planType: "prolite",
        session: null,
        weekly: { usedPercent: 100, windowMinutes: 10080, resetsAt: now + 153_094_000 },
        extraUsage: { balance: 60509.03, unit: "credits", unlimited: false, enabled: true },
        updatedAt: now,
      },
      antigravity: {
        provider: "antigravity",
        status: "ok",
        buckets: [
          { id: "gemini-weekly", name: "Gemini Models · Weekly", usedPercent: 3, windowMinutes: 10080, resetsAt: now + 170_374_000 },
          { id: "gemini-5h", name: "Gemini Models · Five Hour", usedPercent: 13, windowMinutes: 300, resetsAt: now + 3_866_000 },
          { id: "3p-weekly", name: "Claude and GPT models", usedPercent: 100, windowMinutes: 10080, resetsAt: now + 7_857_000 },
        ],
        usageMetadata: { account: { id: "agy-uuid-1", email: "agy-main@example.com" } },
        updatedAt: now - 1000,
      },
      // Signed-out / CLI-missing providers that MUST be filtered out
      gemini: { provider: "gemini", status: "unavailable", error: null, session: null, weekly: null },
      cursor: { provider: "cursor", status: "unavailable", error: "No Cursor sign-in", usageMetadata: { failureKind: "missing-credentials" } },
      copilot: { provider: "copilot", status: "unavailable", error: "No GitHub Copilot CLI sign-in", usageMetadata: { failureKind: "missing-credentials" } },
      opencodeGo: { provider: "opencode-go", status: "unavailable", error: "No API key", usageMetadata: { failureKind: "missing-credentials" } },
      kimi: { provider: "kimi", status: "unavailable", error: "Not signed in to Kimi Code" },
      minimax: { provider: "minimax", status: "unavailable", usageMetadata: { failureKind: "missing-credentials" } },
      grok: { provider: "grok", status: "unavailable", error: null },
      zcode: { provider: "zcode", status: "unavailable", usageMetadata: { failureKind: "missing-credentials" } },
      muse: { provider: "muse", status: "unavailable", usageMetadata: { failureKind: "cli-unavailable" } },
      // Logged-in DeepSeek with prepaidBalance only (MUST be kept)
      deepseek: { provider: "deepseek", status: "ok", prepaidBalance: { balance: 42.5, currency: "CNY" }, updatedAt: now },
      // Logged-in Mistral Vibe with transient HTTP error (MUST be kept)
      mistralVibe: { provider: "mistral-vibe", status: "error", error: "Upstream 503 temporary outage", updatedAt: now },

      // Multi-account arrays: agy-uuid-1 duplicates rateLimits.antigravity -> deduped; agy-uuid-2 kept as inactive
      antigravityAccounts: [
        {
          accountId: "agy-uuid-1",
          email: "agy-main@example.com",
          active: true,
          rateLimits: {
            provider: "antigravity",
            status: "ok",
            buckets: [
              { id: "gemini-weekly", name: "Gemini Models · Weekly", usedPercent: 3, windowMinutes: 10080, resetsAt: now + 170_374_000 },
              { id: "gemini-5h", name: "Gemini Models · Five Hour", usedPercent: 13, windowMinutes: 300, resetsAt: now + 3_866_000 },
              { id: "3p-weekly", name: "Claude and GPT models", usedPercent: 100, windowMinutes: 10080, resetsAt: now + 7_857_000 },
            ],
            updatedAt: now,
          },
        },
        {
          accountId: "agy-uuid-2",
          email: "agy-alt@example.com",
          active: false,
          rateLimits: {
            provider: "antigravity",
            status: "ok",
            buckets: [{ id: "gemini-weekly", name: "Gemini Models · Weekly", usedPercent: 20, windowMinutes: 10080, resetsAt: now + 200_000_000 }],
            updatedAt: now,
          },
        },
      ],
      inactiveAntigravityReads: [
        // Duplicate of agy-uuid-2 -> must merge cleanly without creating a 3rd antigravity card
        {
          accountId: "agy-uuid-2",
          email: "agy-alt@example.com",
          active: false,
          rateLimits: {
            provider: "antigravity",
            status: "ok",
            buckets: [{ id: "gemini-weekly", usedPercent: 20, windowMinutes: 10080, resetsAt: now + 200_000_000 }],
            updatedAt: now - 5000,
          },
        },
      ],
      inactiveClaudeAccounts: [
        {
          accountId: "claude-backup-1",
          email: "claude-backup@example.com",
          active: false,
          planType: "max",
          rateLimits: {
            provider: "claude",
            status: "ok",
            weekly: { usedPercent: 12, windowMinutes: 10080, resetsAt: now + 500_000_000 },
          },
        },
      ],
      inactiveCodexAccounts: [],
    },
  };

  const readings = parseUsageReadingsObject({
    version: 1,
    series: {
      "local|antigravity|agy-uuid-1|gemini-weekly": { windowMinutes: 10080, points: [[1798000000, 1, 1798339783], [1798168684, 3, 1798339783]] },
      "local|antigravity|agy-uuid-1|3p-5h": { windowMinutes: 300, points: [[1798010000, 50, 1798034570], [1798018628, 99, 1798034570]] },
      "local|claude|default|session": { windowMinutes: 300, points: [[1798160000, 10, 1798170600], [1798168779, 26, 1798170600]] },
      "local|codex|default|weekly": { windowMinutes: 10080, points: [[1798100000, 80, 1798322503], [1798165326, 100, 1798322503]] },
    },
  });

  const parsed = parseAccountListResult(fixture, { nowMs: now, historySeries: readings });
  assert.equal(parsed.available, true);
  // Active: claude, codex, antigravity(agy-uuid-1), deepseek, mistral-vibe (5) + Inactive: claude-backup-1, agy-uuid-2 (2) = 7
  assert.equal(parsed.accounts.length, 7);
  assert.equal(parsed.summary.activeAccounts, 5);
  assert.equal(parsed.summary.highUsageAccounts, 2); // codex 100%, agy-uuid-1 3p-weekly 100%

  const claudeActive = parsed.accounts.find((a) => a.provider === "claude" && a.active);
  const claudeInactive = parsed.accounts.find((a) => a.provider === "claude" && !a.active);
  assert.equal(claudeActive.windows[0].usedPercent, 26);
  assert.equal(claudeActive.windows[0].leftPercent, 74);
  assert.equal(claudeActive.history.session.points.length, 2);
  // `default` series MUST NOT leak to inactive Claude account
  assert.deepEqual(claudeInactive.history, {});

  const codexAcct = parsed.accounts.find((a) => a.provider === "codex");
  assert.equal(codexAcct.email, "codex-active@example.com");
  assert.equal(codexAcct.extraUsage.balance, 60509.03);
  assert.equal(codexAcct.history.weekly.points.length, 2);

  const agyAccounts = parsed.accounts.filter((a) => a.provider === "antigravity");
  assert.equal(agyAccounts.length, 2);
  const agyMain = agyAccounts.find((a) => a.accountId === "agy-uuid-1");
  // History-only bucket 3p-5h supplemented onto Antigravity main account
  const supplemented = agyMain.windows.find((w) => w.id === "3p-5h");
  assert.ok(supplemented, "expected 3p-5h window supplemented from history");
  assert.equal(supplemented.fromHistory, true);
  assert.equal(supplemented.usedPercent, 99);
  assert.equal(supplemented.leftPercent, 1);

  assert.ok(parsed.accounts.some((a) => a.provider === "deepseek" && a.prepaidBalance.balance === 42.5));
  assert.ok(parsed.accounts.some((a) => a.provider === "mistral-vibe" && a.status === "error"));
});

test("parseUsageReadingsObject trims long series to 500 points and normalizes provider aliases", () => {
  // Synthetic 620-point series (构造样本)
  const pts = Array.from({ length: 620 }, (_, i) => [1798000000 + i * 60, i % 100, 1798500000]);
  const parsed = parseUsageReadingsObject({
    series: {
      "local|opencodeGo|default|weekly": { windowMinutes: 10080, points: pts },
    },
  });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].provider, "opencode-go");
  assert.equal(parsed[0].points.length, 500);
  assert.equal(parsed[0].points[0][0], 1798000000 + 120 * 60);
});

test("aggregateLocalDailyUsage & collectLocalTokenUsage aggregate Claude/Codex schemas, models, cache hit rate, and degrade gracefully", () => {
  const now = new Date("2026-12-25T12:00:00").getTime();
  // Synthetic dailyAggregates fixtures (构造样本) following exact Orca Claude & Codex schemas
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-quotas-test-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "orca-claude-usage.json"),
      JSON.stringify({
        sessions: [{ shouldNeverBeRead: true }],
        dailyAggregates: [
          {
            day: "2026-12-25",
            model: "claude/claude-opus-5-6",
            inputTokens: 100_000,
            outputTokens: 20_000,
            cacheReadTokens: 800_000,
            cacheWriteTokens: 100_000,
          },
          {
            day: "2026-12-14",
            model: "claude-opus-5-6",
            inputTokens: 50_000,
            outputTokens: 10_000,
            cacheReadTokens: 450_000,
            cacheWriteTokens: 0,
          },
          // Older than 14 days -> excluded from 14d window
          {
            day: "2026-11-01",
            model: "claude-sonnet-4",
            inputTokens: 9_000_000,
            outputTokens: 1_000_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ],
      })
    );
    fs.writeFileSync(
      path.join(tmpDir, "orca-codex-usage.json"),
      JSON.stringify({
        dailyAggregates: [
          {
            day: "2026-12-24",
            model: "gpt-6.3-astra",
            inputTokens: 1_000_000,
            cachedInputTokens: 900_000,
            outputTokens: 10_000,
            totalTokens: 1_010_000,
          },
        ],
      })
    );
    // Corrupt muse file must be silently ignored without breaking claude/codex
    fs.writeFileSync(path.join(tmpDir, "orca-muse-usage.json"), "{broken json");

    const res = collectLocalTokenUsage({ nowMs: now, userDataDir: tmpDir });
    assert.equal(res.hasLocalData, true);
    assert.deepEqual(res.sources.sort(), ["claude", "codex"]);
    assert.equal(res.daily14d.length, 14);
    assert.equal(res.daily7d.length, 7);

    // Claude 12-25: 100k + 20k + 800k + 100k = 1,020,000; Claude 12-14: 510,000; Codex 12-24: 1,010,000 -> total 2,540,000
    assert.equal(res.totals14d.totalTokens, 2_540_000);
    assert.equal(res.totals14d.activeDays, 3);
    // Cache hit rate: (800k + 450k + 900k) / (1,000k + 500k + 1,000k) = 2150 / 2500 = 86.0%
    assert.equal(res.totals14d.cacheHitRate, 86);
    // Model prefix stripped & merged: claude-opus-5-6 = 1,530,000; gpt-6.3-astra = 1,010,000
    assert.equal(res.byModel[0].model, "claude-opus-5-6");
    assert.equal(res.byModel[0].totalTokens, 1_530_000);
    assert.equal(res.byModel[1].model, "gpt-6.3-astra");
    assert.equal(res.byModel[1].totalTokens, 1_010_000);

    // 7-day totals exclude 2026-12-14 -> 1,020,000 + 1,010,000 = 2,030,000
    assert.equal(res.totals7d.totalTokens, 2_030_000);
    assert.equal(res.byModel7d[0].totalTokens, 1_020_000);

    // Missing directory degrades gracefully
    const emptyRes = collectLocalTokenUsage({ nowMs: now, userDataDir: path.join(tmpDir, "nonexistent") });
    assert.equal(emptyRes.hasLocalData, false);
    assert.equal(emptyRes.totals14d.totalTokens, 0);

    // Oversized file guard skips safely
    const skipped = collectLocalTokenUsage({ nowMs: now, userDataDir: tmpDir, maxBytes: 10 });
    assert.equal(skipped.hasLocalData, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Direct pure helper check with empty object
  const zero = aggregateLocalDailyUsage({}, { nowMs: now });
  assert.equal(zero.hasLocalData, false);
});

test("collectOrcaQuotas catches CLI errors cleanly without throwing", async () => {
  const res = await collectOrcaQuotas("orca", {
    userDataDir: "/tmp/nonexistent-orca-dir-xyz",
    runJson: async () => {
      throw new Error("orca runtime offline");
    },
  });
  assert.equal(res.available, false);
  assert.deepEqual(res.accounts, []);
  assert.match(res.error, /orca runtime offline/);
});
