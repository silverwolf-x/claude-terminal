# Agent Note: 用量提示重排并显示订阅限额

Status: implemented

## Problem

状态栏的用量提示原先只列 token 数，再加一行按模型汇总的费用。看不出钱花在哪一类 token 上（实际上大头是缓存读取），排版也零散。另外，用户在 `~/.claude/settings.json` 的 env 里放了好几个订阅 OAuth token（`CLAUDE_CODE_OAUTH_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN1`…）。他想直接在编辑器里看到每个 token 的 5 小时和 7 天限额用了多少、什么时候重置，不必逐个切换账号去 `/usage` 查。

## Decision

- 提示改成三段。
  - 第一段是“token 数 + 估算费用”表格，按 input / output / cache read / cache write 分行，末行为 Total。`usage.js` 的累计结构新增 `costBy`，费用按类别分别累加。
  - 第二段是模型表格，只在当天用过两个及以上模型时出现。
  - 第三段是 Plan limits：每个 token 一行，用 `█░` 字符画进度条（放在代码 span 里，保证等宽），后面跟“百分比 · 重置倒计时 / 时刻”。
  - 页脚放一个 `command:claude-terminal.refreshUsage` 链接，并用 `isTrusted.enabledCommands` 只放行这一条命令。
- 新增纯模块 `src/core/limits.js`。
  - `findTokens` 只收 `sk-ant-oat` 前缀的订阅 token，查找顺序：settings env 的 `CLAUDE_CODE_OAUTH_TOKEN`（标为 active）→ 进程环境变量 → `~/.claude/.credentials.json` 的 `claudeAiOauth.accessToken` → 其余 `CLAUDE_CODE_OAUTH_TOKEN*`。按值去重，最多 8 个。界面上只显示变量名，不显示 token 值。
  - `probeLimits` 向 `api.anthropic.com/v1/messages` 发一个 Haiku、`max_tokens: 1` 的请求。`parseLimitHeaders` 读取 `anthropic-ratelimit-unified-{5h,7d}-{utilization,reset,status}` 和 `-representative-claim`。返回 429 时同样能解析这些头。模型按 `PROBE_MODELS` 顺序回退。
- 状态栏文字附带 active token 的绑定窗口百分比。达到 90% 或状态为 `allowed_warning` 时用警告色，达到 98% 或状态为 `rejected` 时用错误色。
- 定时刷新间隔由 `claudeTerminal.usage.limitsRefreshMinutes` 控制（默认 15，`0` 为只手动刷新），定时器 `unref`。两次强制刷新至少间隔 10 秒。`claudeTerminal.usage.showLimits=false` 时完全不发请求。
- 不引入新依赖：直接用 Node 18+ 自带的全局 `fetch`，进度条用 Unicode 字符。

## Alternatives considered

- **`/api/oauth/usage` 接口** — 最强理由：这是 Claude Code `/usage` 背后用的接口，返回结构化的限额数据，而且不消耗额度。否决原因：实测返回 403，本地这些长期 token（`claude setup-token` 生成）没有 `user:profile` scope，大部分用户手里的 token 都用不了。
- **`/v1/messages/count_tokens`** — 最强理由：不产生输出，可能完全不计额度。否决原因：实测响应里没有任何 `anthropic-ratelimit-unified-*` 头，拿不到限额。
- **从本地 transcript 推算用量** — 最强理由：零网络请求，没有隐私顾虑。否决原因：订阅限额按服务端的加权规则计算，而且多台机器、网页端共用同一份额度，本地推算的结果既不准，也拿不到重置时间。
- **新增依赖（HTTP 客户端、图表库）画更花哨的图** — 否决原因：VS Code 悬停提示只支持受限的 Markdown，图片和 HTML 都会受限制。字符进度条已经够直观，也不增加包体积。

## Consequences

- **收益**：一眼能看出各 token 的 5h/7d 余量和重置时间，以及费用主要花在哪类 token 上。状态栏在快到限额时会变色提醒。
- **代价与已知上限**：每次探测会消耗约 20 个 token 的 5 小时额度，默认 15 分钟一次，影响可以忽略。依赖的是未公开文档的响应头：若 Anthropic 改名或去掉这些头，该 token 那一行会显示错误原因，其余功能不受影响。token 会被发往 `api.anthropic.com`，且只发往这里，README 的隐私段已写明并给出关闭开关。Haiku 模型下线时需要更新 `PROBE_MODELS`。

## Verification

`test/core.test.js` 新增的 plan limits 用例覆盖了 token 发现与去重、响应头解析、探测请求（包括 429 和模型回退）、进度条与倒计时格式化，以及 `costBy` 合计。e2e 设置里关闭了 `usage.showLimits`，避免 CI 联网。上述测试都在 GitHub Actions CI 中运行。
