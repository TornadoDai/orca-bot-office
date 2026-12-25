# Bot Office 订阅额度与 Token 用量页重构设计文档

## 1. 目标与范围
将 Bot Office 仪表盘中的「用量分析 (`usage`)」分区整体重构为统一的 **订阅额度与 Token 用量中心**，参考 Magpie 的额度监控与可视化体验，同时 **100% 仅依赖 Orca 原生数据**（不读取 Magpie 等第三方工具的本地文件），保证零多源冲突且对所有 macOS / Windows / Linux 的 Orca 用户开箱即用。

- **在范围内**：
  - 覆盖 Orca `orca account list --json` 支持的全部 14 种平台及同平台多账号的实时订阅额度统计（默认展示**剩余 %**，支持一键切换**已用 %**）。
  - 跨平台只读解析 Orca 本地 `orca-usage-readings.json`，为每个账号提供可展开的纯 SVG 历史变化曲线（7d 周期曲线含重置虚线 + 5h 短窗脉冲 + 悬停精确读数）。
  - 升级 Token 用量统计：在 `worker/orca-token-usage.mjs` + `worker/orca-token-delta.mjs` + `worker/orca-session-attribution.mjs` 中只读聚合本地多引擎真实 Token（Orca `orca-claude-usage.json` / `orca-codex-usage.json` / `orca-muse-usage.json` 的 `dailyAggregates`，Claude `~/.claude/projects/*/*.jsonl` 与 `subagents/*.jsonl` 及 Codex `~/.codex/sessions/**/*.jsonl` 基于 `scanState.lastScanCompletedAt` 的实时增量补扫，Antigravity `transcript.jsonl` 按会话 `<cid>` 去重，以及 Pi `~/.pi/agent/sessions/*/*.jsonl`），保留 180 天 `dailyAll` 明细，并统一驱动 28 天热力图、24 小时多引擎时段分布，以及通过只读 `node:sqlite` 回填 Antigravity / Codex 团队与重度会话归属。
  - 重构 `usage` 分区为 4 张结构清晰、响应式、支持浅/深双主题与中英双语的模块卡，并全部纳入现有仪表盘模块开关抽屉。
- **不在范围内**：
  - 不读取 `~/.config/magpie/` 或任何非 Orca 数据源。
  - 不读取任何账号凭据、OAuth Token、Cookie 或 `antigravity-accounts/` / `claude-profiles/` 敏感文件。
  - 不修改大楼视图、列表视图、人才市场及 Orca 账号登录/切换流程。

## 2. 数据采集与归并契约（`worker/orca-quotas.mjs`）

### 2.1 Orca UserData 目录跨平台解析
按平台定位 Orca 数据目录（支持测试注入 `userDataDir`）：
- macOS: `~/Library/Application Support/orca`
- Windows: `%APPDATA%/orca`（缺省回退 `~/AppData/Roaming/orca`）
- Linux: `$XDG_CONFIG_HOME/orca` 或 `~/.config/orca`

### 2.2 实时订阅额度与多账号归一
通过 `runOrcaJson(orcaBin, ["account", "list"])` 采集 `result`：
- 遍历 `rateLimits` 下全部 14 种 provider 键：`claude`、`codex`、`antigravity`、`gemini`、`cursor`、`copilot`、`opencodeGo` (`opencode-go`)、`kimi`、`minimax`、`grok`、`zcode`、`muse`、`deepseek`、`mistralVibe` (`mistral-vibe`)。
- 同时展开多账号数组：`antigravityAccounts`、`inactiveClaudeAccounts`、`inactiveCodexAccounts`、`inactiveAntigravityReads`。
- **过滤规则**：仅展示「已登录且有有效读数或明确登录态错误」的账号，过滤掉 `status === "unavailable"` 且原因为 `missing-credentials` / `cli-unavailable`（未登录或未装 CLI）的空槽位；当所有账号均未登录时优雅呈现空态引导。
- **去重与主键**：按 `(provider, accountKey)` 去重，优先保留带完整 `email` / `accountId` / `active: true` 的记录；记录 `active` 标记以便同平台多账号区分当前激活账号。
- **窗口标准化**：每个账号产出统一 `windows[]`：
  - 若 `buckets` 非空（如 Antigravity 的 `gemini-weekly`、`gemini-5h`、`3p-weekly`），优先按 `buckets` 展示，同时补充历史序列里有读数但实时未返回的窗口（如 `3p-5h`），避免信息丢失；
  - 否则按 `session` (300m)、`weekly` (10080m)、`fableWeekly`、`monthly` 依次构建。
  - 每窗口统一字段：`{ id, label, group, windowMinutes, usedPercent, leftPercent, resetsAt, resetDescription, pace }`。
