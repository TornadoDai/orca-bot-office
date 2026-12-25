# Bot Office 订阅额度与 Token 用量页重构设计文档

## 1. 目标与范围
将 Bot Office 仪表盘中的「用量分析 (`usage`)」分区整体重构为统一的 **订阅额度与 Token 用量中心**，参考 Magpie 的额度监控与可视化体验，同时 **100% 仅依赖 Orca 原生数据**（不读取 Magpie 等第三方工具的本地文件），保证零多源冲突且对所有 macOS / Windows / Linux 的 Orca 用户开箱即用。

- **在范围内**：
  - 覆盖 Orca `orca account list --json` 支持的全部 14 种平台及同平台多账号的实时订阅额度统计（默认展示**剩余 %**，支持一键切换**已用 %**）。
  - 跨平台只读解析 Orca 本地 `orca-usage-readings.json`，为每个账号提供可展开的纯 SVG 历史变化曲线（7d 周期曲线含重置虚线 + 5h 短窗脉冲 + 悬停精确读数）。
  - 升级 Token 用量统计：保留 `agent.listSessions` 提供的团队归属、重度会话与 24h 活跃分布，同时只读聚合 Orca 本地的 `orca-claude-usage.json`、`orca-codex-usage.json`、`orca-muse-usage.json` 中的 `dailyAggregates`（文件不存在时静默回退），补齐真实按日 Token 趋势、按模型分布与缓存命中率。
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

### 2.4 本地按日 Token 与模型/缓存聚合
- 只读扫描 Orca 数据目录下的 `orca-claude-usage.json`、`orca-codex-usage.json`、`orca-muse-usage.json` 中的 `dailyAggregates`（不读取 `sessions` 原文）。
- 汇总近 14 天每日真实 Token（按天 + 按 engine 拆分）、Top 模型分布（`byModel`）、以及缓存命中率（`cacheRead / (input + cacheRead + cacheWrite)`）。
- 任一本地文件缺失、损坏或超过预期大小时静默忽略并回退至 `agent.listSessions` 统计，绝不影响主流程。

## 3. 重构后的 UI 架构（`panel/dashboard-usage.js`）
所有新增与重构的「用量与额度」视图收口在 `panel/dashboard-usage.js`（及配套纯 SVG 图表模块 `panel/dashboard-usage-charts.js` 与样式表 `panel/dashboard-usage.css`，纯 SVG + 零 `backdrop-filter` + CSS 变量适配深浅双主题 + 遵循单文件 ≤ 800 行）。

`usage` 分类下重构为 **4 个可开关模块**（同步更新 `MODULE_GROUPS`、`orca-plugin.json` 设置与 `i18n.js` 中英双语）：
1. **`accountQuotas`（订阅账号额度总览 + 内联历史曲线，置顶）**：
   - 工具条：一键切换 **剩余 %（默认）/ 已用 %** + 历史时间窗（全部 / 近 7 天 / 近 3 天）+ 摘要计数（已登录账号数、高占用预警数 `used >= 85%`）。
   - 多账号卡片网格：自动适配宽屏多列与侧栏单列；展示平台徽标、邮箱/计划、激活标记、各窗口进度条（按剩余量着色：充裕绿 / 偏紧琥珀 / 告急红）、重置倒计时、配速徽标、额外余额。
   - **点击账号卡片展开纯 SVG 历史曲线**：展示该账号 7d 周期趋势（含周期重置虚线与异常大跌虚红提示）与 5h 短窗脉冲（按窗口分段），支持鼠标悬停显示精确时间、读数与重置时间。
2. **`tokenOverview`（Token 消耗趋势与模型/缓存拆解）**：
   - 紧凑 KPI 条（近 14 天总 Tokens、缓存命中率、日均消耗）+ 真实按日柱状图（7 天 / 14 天切换）+ 按模型占比水平条形图；明确注明统计来源（含 Antigravity 订阅额度、不含 Antigravity Token 明细）。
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
