# Agent Note: Claude 工作期间阻止电脑空闲休眠

Status: implemented

## Problem

Claude 跑长任务时用户经常离开电脑，系统到了空闲时间就自动睡眠，正在跑的会话被挂起，回来发现什么都没做完。用户希望照 PI-Desktop 的“保持电脑唤醒”：工作期间阻止电脑因空闲自动休眠，屏幕仍可关闭，手动睡眠和合盖不受影响。

## Decision

- 什么算“在工作”由纯函数 `src/core/keepAwake.js` 的 `workingSessions` 判定，满足其一即可：
  - 回合进行中：`status === 'running'` 或 `turn.turnOpen`，从 `UserPromptSubmit` 到 `Stop`。
  - 回合结束了但后台还在干活：最近一次 `Stop` 的 `background_tasks` 里还有在跑的任务，记在 `turn.bgRunning` / `turn.bgSince`。后台任务包括 subagent（`type: "subagent"`，已实测）、后台 shell 和 Monitor。这一条与提醒状态无关：用户自己发起的回合即使已经提醒“完成”、或 hold 到期后补报了“完成”，只要后台任务还在跑，就仍算在工作。下一次 `Stop` 报告没有任务、`SessionEnd`、或非 compact 的 `SessionStart` 时清除。
- 另有两道防护：
  - 会话绑定的本窗口终端已关闭，不算（`terminals.closed` 本来也会把状态置为 idle）。
  - 超过一定时间没有动静，就不算。动静取最后一次 hook 事件、`bgSince`、transcript mtime 三者中最晚的；transcript mtime 也算上 `<session>/subagents/*.jsonl`，后台 subagent 在那里写，主 transcript 这时是安静的。时限分两档：回合进行中 30 分钟；只有后台任务时 4 小时（`BACKGROUND_STALE_MS`），因为后台 shell（下载、构建）和 Monitor 运行期间不写任何 transcript，结束时才以下一个回合的形式到达。这是为了应对 Claude 崩溃、没有发出 hook 的情况。
- 自动发起的回合（`isAutoPromptText`）包括 `<task-notification>`，以及后台 subagent 交回报告时 Claude Code 注入的 `<agent-message …>` / “Another Claude session sent a message:”。
- 阻止休眠的方式是启动系统自带的工具作为子进程，不引入原生模块：
  - Windows：PowerShell `SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED)`，不带 `ES_DISPLAY_REQUIRED`，所以屏幕仍会关。优先由常驻的提醒辅助进程持有（`awake on/off`，见 [windows-alert-helper](2026-12-02-windows-alert-helper.md)），不单独起进程；辅助进程不可用时才起下面这个独立进程，脚本经 `-EncodedCommand` 传入。
  - macOS：`caffeinate -i -w <扩展宿主 pid>`。
  - Linux：`systemd-inhibit --what=idle … cat`。
  - 三者都只阻止空闲休眠，不影响手动睡眠和合盖。子进程在 stdin 上阻塞：扩展宿主无论以什么方式退出，管道都会关闭，子进程随之退出，不会留下孤儿锁。macOS 另外用 `-w` 盯住宿主 pid。
- `src/host/keepAwake.js` 管理子进程的生命周期。不再需要时延迟 60 秒才释放，避免连续回合反复启动 PowerShell。工具不存在（`error`）就放弃；子进程连续 3 次异常退出，也放弃。
- 检查时机：`refreshTree()`（hook 事件、告警变化、终端关闭、配置变化都会走到这里）和 30 秒一次的 tick。设置项为 `claudeTerminal.power.keepAwake`，默认开启，放在新增的 Power 配置分组下。

## 2026-12-02 的事故

- **经过：** 这台机器只支持 Modern Standby（S0 Low Power Idle），接交流电时 300 s 熄屏、300 s 睡眠。
  - 02:08:39：一个由 subagent 交回报告唤起的回合结束，Stop 时 `pendingBackgroundAgentCount: 1`。
  - 当时 `isAutoPromptText` 不认 “Another Claude session sent a message”，这个回合被当成人工回合：状态置为 `done`，提醒“完成”。
  - 60 s 后的 02:09:39 锁被释放（日志“Computer may sleep again (no session is working)”）。sleep study 显示系统同一秒进入睡眠，直到 14:14 才唤醒；后台 subagent 被冻结，唤醒时网络还没恢复，又报了 403。
  - 下午还有一处同样的缺口：hold 180 s 到期后补报“完成”，60 s 后放锁，而任务仍在运行。