- **周期配速计算 (`pace`)**：
  - 对具备 `windowMinutes > 0` 且 `resetsAt > nowMs` 的窗口，计算时间已过比例 `elapsedPct = clamp(0, 100, ((windowMs - (resetsAt - nowMs)) / windowMs) * 100)`；
  - 与 `usedPercent` 对比得出状态：
    - `exhausted`: `usedPercent >= 100`
    - `fast`: `usedPercent >= 85` 或（`elapsedPct >= 10` 且 `usedPercent - elapsedPct >= 18`）
    - `steady`: 正常范围内
    - `spare`: 消耗远低于时间进度
  - 当消耗速度明显高于剩余时间配比时，附带预计提前耗尽提示（基于当前周期线性推算，仅供直观参考）。
- **额外余额**：保留 `extraUsage`（如 Codex credits 余额）、`prepaidBalance`、`apiSpend` 并在卡片底部展示。

### 2.3 历史时间序列匹配（`orca-usage-readings.json`）
- 读取 `series`，键格式为 `<scope>|<provider>|<accountId>|<bucketId>`（如 `local|antigravity|<uuid>|gemini-weekly`、`local|claude|default|session`、`local|codex|default|weekly`）。
- 匹配规则：
  - 精确匹配 `provider` + `accountId`；
  - 对 `accountId === "default"` 的序列，仅绑定到该 `provider` 当前 `active` 账号，不错误复制到 inactive 账号；
  - 若某 `provider` 存在 `orca-usage-readings.json` 序列但实时返回无 `accountId`，直接归属该 `provider` 主账号。
- 每个点保留 `[tsSec, usedPercent, resetAtSec | null]`，按窗口归入账号对象的 `history` 字段（控制单条序列最多保留最近 500 点防止 IPC 负载膨胀）。

### 2.4 多引擎本地按日 Token、实时增量补扫与模型/缓存聚合（`worker/orca-token-usage.mjs` & `worker/orca-token-delta.mjs`）
- 聚合 5 类原生本地数据：
  - `claude` / `codex` / `muse`：只读解析 Orca 数据目录下的 `orca-*-usage.json` 中的 `dailyAggregates`（不读取 `sessions` 原文），并读取 `scanState.lastScanCompletedAt` 作为增量水位线。
  - **Claude / Codex 实时增量补扫（`worker/orca-token-delta.mjs`）**：消除 Orca 后台扫描 1~2 小时滞后：
    - 扫描 `~/.claude/projects/*/*.jsonl` 与 `subagents/*.jsonl` 中 `mtimeMs >= lastScanCompletedAt - 60000` 的文件（缺失 `orca-claude-usage.json` 时回退扫描近 14 天），按 `message.id`（缺省用 `requestId`）严格去重取最终/最大 usage，仅累加最终时间戳 `> lastScanCompletedAt` 的增量；超大 JSONL（>4MB）自动采用向后分块尾扫，兼顾内存与冷扫耗时。
    - 扫描 `~/.codex/sessions/**/*.jsonl` 中 `mtimeMs >= lastScanCompletedAt - 60000` 的文件（支持 `YYYY/MM/DD` 目录剪枝），跟踪 `turn_context` 的 `model`，解析 `event_msg` `token_count` 的 `last_token_usage`（跳过连续重复 `total_token_usage` 状态帧），仅累加 `> lastScanCompletedAt` 的增量。
  - `antigravity`：只读扫描 `<orcaUserDataDir>/agy-sessions/*/brain/*/.system_generated/logs/transcript.jsonl` 与 `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`（绝不读 `transcript_full.jsonl`），按 `<cid>` 去重，同时记录每会话 `{ cid, totalTokens, tokens14d, stepCount, updatedAt, model }` 与按步本地小时分布。
  - `pi`：只读扫描 `~/.pi/agent/sessions/*/*.jsonl`，提取 `type === "message"` 且含 `usage` 的行及按步本地小时分布。
- **按文件增量缓存**：JSONL 文件按 `(filePath, mtimeMs, size)` 缓存在内存中（仅缓存聚合后的日/小时/模型数值，不留存正文/凭据），热刷新 `< 20ms`、冷扫 `< 600ms`。
- 输出近 180 天紧凑 `dailyAll`（仅含非零活跃日，单日携带 `byEngine` 与 `byModel`）以及近 14 天多引擎精确本地小时分布 `hourly24`。

