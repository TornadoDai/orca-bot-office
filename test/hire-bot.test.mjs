import assert from "node:assert/strict";
import test from "node:test";
import { buildHireBotPayload } from "../worker/main.mjs";

test("buildHireBotPayload preserves team mode and formats squad prompt + subject", () => {
  const payload = buildHireBotPayload({
    mode: "team",
    lang: "zh",
    name: "全栈研发小队",
    purpose: "协同负责 PR 审查与自动化发布",
    collaboration: "PR 审查官 -> 发布官",
    teamMembers: [
      {
        name: "PR 审查官",
        role: "质量把关",
        agentHint: "claude",
        purpose: "盯 PR diff 与 CI 回归",
        automations: [{ name: "每日巡检", rrule: "FREQ=DAILY;BYHOUR=9" }],
        skills: [{ name: "code-review" }],
        tools: [{ name: "github-mcp" }],
        memory: [{ topic: "review-checklist" }],
        soulMd: "Focus on correctness and security.",
      },
      {
        name: "发布官",
        role: "发版值守",
        agentHint: "codex",
        purpose: "整理 Changelog 并打 tag",
      },
    ],
  });

  assert.equal(payload.mode, "team");
  assert.equal(payload.subject, "Hire Bot Squad: 全栈研发小队");
  assert.match(payload.body, /Bot 组合小队（共 2 位）/);
  assert.match(payload.body, /小队名称: 全栈研发小队/);
  assert.match(payload.body, /协作分工与交接流程: PR 审查官 -> 发布官/);
  assert.match(payload.body, /--- 1\. PR 审查官 \(质量把关\) \[claude\] ---/);
  assert.match(payload.body, /--- 2\. 发布官 \(发版值守\) \[codex\] ---/);
  assert.match(payload.body, /code-review/);
  assert.match(payload.body, /github-mcp/);
  assert.match(payload.body, /orca bot create --offer/);
});

test("buildHireBotPayload supports team mode in English", () => {
  const payload = buildHireBotPayload({
    mode: "team",
    lang: "en",
    name: "Release Squad",
    purpose: "Audit and ship releases safely",
    teamMembers: [
      { name: "Reviewer", agentHint: "claude", purpose: "Review PRs" },
      { name: "Shipper", agentHint: "codex", purpose: "Cut releases" },
    ],
  });

  assert.equal(payload.mode, "team");
  assert.equal(payload.subject, "Hire Bot Squad: Release Squad");
  assert.match(payload.body, /\[Owner hired a Bot Squad \(2 Bots\) from Bot Talent Market\]/);
  assert.match(payload.body, /sequentially run `orca bot create --offer`/);
});

test("buildHireBotPayload handles offer, discuss, and default modes", () => {
  const offer = buildHireBotPayload({
    mode: "offer",
    lang: "en",
    name: "CI Watcher",
    purpose: "Track CI failures",
    bundle: { skills: [{ name: "ci-triage" }] },
  });
  assert.equal(offer.mode, "offer");
  assert.equal(offer.subject, "Hire Bot: CI Watcher");
  assert.match(offer.body, /Direct Create Card/);
  assert.match(offer.body, /Included Skills: ci-triage/);

  const discuss = buildHireBotPayload({
    mode: "discuss",
    lang: "zh",
    name: "排障助手",
    purpose: "先讨论权限范围",
  });
  assert.equal(discuss.mode, "discuss");
  assert.equal(discuss.subject, "Discuss New Bot: 排障助手");
  assert.match(discuss.body, /先和你沟通新建 Bot 的需求/);

  const fallback = buildHireBotPayload({
    mode: "unknown",
    lang: "en",
    name: "Fallback Bot",
  });
  assert.equal(fallback.mode, "offer");
  assert.equal(fallback.subject, "Hire Bot: Fallback Bot");
});
