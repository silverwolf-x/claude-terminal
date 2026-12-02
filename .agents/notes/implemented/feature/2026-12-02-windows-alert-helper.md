# Agent Note: Windows 提醒改由一个常驻 PowerShell 辅助进程完成

Status: implemented

## Problem

对扩展做了 profile（Windows 11，本机实测）。扩展本身不是瓶颈，慢的是 Windows 上每次提醒都现起一个 powershell.exe：

- 扩展本身很快：
  - 模块加载 12 ms；
  - 今日用量首次扫描 108 ms（75 个文件、118 MB），之后约 10 ms；
  - 事件循环最长卡顿 32 ms；
  - 会话列表扫描 5 ms。
- 每次提醒都现起一个 powershell.exe（5.1），这才是瓶颈：
  - 空进程启动 953 ms；
  - 提示音到开始播放 1500–1540 ms（加载 PresentationCore）；
  - 撤回通知 1040–1140 ms；
  - 弹通知、朗读同样如此。
  - 一次“完成”提醒依次起声音、通知两个进程，用户回到会话时还要再起一个撤回进程。
- 防休眠常驻一个 powershell.exe：工作集 66 MB，私有内存 45 MB。
- Git Bash 下的 hook（异步，不挡 Claude）每个事件约 170 ms，大部分花在 MSYS fork 上：`date`、`od | tr`、`mkdir`、`find`。

## Decision

- **一个辅助进程包办 Windows 上的所有提醒动作。**
  - `src/core/winHelper.js`（纯函数）定义脚本和协议。
  - `src/host/winHelper.js` 管理进程生命周期。
  - 一个 Windows PowerShell 5.1 进程从 stdin 逐行读请求，包办播放（`play`）、通知（`notify`）、撤回（`remove`）、朗读（`speak`）、防休眠（`awake`）。
- **协议：**
  - 请求每行是 `<id> <UTF-8 JSON 的 base64>`，只含 ASCII，不受控制台代码页影响。
  - 回复依次是 `ready <ms>`、`<id> ok <ms>`、`<id> err <消息>`。
  - 脚本把 `[Console]::OutputEncoding` 设为 UTF-8，中文系统上的错误信息不会乱码。
- **启动时预热，首次提醒不再付首用开销：**
  - 启动阶段先加载 PresentationCore、WinRT 通知类型和 `SetThreadExecutionState`；
  - 再空跑一次 `ConvertFrom-Json`（约 0.2 s）；
  - 再创建一个 MediaPlayer（约 0.13 s）。
- **必须是 5.1，不能是 pwsh 7。** pwsh 7 加载不了 WinRT 通知 API（实测 `ContentType = WindowsRuntime` 失败），System.Speech 在 pwsh 7 里会卡死（实测）。
- **按需启动，并在回合开始时预热。**
  - 本窗口终端里有会话进入工作状态时，`updateKeepAwake` 调用 `winHelper.warm()`，与 keep-awake 是否开启无关。
  - 进程启动约 1.3–1.5 s，与 Claude 的回合并行，回合结束时的提醒直接用热进程。
  - 激活扩展时不启动：没开 Claude 终端的窗口不占这份内存。
- **空闲退出：** 5 分钟没有请求、也没在防休眠时，关闭 stdin，进程自行退出。
- **防休眠：**
  - Windows 上 `KeepAwake` 优先交给辅助进程（`awake on/off`）。
  - `SetThreadExecutionState` 按线程生效，脚本始终在同一线程执行，因此可靠。
  - 扩展宿主无论怎么退出，stdin 都会关闭，进程退出，锁随之释放。
  - 辅助进程防休眠期间崩溃，会立即重启并重新加锁。
  - 辅助进程不可用时，退回原来单独的 inhibitor 进程。
- **故障回退一律走原来的一次性命令。**
  - 回退的触发：起不来、崩溃时还没回复的请求、超过 10 s 没回复（看门狗杀掉进程）、累计异常退出 3 次后放弃。
  - 一次性命令仍是 `sound.js` / `desktopNotify.js` 的原有构造函数，macOS/Linux 只走这一路。
- **pwsh 只用于一次性回退的提示音。** 装了 pwsh 时，一次性提示音用 pwsh：开始播放 304 ms，5.1 要 1540 ms。通知和朗读仍用 5.1，原因同上。
- **Git Bash 形式的 hook 改用 bash 内建。**
  - 文件名改用 `${EPOCHREALTIME/[.,]/}-$$-$RANDOM$RANDOM`，不再调 `date` 和 `od | tr`。
  - 目录不存在才 `mkdir`。
  - 清理一小时前文件的 `find` 约每 32 次运行一次（`(( RANDOM % 32 ))`），不再每次都跑。扩展运行时，它的事件监听器每 5 分钟删除 10 分钟前的文件；扩展被停用时，靠 hook 自己的这次清理，事件目录不会堆积。
  - 读 stdin 仍用 `tr`：bash 的 `read` 内建对管道逐字节读，72 KB 的 Stop 负载要 131 ms，`tr` 只要 57 ms。
  - macOS/Linux 的 POSIX 形式不变：它们的 `/bin/sh` 可能没有 `$RANDOM` 和 `$EPOCHREALTIME`。

## 实测（本机，中位数）