- **证据：** Kernel-Power 506、sleep study 和扩展日志。02:08:57 熄屏后、到放锁之前，系统一直醒着。由此可见，在 Modern Standby 上、接交流电时，`SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED)` 能挡住熄屏后进入待机；问题在策略，不在电源 API。
- **修复：** 见上面 Decision 中的后台任务一条和自动回合一条。
- **实测：** 在真实 VS Code 里让 Claude 启动一个跑 100 s 的后台 subagent。Stop 带 `[{"type":"subagent","status":"running"}]`，锁在 Stop 之后一直保持；修复前 60 s 就会放锁。

## Alternatives considered

- **换电源 API（`PowerSetRequest(PowerRequestExecutionRequired)`、`ES_AWAYMODE_REQUIRED`）** — 最强理由：Modern Standby 机器官方推荐 power request。否决：实测 `ES_SYSTEM_REQUIRED` 已经挡住熄屏后的待机；away mode 只适用于 S3 机器（`POWER_REQUEST_TYPE` 文档），这台没有 S3。电池供电时 Modern Standby 会在 5 分钟后终止任何 power request，什么 API 都绕不过去。

- **原生模块或 npm 包（如 `electron.powerSaveBlocker`、`node-caffeine` 之类）** — 最强理由：直接调 API，不用起子进程，状态可查询。否决原因：扩展宿主拿不到 Electron 的 `powerSaveBlocker`；原生模块要按平台和架构分别编译打包，违背“不引入过多依赖”。系统自带的工具三个平台都有，也够用。
- **只看 transcript 是否在增长（不依赖 hooks）** — 最强理由：没装 hooks 也能用。否决原因：一条长时间运行的 Bash 命令期间 transcript 不会写入，会被误判为空闲；而且 12.0.3 已经确定“状态只来自 hooks”，再加一套轮询会回到老路。transcript mtime 只用来防止误判会话已死。
- **会话处于 attention（等待用户确认）时也保持唤醒** — 最强理由：用户回来时会话还在原处。否决原因：这时 Claude 并没有在工作，睡眠不会丢失任何东西；保持唤醒只会白白耗电，也与“运行期间”的语义不符。
- **同时阻止显示器关闭** — 否决原因：用户给的参考行为明确是“屏幕仍可能关闭”，而且亮屏挂着既耗电又有隐私风险。

## Consequences

- **收益**：离开电脑时长任务不会因为自动睡眠而中断；结束一分钟后自动恢复正常的电源策略。
- **代价与已知上限**：电池供电的 Modern Standby 机器上，系统会在约 5 分钟后终止 power request，此时无法保证不睡眠。后台任务存续期间（最长 4 小时没有动静）一直保持唤醒，耗电比只在回合内保持要多。依赖 hooks 提供的状态，没装 hooks 时这个功能不起作用。多个 VS Code 窗口可能各起一个子进程，由操作系统合并，没有副作用。Windows 上加锁由提醒辅助进程完成，回合开始时它本来就会预热，所以加锁不再单独付出 PowerShell 启动的约 1 秒；只有辅助进程不可用时，才回到每次加锁起一个 PowerShell。CI 只在 Linux 上跑，Windows 分支只验证了命令内容，实际效果要靠用户在 Windows 上用 `powercfg /requests` 或输出日志确认。Linux 桌面环境如果不认 logind 的 idle 抑制，这个功能可能无效。

## Verification

`test/core.test.js` 里的三个 `keep awake:` 用例分别覆盖：各平台命令（Windows 脚本解码后包含正确的标志位，且不含显示器标志）；会话判定（running、done、attention、终端已关闭、超时，以及 transcript 仍在增长的长回合）；子进程生命周期（单实例、延迟释放、新回合到来时取消释放、主动 kill 不计为失败、3 次失败后放弃、工具缺失时不重试）。e2e 设置里关闭了 `power.keepAwake`。上述测试都在 GitHub Actions CI 中运行。
