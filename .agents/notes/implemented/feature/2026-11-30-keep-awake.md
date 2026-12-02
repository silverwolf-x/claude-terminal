# Agent Note: Claude 工作期间阻止电脑空闲休眠

Status: implemented

## Problem

Claude 跑长任务时用户经常离开电脑，系统到了空闲时间就自动睡眠，正在跑的会话被挂起，回来发现什么都没做完。用户希望照 PI-Desktop 的“保持电脑唤醒”：工作期间阻止电脑因空闲自动休眠，屏幕仍可关闭，手动睡眠和合盖不受影响。

## Decision

- 什么算“在工作”由纯函数 `src/core/keepAwake.js` 的 `workingSessions` 判定。条件是会话 `status === 'running'`：从 `UserPromptSubmit` 起，到 `Stop` 为止；Stop 时还有后台任务在跑、处于 hold 状态的也算。另有两道防护：
  - 会话绑定的本窗口终端已关闭，不算（`terminals.closed` 本来也会把状态置为 idle）。
  - 最后一次 hook 事件和 transcript mtime 中较晚的那个超过 30 分钟，不算。这是为了应对 Claude 崩溃、没有发出 Stop hook 的情况。长回合里 transcript 会持续写入，正常不会误判。
- 阻止休眠的方式是启动系统自带的工具作为子进程，不引入原生模块：
  - Windows：PowerShell `SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED)`，不带 `ES_DISPLAY_REQUIRED`，所以屏幕仍会关。优先由常驻的提醒辅助进程持有（`awake on/off`，见 [windows-alert-helper](2026-12-02-windows-alert-helper.md)），不单独起进程；辅助进程不可用时才起下面这个独立进程，脚本经 `-EncodedCommand` 传入。
  - macOS：`caffeinate -i -w <扩展宿主 pid>`。
  - Linux：`systemd-inhibit --what=idle … cat`。
  - 三者都只阻止空闲休眠，不影响手动睡眠和合盖。子进程在 stdin 上阻塞：扩展宿主无论以什么方式退出，管道都会关闭，子进程随之退出，不会留下孤儿锁。macOS 另外用 `-w` 盯住宿主 pid。
- `src/host/keepAwake.js` 管理子进程的生命周期。不再需要时延迟 60 秒才释放，避免连续回合反复启动 PowerShell。工具不存在（`error`）就放弃；子进程连续 3 次异常退出，也放弃。
- 检查时机：`refreshTree()`（hook 事件、告警变化、终端关闭、配置变化都会走到这里）和 30 秒一次的 tick。设置项为 `claudeTerminal.power.keepAwake`，默认开启，放在新增的 Power 配置分组下。

## Alternatives considered

- **原生模块或 npm 包（如 `electron.powerSaveBlocker`、`node-caffeine` 之类）** — 最强理由：直接调 API，不用起子进程，状态可查询。否决原因：扩展宿主拿不到 Electron 的 `powerSaveBlocker`；原生模块要按平台和架构分别编译打包，违背“不引入过多依赖”。系统自带的工具三个平台都有，也够用。
- **只看 transcript 是否在增长（不依赖 hooks）** — 最强理由：没装 hooks 也能用。否决原因：一条长时间运行的 Bash 命令期间 transcript 不会写入，会被误判为空闲；而且 12.0.3 已经确定“状态只来自 hooks”，再加一套轮询会回到老路。transcript mtime 只用来防止误判会话已死。
- **会话处于 attention（等待用户确认）时也保持唤醒** — 最强理由：用户回来时会话还在原处。否决原因：这时 Claude 并没有在工作，睡眠不会丢失任何东西；保持唤醒只会白白耗电，也与“运行期间”的语义不符。
- **同时阻止显示器关闭** — 否决原因：用户给的参考行为明确是“屏幕仍可能关闭”，而且亮屏挂着既耗电又有隐私风险。

## Consequences

- **收益**：离开电脑时长任务不会因为自动睡眠而中断；结束一分钟后自动恢复正常的电源策略。
- **代价与已知上限**：依赖 hooks 提供的状态，没装 hooks 时这个功能不起作用。多个 VS Code 窗口可能各起一个子进程，由操作系统合并，没有副作用。Windows 上加锁由提醒辅助进程完成，回合开始时它本来就会预热，所以加锁不再单独付出 PowerShell 启动的约 1 秒；只有辅助进程不可用时，才回到每次加锁起一个 PowerShell。CI 只在 Linux 上跑，Windows 分支只验证了命令内容，实际效果要靠用户在 Windows 上用 `powercfg /requests` 或输出日志确认。Linux 桌面环境如果不认 logind 的 idle 抑制，这个功能可能无效。

## Verification

`test/core.test.js` 里的三个 `keep awake:` 用例分别覆盖：各平台命令（Windows 脚本解码后包含正确的标志位，且不含显示器标志）；会话判定（running、done、attention、终端已关闭、超时，以及 transcript 仍在增长的长回合）；子进程生命周期（单实例、延迟释放、新回合到来时取消释放、主动 kill 不计为失败、3 次失败后放弃、工具缺失时不重试）。e2e 设置里关闭了 `power.keepAwake`。上述测试都在 GitHub Actions CI 中运行。
