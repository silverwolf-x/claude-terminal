---
name: run-claude-terminal
description: Run, launch, screenshot or drive the Claude Terminal VS Code extension in a real VS Code (Extension Development Host) on Windows, to check a change in the running app - Claude terminals, fastLaunch, the close/quit/switch-folder confirmation, Reload Window revival. Use when asked to run the extension, test it in VS Code, or verify terminal/launch behaviour end to end.
---

Claude Terminal is a VS Code extension, so "running it" means a real VS Code with the extension loaded via
`--extensionDevelopmentPath`. The agent path is `driver.js`: it starts VS Code with a throwaway profile and a
CDP port, drives it with agent-browser (command palette, typing into the Claude terminal, reading dialogs),
lists the terminal process tree, takes screenshots, and closes its VS Code again. It never touches your own
VS Code window or settings. Windows only (it was built and verified there); it uses the real `claude` on PATH.

All paths are relative to the repo root.

## Prerequisites

- VS Code installed with `code` on PATH (or set `VSCODE_EXE` to `Code.exe`).
- `claude` on PATH, logged in, and the workspace folder already trusted by Claude (default: this repo).
- `agent-browser` on PATH (`pnpm add -g agent-browser`). It attaches to VS Code over CDP; no browser download is needed.
- A build of the extension, which is what VS Code loads: `pnpm run build`.

## Run (agent path)

```bash
node .claude/skills/run-claude-terminal/driver.js run                    # Claude running -> close window must ask
node .claude/skills/run-claude-terminal/driver.js exit "Command Prompt"  # /exit, then close -> must not ask
node .claude/skills/run-claude-terminal/driver.js reload                 # Reload Window -> no dialog, same process revived
node .claude/skills/run-claude-terminal/driver.js plain                  # control: a plain terminal across a reload
```

Arguments: `<scenario> [shell profile] [extension path]`.
- Scenarios: `run`, `exit`, `reload`, `plain`, and `open` (starts Claude and leaves VS Code up; CDP port printed).
- Shell profile: `PowerShell` (default), `"Command Prompt"`, `"Git Bash"`. It sets `terminal.integrated.defaultProfile.windows`, which is what `vscode.env.shell` (and so fastLaunch) sees.
- Extension path: compare another version with `git worktree add ../ct-base <commit>` and pass `E:\GithubProject\ct-base`. Remove it afterwards with `git worktree remove --force ../ct-base`.

Output is one line per step: `PASS`/`FAIL` lines plus `root <pid> <name> children=[...]`, the process tree VS Code's
"running processes" check looks at. Screenshots and profiles land in `%TEMP%\claude-terminal-run\` (`shots\`;
override with `RUN_DIR`). Look at them: `...-dialog.png` shows VS Code's own dialog. Each run takes 30-90 s.
Run scenarios one after another (fixed CDP port 9400; `CDP_PORT` to change).

Verified results (this commit): `run` asks for PowerShell, cmd and Git Bash; `exit` does not ask for any of them;
`reload` does not ask and revives the same pid; `plain` shows VS Code keeps a revived terminal "busy" after a reload.

## Run (human path)

Run `pnpm run build`, open the repo in VS Code and press F5 (Extension Development Host). Use your own eyes; nothing to script.

## Test

```bash
pnpm run check
```

On this machine the posix hook test always fails (no `/bin/sh` for Node), and "I/O errors never silence
alerts" fails on some runs, before and after any change. Compare against the previous commit before blaming a change.

## Gotchas

- **Dialogs are native by default** and invisible to agent-browser. The driver's profile sets `window.dialogStyle: custom`; the dialog is then `.monaco-dialog-box`.
- **Copilot Chat steals focus** at startup, and typed text (`/exit`) lands in the chat. The profile sets `chat.disableAIFeatures`, and `typeLine` refocuses the Claude terminal via "Claude Terminal: Open / Focus Claude" before typing.
- **The palette shortcut is ignored until the window has focus**; `command()` retries it and clicks into the window. It is Ctrl+Shift+P: agent-browser sends F1 without a key code.
- **The child-process check lags**: VS Code refreshes it a few seconds after terminal output stops. Wait ~10 s after `/exit` before closing.
- **After Reload Window, VS Code keeps a revived terminal "busy"** until it is closed, even with no child process left (`plain` proves it's VS Code, not the extension). Don't test "exit then close" after a reload.
- **Git Bash's `bin\bash.exe` is a launcher** whose only child is `usr\bin\bash.exe`, which VS Code ignores (single child named `bash`). That is why Git Bash keeps the `cmd.exe` launch under fastLaunch.
- **`OpenConsole.exe` appears as a root** in the tree: it's ConPTY's host, not a terminal; ignore it.
- **Claude's own folder-trust prompt** swallows keystrokes in an untrusted `WORKSPACE`; use a folder Claude already trusts.
- **Node won't quote the program path with `windowsVerbatimArguments`**: when replaying a generated `shellArgs` string outside VS Code, spawn the shell by bare name with its folder on PATH.

## Troubleshooting

- `EPERM ... rm` on start: a previous run's VS Code still holds the profile. The driver kills its own instances on start and exit; if one survives: `Get-CimInstance Win32_Process -Filter "Name='Code.exe'" | ? { $_.CommandLine -like '*claude-terminal-run*' } | % { Stop-Process -Id $_.ProcessId -Force }`.
- The command palette never opens: the window never got focus or another modal is open. Look at the `-error.png` screenshot.
- `no CDP on port 9400`: another process holds the port, or VS Code didn't start. Set `CDP_PORT`, or `VSCODE_EXE` to `Code.exe`.