### 2.5 热力图统一与 Antigravity / Codex 团队归属回填（`worker/orca-session-attribution.mjs`）
- **近 28 天热力图 (`heatmap28d`)**：直接由 `localTokenUsage.dailyAll` 驱动（覆盖全部本地引擎），保证热力图峰值日与每日色阶与「Token 消耗趋势」100% 同源一致；无本地数据时回退至 `agent.listSessions`。
- **24 小时用量峰值 (`hourly24`)**：以 Antigravity / Pi / Claude & Codex 实时日志的真实消息时间戳小时分布为主，并安全合并 `agent.listSessions` 中未重叠的扫描前 Claude/Codex 会话小时，不再遗漏 Antigravity。
- **Antigravity & Codex 团队/重度会话回填**：动态 `import("node:sqlite")`（`try/catch` 包裹，`readOnly: true` 并在 `finally` 关闭，不支持时静默降级），只读查询 `agent-session-domain.db`（`agent_session_records` 的 `providerHandleChain[].handle.nativeId` → `workspaceId` / `launchDirectory`）与 `conversation_summaries.db`（仅查 `conversation_id, title, workspace_uris` 文本列），将 `agent.listSessions` 中 `totalTokens === 0` 的 Antigravity 会话及未纳入 200 条上限的近 14 天 Antigravity 会话按 `<cid>` 去重回填，并结合 `orca-claude-usage.json` / `orca-codex-usage.json` 近 14 天 `worktreeId` 按 `(botId, engine)` 取 `Math.max` 对齐归属，杜绝重复累加。

## 3. 重构后的 UI 架构（`panel/dashboard-usage.js`）
所有新增与重构的「用量与额度」视图收口在 `panel/dashboard-usage.js`（及配套纯 SVG 图表模块 `panel/dashboard-usage-charts.js` 与样式表 `panel/dashboard-usage.css`，纯 SVG + 零 `backdrop-filter` + CSS 变量适配深浅双主题 + 遵循单文件 ≤ 800 行）。

`usage` 分类下重构为 **4 个可开关模块**（同步更新 `MODULE_GROUPS`、`orca-plugin.json` 设置与 `i18n.js` 中英双语）：
1. **`accountQuotas`（订阅账号额度总览 + 内联历史曲线，置顶）**：
   - 工具条：极简标题 + 账号数/告急角标 + 一键切换 **剩余 %（默认）/ 已用 %**。
   - 多账号卡片网格：中性细边框 + 7px 平台色点，`align-items: start` 消除卡片底部留白；仅提示偏快/已耗尽等关键状态，自动隐藏已过期的纯历史窗口。
   - **点击账号卡片展开纯 SVG 历史曲线**：头部内置时间窗切换（`2天 | 7天 | 全部 | 自定义`，默认选中 **`2天`**，因 `2天 <= 3天` 自动使用 `MM-DD HH:mm` 高分辨率刻度），选「自定义」后内联展示紧凑「近 [ N ] 天 ✓」（1~90 天，默认 5 天，按 Enter / 失焦 / change / 点击 ✓ 生效不吞焦点）；展示 7d 周期趋势（含周期重置虚线与周期内异常跳变红虚线）与 5h 短窗脉冲，支持悬停读数。
2. **`tokenOverview`（Token 消耗趋势与模型/缓存拆解）**：
   - 标题下无边框紧凑汇总行（总 Tokens · 缓存命中率 · 日均）+ 时间窗切换（`7天 | 14天 | 30天 | 自定义`，选「自定义」内联展示「近 [ N ] 天 ✓」，1~180 天默认 10 天）+ 多引擎堆叠柱状图（自动稀疏长区间 X 轴刻度）+ Top 5 模型 4px 占比条与缓存命中率；动态展示实际聚合引擎（如 `Claude / Codex / Antigravity / Pi`）。
3. **`usageHeatmap`（28 天活跃热力图 & 24 小时高峰分布）**：
   - 保留现有双卡布局，统一色阶与视觉层级。
4. **`tokenRankings`（团队消耗排行 / Top 重度会话双 Tab 合并卡）**：
   - 将原两张长列表合并为可切换 Tab（`按团队` / `重度会话`），点击仍可打开对应 Bot 详情卡。

所有模块继续响应顶栏的引擎筛选（`All / Claude / Antigravity / Codex / Pi` 等）和搜索框，筛选时只显示匹配平台/名称的账号与数据。

## 4. 验收标准
- `node --check` 校验所有修改与新增 `.mjs` / `.js` 文件无语法错误。
- `node --test` 跑通全仓既有及新增单元测试（`test/orca-quotas.test.mjs`），覆盖：14 平台与多账号解析、未登录过滤、default/UUID 历史序列匹配、配速与剩余百分比计算、本地按日聚合及缺文件降级、跨平台路径解析。
- `orca plugin validate .` 通过。
- 在无头 Chromium 中用真实本机采集数据渲染验证：桌面宽屏、侧栏窄屏、浅色主题、深色主题、剩余%/已用%切换、点击展开历史曲线，并核对数值与 `orca account list --json` / `orca-usage-readings.json` 一致。