| 项目 | 之前 | 之后 |
|---|---|---|
| 提示音（发出到开始播放） | 1500–1540 ms，每次一个新进程 | 热进程 1–85 ms；真实 VS Code 中由 Stop hook 触发为 64 ms |
| 撤回通知 | 1040–1140 ms | 3–10 ms |
| 弹通知 | 每次一个新进程 | 冷启动 1.35–1.43 s（含进程启动）；热进程为毫秒级 |
| 冷启动辅助进程（无预热时的首次提醒） | — | 约 1.7 s，与之前持平 |
| 一次性提示音（辅助进程不可用时） | 1540 ms | 装了 pwsh 时 304 ms |
| Git Bash hook 每个事件 | 172 ms / 160 ms（小 / 72 KB 负载） | 58 ms / 57 ms |
| 防休眠进程 | 独立进程，私有内存 45 MB | 并入辅助进程 |

验证：

- **真实 VS Code（Extension Development Host）加真实 Claude 跑一个回合：**
  - `UserPromptSubmit` 后辅助进程 1439 ms 就绪；
  - `Stop` 到声音发出 64 ms，走的是辅助进程。
- **通知：**
  - 经辅助进程弹出的通知 4/4 出现在 Action Center 历史里，撤回后消失；旧的一次性命令同样 4/4。
  - 早先一轮单次检查漏过一次，与旧路径对照后判断是时序偶发。
- **防休眠：** `powercfg /requests` 里的 powershell 条目从基线 1 条变为加锁时 2 条；放开后回到 1 条，辅助进程仍在运行。
- **播放：** MediaPlayer 在线程阻塞于 `[Console]::In.ReadLine()` 时照常播放（1 s 后播放位置 0.94 s / 共 1.29 s）。
- **退出：** dispose 后没有残留进程。

## Alternatives considered

- **只在装了 pwsh 时改用 pwsh 跑一次性命令（不做常驻）**
  - 最强理由：改动只有一个函数，空进程启动 171 ms。
  - 否决：pwsh 弹不了通知、朗读会卡死；提示音仍要 304 ms，而且每次提醒仍要起 2–3 个进程。
  - 现在只作为提示音的回退保留。
- **自写原生 helper（Rust/C# 的小 exe）**
  - 最强理由：启动约 20 ms，内存 2–5 MB。
  - 暂不采用：要按架构分别打包，未签名会被 SmartScreen 拦、可能被杀毒软件误报。常驻 PowerShell 已拿到绝大部分延迟收益。
- **扩展激活时就启动辅助进程**
  - 最强理由：第一次提醒也是热的。
  - 否决：每个打开的窗口都要多占 55 MB 以上。在回合开始时预热已经覆盖了本窗口的提醒。
- **辅助进程不设空闲退出**
  - 否决：长期空闲的窗口会一直占内存；回合开始的预热让退出的代价可以忽略。
- **hook 读 stdin 用 bash 的 `read -d ''` 内建，完全不 fork**
  - 否决：大负载更慢（131 ms 对 57 ms）。
- **hook 完全去掉 `find`，清理只交给扩展**
  - 最强理由：每个事件少一次 fork；扩展运行时它的 GC 已经够用。最初的改动建议就是这样，提交 `b25957f` 也照做了。
  - 否决：维护者随后要求“随用随停、没有残留”。扩展被停用而 hooks 还在时，事件文件会一直堆积。约 1/32 的概率清理，成本在测量噪声以内。

## Consequences

- **收益：**
  - 声音、通知、撤回从约 1–1.5 s 降到毫秒级；
  - 每次提醒不再起 2–3 个 powershell.exe；
  - 防休眠不再单独占一个进程；
  - 有 Git Bash 的 Windows 用户每个 hook 事件快约 110 ms，同一秒内的事件文件名也不再只精确到秒。
- **代价：**
  - 辅助进程活着时私有内存约 55–67 MB（加载过语音后约 94 MB，工作集约 144 MB），每个有 Claude 终端在工作的窗口各一个，持续到回合结束后 5 分钟。比原来单独的防休眠进程（45 MB）大。关闭 keep-awake 的用户现在也会在回合期间带着它。
  - 不在本窗口终端里的会话不会触发预热，它们的提醒仍走冷启动，约 1.7 s，与以前持平。
  - 朗读改为 `SpeakAsync`，失败时不再记日志。这台测试机的 5.1 报告“未安装语音”，所以经辅助进程的朗读没能实测。
  - Windows Git Bash 的 hook 命令变了，已装的 Windows（Git Bash）hooks 会显示 outdated，需要点一下更新；macOS/Linux 和 PowerShell 形式不受影响。
  - 完整卸载时，`vscode:uninstall` 会连同 hooks 和 `~/.claude/claude-terminal-events` 一起删掉；仅停用时，由 hook 约 1/32 的清理兜底。
- **验证缺口：**
  - 扩展的端到端测试只在 Linux CI 上跑，Linux 上不创建辅助进程。
  - Windows 分支由 `test/core.test.js` 用假进程覆盖，涉及协议、复用、空闲退出、崩溃回退、看门狗、防休眠路由。
  - 真实 Windows 行为以上面的手工实测为准。

相关笔记：

- [keep-awake](2026-11-30-keep-awake.md)：Windows 防休眠现由辅助进程持有。
- [windows-launch-speed](2026-12-02-windows-launch-speed.md)：Git Bash hook 形式的来历。
- [hooks-only-alerts](../architecture/2026-11-30-hooks-only-alerts.md)：事件文件协议。
