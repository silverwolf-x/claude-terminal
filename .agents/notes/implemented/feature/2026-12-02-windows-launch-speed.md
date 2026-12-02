# Agent Note: Windows 上更快启动 Claude、更快送达 hook 事件

Status: implemented

## Problem

在一台 Windows 11 机器上实测（PTY 计时，各取中位数，机器上同时有别的 Claude 会话，单次噪声大）：从按快捷键到 Claude 输入框可用约 3.3–4 s。

- 扩展自身耗时约为 0：`Terminals.create` 只调用 `createTerminal` 再 `sendText`；激活时的会话和用量扫描是异步的，约 80 ms。
- 默认 shell（pwsh）从启动到出现提示符约 0.65 s：pwsh 本身 0.26 s，用户 `$PROFILE` 约 0.3 s，VS Code shell integration 约 0.1 s。
- Claude CLI 自身启动约 2.3–3 s，扩展无法改变。
- hook 是异步的（`async: true`），不挡启动；但 Claude Code 在 Windows 上通过 Git Bash 运行 hook 命令（已用 `$0=/usr/bin/bash` 验证），所以每个事件实际是 bash 再启动 `powershell.exe`（5.1），约 1.3 s。结果是 SessionStart 等事件要晚约 1 s 才到达扩展，每轮还要多烧约 1 s CPU。

## Decision

- **hook：有 Git Bash 时 Windows 改用 shell 命令。**
  - `hooks.findGitBash` 按我们对 Claude Code 找法的推断（未读其源码）检测 Git Bash：先看 `CLAUDE_CODE_GIT_BASH_PATH`（进程环境或 Claude settings 的 `env`），再看 PATH 上 `git.exe` 所在 Git 根目录下的 `bin\bash.exe`。
  - 检测宁可漏判：误判为有 Git Bash 会让所有提醒失效；漏判只是慢一点。显式路径不存在时一律视为没有。
  - 找到时，`hookCommand('win32', {gitBash: true})` 生成 bash 命令，事件目录取 `${USERPROFILE:-$HOME}`。它后来改用 bash 内建以减少 MSYS fork（约 170 ms 降到 58 ms），不再与 POSIX 形式相同，见 [windows-alert-helper](2026-12-02-windows-alert-helper.md)。扩展监听的是 `os.homedir()`，而 Git Bash 的 `$HOME` 可能来自 HOME 变量或 HOMEDRIVE/HOMEPATH（公司机器上常是网络盘）。
  - Windows 的 hook 保持 `async: true`。
  - macOS/Linux 的命令、没有 Git Bash 时的 PowerShell 命令都与以前逐字节相同，这些用户不会收到"hooks 需要更新"的提示。
- **`hooksStatus` 只把本机应跑的那种写法算作 `current`。**
  - PowerShell 安装在找到 Git Bash 后显示为 `outdated`，点一下即升级。
  - bash 写法被 settings.json 同步到没有 Git Bash 的机器时也显示为 `outdated`，在那里它跑不起来。
  - `extension.js` 的 `hookOptions()` 负责检测，`hooks.js` 保持纯函数。
- **`terminal.fastLaunch`（默认开，仅 Windows）。**
  - 开启后 `Terminals.create` 用 `util.fastLaunchSpec` 构造 `createTerminal({shellPath: ComSpec, shellArgs: '/d /s /c "<命令行> & "<vscode.env.shell>""'})`，不再往默认 shell 里打字。Claude 退出后默认 shell 接着启动，终端仍可用。
  - `shellArgs` 用单个字符串：在 Windows 上 VS Code 原样传给进程，不会逐个参数重新加引号。
  - 以下情况都回退到原来的 `sendText`：
    - 命令行含 cmd 元字符 `& | < > ^ % " ( ) !`；
    - 首个词在扩展宿主的 PATH/PATHEXT 上找不到（可能是 PowerShell alias、函数，或只有 profile 才加进 PATH 的目录）；
    - 不知道默认 shell；
    - 工作目录是 UNC 路径（`\\server\share`、`\\wsl$\…`）。cmd 不能以 UNC 路径为当前目录，会退回 Windows 目录启动 Claude。

## 实测

- hook 单次耗时：现有 PowerShell 写法约 1300 ms；同一脚本只用 .NET 调用、仍由 powershell.exe 跑约 1200 ms（时间几乎都花在 5.1 启动上）；换 pwsh.exe 约 290 ms；POSIX 写法经 bash 约 150 ms。中文 UTF-8 都完整。
- 用 `--settings` 只装新 hook 跑真实 Claude，`HOME` 指向一个诱饵目录：
  - 事件仍写进 `%USERPROFILE%`，诱饵目录没收到文件；
  - 超过一小时的旧文件被清理；
  - 与同时生效的已装 PowerShell hook 相比，SessionStart 早约 1.0 s 到达（启动后 +2886 ms 对 +3876 ms，Claude 在 +2609 ms 就绪）。
