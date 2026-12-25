import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearTokenUsageCache,
  collectLocalTokenUsage,
  getTokenUsageCacheStats,
  parseAgyTranscriptBuffer,
  parsePiSessionBuffer,
  queryDailyUsageRange,
  queryLastNDaysUsage,
} from "../worker/orca-token-usage.mjs";

// Note: All JSONL and dailyAggregates inputs below are synthetic fixtures (构造样本)
// modeled on native Orca / Antigravity / Pi local log schemas.

test("parseAgyTranscriptBuffer extracts token lines, skips escaped content strings, and handles huge >8KB lines", () => {
  const hugeThinking = "x".repeat(10_000);
  const lines = [
    // Normal PLANNER_RESPONSE line (构造)
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-24T04:00:00Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 1000,
      cache_read_tokens: 9000,
      output_tokens: 500,
    }),
    // Huge >8KB line hitting fast header extraction path (构造)
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-24T05:00:00Z",
      model: "gemini-4-neon-high",
      input_tokens: 2000,
      cache_read_tokens: 8000,
      output_tokens: 300,
      thinking: hugeThinking,
    }),
    // Missing model falls back to "antigravity" (构造)
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-25T02:00:00Z",
      input_tokens: 500,
      cache_read_tokens: 0,
      output_tokens: 100,
    }),
    // USER_INPUT containing escaped \"input_tokens\" inside content MUST NOT be counted (构造)
    JSON.stringify({
      type: "USER_INPUT",
      created_at: "2026-12-25T03:00:00Z",
      content: 'Please parse "input_tokens": 9999999 and "output_tokens": 888888',
    }),
    "{malformed jsonl line",
  ].join("\n");

  const rows = parseAgyTranscriptBuffer(Buffer.from(lines, "utf8"));
  assert.equal(rows.length, 3);
  const neonX = rows.find((r) => r.model === "gemini-4-neon-xhigh");
  assert.equal(neonX.totalTokens, 10_500);
  assert.equal(neonX.cacheReadTokens, 9_000);
  assert.equal(neonX.totalInputForCache, 10_000);

  const neonH = rows.find((r) => r.model === "gemini-4-neon-high");
  assert.equal(neonH.totalTokens, 10_300);
  assert.equal(neonH.cacheReadTokens, 8_000);

  const fallback = rows.find((r) => r.model === "antigravity");
  assert.equal(fallback.totalTokens, 600);
});

test("parsePiSessionBuffer parses message.usage, top-level usage, and component sum fallback", () => {
  const lines = [
    JSON.stringify({ type: "session", timestamp: "2026-12-23T08:00:00Z" }),
    // Explicit totalTokens (构造)
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-23T09:00:00Z",
      message: {
        model: "deepseek-v4.1-flash",
        usage: { input: 400, output: 100, cacheRead: 1500, cacheWrite: 0, totalTokens: 2000 },
      },
    }),
    // Missing totalTokens -> sum of input + output + cacheRead + cacheWrite + reasoning (构造)
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-24T10:00:00Z",
      usage: { input: 300, output: 50, cacheRead: 600, cacheWrite: 50, reasoning: 20 },
    }),
  ].join("\n");

  const rows = parsePiSessionBuffer(Buffer.from(lines, "utf8"));
  assert.equal(rows.length, 2);
  const ds = rows.find((r) => r.model === "deepseek-v4.1-flash");
  assert.equal(ds.totalTokens, 2000);
  assert.equal(ds.cacheReadTokens, 1500);
  assert.equal(ds.totalInputForCache, 1900);

  const fb = rows.find((r) => r.model === "pi");
  assert.equal(fb.totalTokens, 1020);
  assert.equal(fb.totalInputForCache, 950);
});

