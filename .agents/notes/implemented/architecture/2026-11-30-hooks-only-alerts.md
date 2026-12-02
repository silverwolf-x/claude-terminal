# Agent Note: 提醒只认 Claude Code hooks，核心是纯函数事件归约

Status: implemented

## Problem

2.x 用两套并行的检测判断 Claude 的状态：

- **transcript 检测**：给每个项目目录各挂一个 `fs.watch`。会话记录一变，就从文件尾往回读 64 KB，不够再翻倍，最多 8 MB，然后逐行 `JSON.parse`；还要用 `permissions.js` 模拟 Claude Code 的权限规则，再加超时猜测，来判断 Claude 是不是在等授权。
- **hooks**：精确上报事件。

两路要互相去重，于是有了 5 组计时器（file、perm、fallback、claim、background）、5 秒宽限期、`lastAlert`、`handledKeys` 和 `hookedSessions`，全部挤在 1279 行的 `extension.js` 里，读文件也全是同步调用。这一路正是误报的来源：auto 模式下运行很久的已放行命令被当成在等授权，后台任务回合被当成完成。它也是性能热点：用户本机 18 个项目目录、616 个会话记录、1.9 GB，流式输出时同一段内容会被反复整段解析。扩展进程是所有扩展共用的，同步 I/O 会卡住它们。

## Decision

- **只认 hooks**。提醒唯一的来源是 hook 事件文件；没装 hooks 时提醒关闭，状态栏显示“Claude alerts off”并提供一键安装，启动时也会提示（可选“不再询问”）。transcript 只读开头 64 KB，供会话列表取标题、cwd、分支，以及识别 `claude -p` / SDK 运行；不再读它来判断提醒。
- **安装的 hook**：`SessionStart`、`UserPromptSubmit`、`Notification`、`Stop`，外加两个用 `matcher` 限定在 `AskUserQuestion|ExitPlanMode` 的 `PreToolUse` / `PostToolUse`，用来精确捕捉提问、计划审阅，以及它们被回答的时刻。普通工具调用不会触发 hook 进程。hook 命令本身逐字节不变，所以事件文件格式不变；2.x 装的 hooks 会被判为 `outdated`，提示一键更新。
- **分层**：
  - `src/core/hookEvents.js`：纯函数 `reduce(turn, event, now) → {status, alert, hold, ack, title}`，没有 I/O、计时器，也不依赖 vscode。
  - `src/core/transcriptHead.js`：只读会话记录开头。
  - `src/host/`：`terminals`（终端与会话绑定）、`sessions`（会话表，异步扫描会话记录开头）、`alerts`（声音、通知、铃铛、免打扰、重复提醒、推送、后台回合延迟补报、跨窗口 claim）、`eventsWatcher`（异步读取事件目录，扫描不重叠，启动前已有的事件不回放）。
  - `extension.js` 只剩把以上模块接起来，约 470 行。
- **绑定只认证据**：hook 带的 `CLAUDE_TERMINAL_ID`，或我们自己启动的 `--resume <id>`。不再给新会话自动加 `--session-id`，也不再按时间和目录猜绑定。
- **删除**：transcript 增量分析与权限规则模拟（`transcript.js`、`permissions.js`）；`notification.detectPermissionPrompts`、`notification.permissionDelaySeconds`、`terminal.assignSessionId`，以及 1.x 时代的 `notification.sound` 迁移逻辑；推送里的 Bark 和 Telegram（二者都能走 webhook；旧配置启动时会提示改用 ntfy 或 webhook，删除推送配置时连同旧凭据一并清掉）。
- **周期任务**：30 秒一次的 tick 只刷新静音图标，用量统计只在有 hook 活动时才算；每 5 分钟做一次清理、claim 回收和用量强制刷新。

## 事件 → 效果（`reduce`）

| hook 事件 | 效果 |
|---|---|
| SessionStart | idle，清除该会话的待处理提醒 |
| UserPromptSubmit | running，清除提醒，取消延迟补报；人工输入的 prompt 才用作标题 |
| Stop | 本回合只由 `<task-notification>` 发起、且 `background_tasks` 里还有任务在运行 → 延迟补报（hold）；否则提醒“完成”，消息取自 `last_assistant_message` |
| Notification | `idle_prompt` / `auth_success` 忽略；其他类型提醒“需要输入” |
| PreToolUse（AskUserQuestion / ExitPlanMode） | 提醒“需要输入”，带上问题原文，或“Plan ready for review” |
| PostToolUse（同上） | running，清除提醒 |

## Alternatives considered