- fastLaunch 命令行到 Claude 就绪：中位数约 2549 ms，原方式约 3254 ms（各 5 次）。
- 用 Ctrl+C 两次、`/exit` 两种方式退出，都直接落到 pwsh，没有出现 "Terminate batch job"。`CLAUDE_TERMINAL_ID` 照常传到了 hook（SessionStart、SessionEnd 都带上了 tid）。

## Alternatives considered

- **固定用 `pwsh` 跑 hook** — 最强理由：不依赖 Git Bash，290 ms 也比 1300 ms 快得多。否决：settings.json 同步到没装 pwsh 的机器上 hook 会坏；而且仍比 bash 写法慢一倍。
- **hook 字段 `shell: "powershell"`，由 Claude Code 自己挑 PowerShell** — 最强理由：在这台机器上它选了 pwsh 7。暂不采用：没装 pwsh 时会不会退回 5.1 未验证，旧版 Claude Code 不认这个字段时会怎样也未验证。没有 Git Bash 的机器继续用原 PowerShell 命令。
- **HTTP hook（`type: "http"`）** — 最强理由：比最小的 bash hook 还快约 45 ms，不起进程。否决：SessionStart 不支持；扩展没在监听时 Claude 会把 `ECONNREFUSED` 显示给用户；还要在同步的 settings.json 里写死端口，并由一个窗口负责监听。另见 [hooks-only-alerts](../architecture/2026-11-30-hooks-only-alerts.md)。
- **启动时传 `--session-id`，在 SessionStart 到达前就绑定会话** — 最强理由：省掉等 hook 的时间。否决：hook 换成 bash 后只剩约 0.2–0.3 s；它只适用于默认命令下的新会话；与 `terminal.args` 冲突时 Claude 会直接起不来；而且 [hooks-only-alerts](../architecture/2026-11-30-hooks-only-alerts.md) 已因"绑定只认证据"删掉过 `terminal.assignSessionId`。
- **`shellPath` 直接指向 `claude`** — 否决：Claude 一退出终端就关闭；旧版 VS Code 能否按 PATHEXT 解析 `claude.cmd` 未验证。
- **`pwsh -NoProfile` 作为 Claude 终端的 shell** — 否决：同样跳过 profile，但比 cmd 方式慢，而且 Claude 退出后留下的是没有 profile 的 shell。
- **Pseudoterminal** — 否决：需要 node-pty，扩展无法可靠地随包分发。
- **预热隐藏终端（`hideFromUser`），甚至预先启动 Claude** — 最强理由：唯一能省掉 Claude 自身 2.3 s 的办法。暂不采用：
  - 每个窗口要常驻一个空闲 Claude 及其 MCP 进程；
  - 会触发一次用户看不到的 SessionStart；
  - 只对"默认目录的新会话"有效；
  - 终端位置和 cwd 在创建时就定死；
  - VS Code 1.85 上隐藏终端会出现在哪里未验证。

## Consequences

- 收益：
  - 有 Git Bash 的 Windows 用户，每个 hook 事件快约 1.1 s，会话识别和"完成/等待输入"提醒都更及时，每轮少一次 powershell.exe 冷启动；
  - 开启 fastLaunch 后，每次启动快约 0.6–0.9 s。
- 代价：
  - 现有 Windows 安装会显示一次 hooks 过期，需要点一下更新；
  - 两台同步 settings.json 的 Windows 机器如果一台有 Git Bash、一台没有，会来回提示更新。
- fastLaunch 默认开启（维护者要求默认值即本机最优；本机 `$PROFILE` 只设 UTF-8 和 uv 补全，Claude 不依赖它），可关闭：
  - 它跳过了 profile 和 shell integration：只写在 `$PROFILE` 里的 PATH、alias 会触发回退，但 profile 里设的环境变量（代理、API key 等）对 Claude 静默失效，这类用户需要关闭它；
  - Claude 退出后由 cmd 启动的默认 shell 没有 VS Code shell integration。
- 验证缺口：
  - CI 只在 Linux 上跑，Windows 分支只有纯函数单测（`findGitBash`、`fastLaunchSpec`、hook 状态）；
  - Claude 是用 PTY 手动实测的，fastLaunch 还没在真实 VS Code 终端里跑过；
  - 未确认：完全退出再打开 VS Code 时，恢复的终端是否会按原来的 `shellPath`/`shellArgs` 重新执行，从而自动启动 Claude 或重跑 `--resume <id>`。`isTransient: true` 能阻止重新执行，但可能破坏 12.0.10 的重载后识别，所以没加；
  - 测试机上的 Claude 是 npm 重新打包的 Node 版本，原生 `claude.exe` 安装版未测。