test("collectLocalTokenUsage deduplicates AGY sessions by cid, ignores transcript_full.jsonl, honors 180d cutoff, and caches/invalidates incrementally", () => {
  clearTokenUsageCache();
  const now = new Date("2026-12-25T12:00:00").getTime();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orca-tok-usage-test-"));
  const userDataDir = path.join(tmpRoot, "orca");
  const fakeHome = path.join(tmpRoot, "home");

  try {
    // 1) Claude dailyAggregates (构造)
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, "orca-claude-usage.json"),
      JSON.stringify({
        dailyAggregates: [
          { day: "2026-12-24", model: "claude-opus-5-6", inputTokens: 1000, outputTokens: 200, cacheReadTokens: 8000, cacheWriteTokens: 0 },
        ],
      })
    );

    // 2) Duplicate AGY session cid-dup in BOTH Orca agy-sessions AND ~/.gemini/antigravity/brain (构造)
    const orcaLogDir = path.join(userDataDir, "agy-sessions", "acct-1", "brain", "cid-dup", ".system_generated", "logs");
    const cliLogDir = path.join(fakeHome, ".gemini", "antigravity", "brain", "cid-dup", ".system_generated", "logs");
    fs.mkdirSync(orcaLogDir, { recursive: true });
    fs.mkdirSync(cliLogDir, { recursive: true });

    const agyOlder = JSON.stringify({ created_at: "2026-12-24T04:00:00Z", model: "gemini-4-neon-high", input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 500 });
    const agyNewer = agyOlder + "\n" + JSON.stringify({ created_at: "2026-12-25T02:00:00Z", model: "gemini-4-neon-xhigh", input_tokens: 2000, cache_read_tokens: 8000, output_tokens: 1000 });
    const olderFile = path.join(orcaLogDir, "transcript.jsonl");
    const newerFile = path.join(cliLogDir, "transcript.jsonl");
    fs.writeFileSync(olderFile, agyOlder);
    fs.writeFileSync(newerFile, agyNewer);
    const oldTime = new Date(now - 60_000);
    const newTime = new Date(now - 10_000);
    fs.utimesSync(olderFile, oldTime, oldTime);
    fs.utimesSync(newerFile, newTime, newTime);

    // transcript_full.jsonl MUST NEVER be read (构造)
    fs.writeFileSync(
      path.join(cliLogDir, "transcript_full.jsonl"),
      JSON.stringify({ created_at: "2026-12-25T02:00:00Z", model: "must-not-read", input_tokens: 999_999_999, cache_read_tokens: 0, output_tokens: 0 })
    );

    // Stale >180d file MUST be skipped by mtime cutoff (构造)
    const staleDir = path.join(fakeHome, ".gemini", "antigravity", "brain", "cid-stale", ".system_generated", "logs");
    fs.mkdirSync(staleDir, { recursive: true });
    const staleFile = path.join(staleDir, "transcript.jsonl");
    fs.writeFileSync(staleFile, JSON.stringify({ created_at: "2026-12-25T01:00:00Z", model: "stale-model", input_tokens: 77777, cache_read_tokens: 0, output_tokens: 0 }));
    const ancient = new Date(now - 200 * 86_400_000);
    fs.utimesSync(staleFile, ancient, ancient);

    // 3) Pi session file (构造)
    const piDir = path.join(fakeHome, ".pi", "agent", "sessions", "proj-1");
    fs.mkdirSync(piDir, { recursive: true });
    const piFile = path.join(piDir, "s1.jsonl");
    fs.writeFileSync(
      piFile,
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-25T03:00:00Z",
        message: { model: "kimi-k3", usage: { input: 500, output: 100, cacheRead: 2400, cacheWrite: 0, totalTokens: 3000 } },
      })
    );

    const r1 = collectLocalTokenUsage({ nowMs: now, userDataDir, homedir: fakeHome });
    assert.equal(r1.hasLocalData, true);
    assert.equal(r1.excludesAntigravity, false);
    assert.deepEqual(r1.sources.sort(), ["antigravity", "claude", "pi"]);
    // Claude: 9,200; AGY (deduped newer only): 5,500 + 11,000 = 16,500; Pi: 3,000 -> total 28,700
    assert.equal(r1.totals14d.totalTokens, 28_700);
    assert.ok(!r1.byModel.some((m) => m.model === "must-not-read"));
    assert.ok(!r1.byModel.some((m) => m.model === "stale-model"));
    assert.ok(getTokenUsageCacheStats().entries >= 3);

    // Warm cache hit returns identical result
    const r2 = collectLocalTokenUsage({ nowMs: now, userDataDir, homedir: fakeHome });
    assert.equal(r2.totals14d.totalTokens, 28_700);

    // Cache invalidation when Pi file grows
    fs.appendFileSync(
      piFile,
      "\n" + JSON.stringify({
        type: "message",
        timestamp: "2026-12-25T04:00:00Z",
        message: { model: "kimi-k3", usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200 } },
      })
    );
    const r3 = collectLocalTokenUsage({ nowMs: now, userDataDir, homedir: fakeHome });
    assert.equal(r3.totals14d.totalTokens, 29_900);

    // Custom date range query + auto-swap when start > end + engine filter
    const qSwapped = queryDailyUsageRange(r3, { startDay: "2026-12-25", endDay: "2026-12-25", engineFilter: "all" });
    assert.equal(qSwapped.swapped, false);
    assert.equal(qSwapped.days.length, 1);
    // On 12-25: AGY 11,000 + Pi 4,200 = 15,200
    assert.equal(qSwapped.totals.totalTokens, 15_200);

    const qInverted = queryDailyUsageRange(r3, { startDay: "2026-12-25", endDay: "2026-12-24", engineFilter: "antigravity" });
    assert.equal(qInverted.swapped, true);
    assert.equal(qInverted.days.length, 2);
    assert.equal(qInverted.totals.totalTokens, 16_500);
    assert.deepEqual(qInverted.engines, ["antigravity"]);
    assert.equal(qInverted.byModel[0].model, "gemini-4-neon-xhigh");

    // Custom last-N-days slicing (including bounds clamping 1..180 and engine filter)
    const q1d = queryLastNDaysUsage(r3, { days: 1, nowMs: now, engineFilter: "all" });
    assert.equal(q1d.requestedDays, 1);
    assert.equal(q1d.days.length, 1);
    assert.equal(q1d.totals.totalTokens, 15_200);

    const q20d = queryLastNDaysUsage(r3, { days: 20, nowMs: now, engineFilter: "antigravity" });
    assert.equal(q20d.requestedDays, 20);
    assert.equal(q20d.days.length, 20);
    assert.equal(q20d.totals.totalTokens, 16_500);

    const qClampedLow = queryLastNDaysUsage(r3, { days: -5, nowMs: now });
    assert.equal(qClampedLow.requestedDays, 1);
    const qClampedHigh = queryLastNDaysUsage(r3, { days: 999, nowMs: now });
    assert.equal(qClampedHigh.requestedDays, 180);
    assert.equal(qClampedHigh.days.length, 180);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    clearTokenUsageCache();
  }
});