- **保留 transcript 检测作为没装 hooks 时的兜底** — 最强理由：零配置，装上就能用；会话启动之后才装 hooks，也能照常提醒。否决原因：误报全部来自这一路，大部分性能开销也在这一路。为了让两路共存而写的宽限期和去重逻辑，本身就是复杂度和竞态的主要来源。hooks 只需安装一次，状态栏和启动提示都会引导用户去装。
- **hook 换成更便宜的写法**（Windows 上不再每次启动 PowerShell，改用 `node` 写文件，或由扩展开本地端口、hook 用 `curl` 发送）— 最强理由：每个 hook 事件都会拖慢 Claude，monitor 每输出一条事件就有两次冷启动。暂不采用的原因：hook 命令一改，现有安装全部要重装，而且还没在 Windows 上实测各方案的冷启动耗时。这次先把命令格式锁住，再单独评估。后续实测与决定（有 Git Bash 时改用 shell 命令）见 [windows-launch-speed](../feature/2026-12-02-windows-launch-speed.md)。
- **跨窗口不协调，只由持有终端的窗口提醒** — 最强理由：可以删掉 claim 文件和聚焦时间戳。暂不采用的原因：不在任何插件终端里跑的会话（外部终端、其他编辑器）会变成要么没人提醒、要么重复提醒；现有的 claim 只有 38 行，而且行为已经验证过。
- **在原代码上小步删减，不重写** — 最强理由：风险小，每一步都容易审查。否决原因：transcript 检测、去重计时器和绑定猜测互相缠在一起，逐步删除的每一个中间状态都需要两路共存的去重逻辑；把纯函数归约抽出来以后，行为可以直接做单元测试，比在旧结构上补测试更可靠。

## Consequences

- **收益**：
  - 误报来源（权限猜测、transcript 推断）整体移除。
  - 运行时不再读会话记录的尾部；所有 I/O 都是异步的；监听器从“每个项目目录一个，再加根目录、settings、事件目录”减到“settings 和事件目录各一个”。
  - 核心行为是纯函数，用表格驱动的单元测试覆盖。
  - `extension.js` 从 1279 行降到约 470 行。
- **代价与已知上限**：
  - 不装 hooks 就没有提醒；hooks 装好之前就在运行的会话，要重启后才会被追踪。
  - 授权提醒的文字只能用 Claude Code `Notification` 给的原文（如 “Claude needs your permission to use Bash”），不再精确到具体命令。
  - Windows 上没有 Git Bash 时，每个 hook 事件仍要启动一次 PowerShell（见上面的备选方案；有 Git Bash 时已改用 shell 命令，见 [windows-launch-speed](../feature/2026-12-02-windows-launch-speed.md)）。实测每次 1.1–1.9 秒，偶尔卡到 Claude Code 的 30 秒超时，挡住 prompt。从下一个版本起，Windows 的 hook 加上 `async: true`，Claude Code 在后台启动、不再等待。没选 HTTP hook（`type: "http"`），因为它不支持 `SessionStart`，而且 VS Code 没开时每次都会报连接失败；没选本地端口加 `curl`，因为要常驻监听、多窗口还得选主。代价是两次 PowerShell 启动耗时差别很大时，事件可能乱序；普通回合的间隔远大于启动耗时，不受影响。
  - 事件文件按 mtime 排序，mtime 相同再按文件名。POSIX 的 hook 文件名精确到秒，所以在 mtime 只到秒的文件系统上（如 FAT、部分网络盘），同一秒内的 `UserPromptSubmit` → `Stop` 可能按相反顺序处理。APFS、ext4、NTFS 的 mtime 都是亚秒级，不受影响。要彻底修好得改 hook 命令（macOS 的 BSD `date` 不支持 `%N`，需要换别的方式取时间），这又会让所有已安装的 hooks 变成 outdated，所以和上面“hook 换成更便宜的写法”合并，放到同一次再做。
  - 设置项减少了 4 个，推送渠道减少了 2 个，旧配置需要用户迁移。
  - 如果 Claude Code 改了 hook 事件或字段名（如 `last_assistant_message`、`background_tasks`、`notification_type`），`reduce` 是唯一需要改的地方。

## Verification

- `test/core.test.js`：`reduce` 的事件序列测试（完成、后台回合 hold、提问与回答、idle 忽略），transcript 开头解析，hooks 的 matcher 与 2.x 判为 outdated。
- `test/extension.test.js`：在 GitHub Actions 的 Linux job 上，用真实 hook 命令驱动完整流程：安装、绑定、完成提醒、看着会话时不提醒、授权与提问、推送、后台回合延迟补报、嵌套 `claude -p`、重启后重新绑定、跨窗口、空窗口、会话列表、卸载。

相关笔记：后台回合判定见 [background-turn-alerts](../bug-fix/2026-11-30-background-turn-alerts.md)，价格见 [live-pricing-snapshot](../feature/2026-11-30-live-pricing-snapshot.md)。
