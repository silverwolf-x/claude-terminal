# Changelog

## 12.0.29
- **Plan limits follow your use without a mod.** The mod for Claude Code from 12.0.28 is gone, with its commands, its question and its files. The extension asks Anthropic itself, sooner (after about 0.1% of the 5-hour window, at most every 10 seconds, in the window you are working in) and with a faster request (Haiku, unless Fable was used).
- **The status bar shows spending at once**, within 25 ms after a transcript was written instead of half a second.
- **The tenths of a percent no longer lag.** A rise is noticed some time after it happened; that delay is now taken into account.

## 12.0.28
- **Live plan limits.** The limits were asked for with a request every few minutes. Every answer Claude Code gets already carries them, so a small mod for Claude Code (*Enable Live Plan Limits*, asked once) now passes them on: the status bar follows each answer, also of subagents, within a fraction of a second and without a request. In between, the share of the account in use moves with the dollars spent, to a tenth of a percent (*5h 34.6%*). Without the mod the checks by request stay, now only for the account in use when they come from spending.
- **Usage follows the transcripts at once** instead of every 30 seconds, a window that is over shows 0% right away, and switching the token in `settings.json` is noticed.
- **Uninstalling reports** what it could not remove instead of hiding it.
- **Plan limits in dollars follow every check, down as well as up.** The highest measurement counted for a week, so one wrong check could hold the estimate: a 5-hour window worth about $300 showed $660 for a day, and checks that should run after 1% of it ran after 2%. Now the latest rises of the share count together, and those far off the others are left out. What 12.0.27 measured is used from the first check on; older measurements start over.

## 12.0.27
- **Plan limits show dollars at once and follow use.** Every limit row has its dollars from the first check, instead of after a 5% rise, and use from before that check counts too. A check now also runs after about 1% of the 5-hour window was spent, at most once a minute. What 12.0.25 and 12.0.26 measured is kept.

## 12.0.26
- **New windows show usage at once.** Every new window read the last seven days of transcripts again. The counts are now kept in `~/.claude/claude-terminal-state/usage.json`, and a new window reads only what was added since (about 0.05 s instead of 1.2 s with 1 GB of transcripts). The first window after the update still reads the whole week once.
- **A smaller package that loads faster.** The extension ships as one minified bundle: 15 files instead of 42, and its code loads in about 5 ms instead of 13 ms.
- **Web requests no longer hang.** A limit, API credit or key check whose answer stalls now times out. A saved price list that cannot be read is no longer ignored silently.
- **New license:** MITNC-1.0. The parts that come from cjnoname/claude-terminal stay under the MIT license.

## 12.0.25
- **Plan limits in dollars are measured, for each account.** The shares of all accounts were added up as if they were on the same plan, and any use outside Claude Code made the result too low. Now each 5% rise of an account's share is one measurement, and those disturbed by other programs, other computers or claude.ai are left out. The dollars used cover all of that use, and between two checks they follow what Claude Code spends.
- **Next to no work in the background.** On Windows and macOS a refresh reads only the transcripts that changed instead of looking at every one (0.03 ms instead of 15 ms with 3,800 files).
- **Claude prices come from Anthropic's pricing page,** checked every 15 minutes. They came from a snapshot downloaded once a day, and a model newer than that (Opus 5.6, Sonnet 5.6) was silently priced too high by a built-in guess. A model without a published price is now named in the log, and the built-in prices are up to date.

## 12.0.24
- **A redrawn usage tooltip.** It is now a picture instead of Markdown tables, which could not control column widths or a meter's length. Every limit is one line with the same columns: a meter, the share used, *used / limit* in dollars, and when it resets. Plan windows and the API credit read alike (*≈$70 / $260*, *≈$9.44 / $100.00*).
- **Meters are to scale.** They had six cells, so 9%, 17% and 24% all looked the same and 5% looked empty.
- **Today at a glance:** the total, a bar showing how the models share it, and the four kinds of token side by side.
- Light, dark and both high-contrast themes have their own colors, and the picture follows a theme change. Screen readers get the same content as text.

## 12.0.23
- **Subagents and team mode now count.** Today's tokens and cost only covered the main sessions: Claude Code writes subagents, teammates and workflow agents to files of their own (`<session>/subagents/`), which were never read. A message copied into a second transcript (a resumed or forked session) is counted once.
- **What the plan limits are worth in dollars.** The 5-hour and weekly columns show the value of the full window at API list prices (*5 hours ≈$260*), and each token what it has left (*≈$200 left*). It is the dollars spent on this computer since the window opened, divided by the share used, so it needs at least 5% used. With several accounts it assumes they are on the same plan.
- **Faster refresh.** Only the lines that carry usage are decoded, and prices are looked up once a model instead of once a message.
- A transcript that cannot be read or parsed is now reported in the log instead of being skipped silently.

## 12.0.22
- **The API credit renews on the 20th.** `claudeTerminal.usage.apiCredit` now defaults to `{"amount": 100, "refresh": "20"}`: $100 a month, counted from the latest 20th. A credit renewed on one day shows the date it starts over (*resets 12/20*), like the plan windows, instead of "renews on the 20th".

## 12.0.21
- **A monthly renewed gift credit, by default:** `claudeTerminal.usage.apiCredit` now defaults to `{"amount": 100, "refresh": "12-20"}`: $100 renewed each month between the 12th and the 20th, counted from the latest 12th, with "renews the 12–20th" in the tooltip. A single day works too (`"refresh": "5"`); `since` and `expires` still describe a one-off credit, and neither still means a plan's monthly credit from the 1st.

## 12.0.20
- **Promotional (gift) credit.** `claudeTerminal.usage.apiMonthlyBudget` is replaced by `claudeTerminal.usage.apiCredit`: `{"amount": 5, "since": "2026-12-17"}` counts the spend from the day a gift credit was granted, across months, and never shows a reset; add `"expires"` to show its end date. Without `since` it is a plan's monthly credit, counted from the 1st, as before.
- **The API credit lines up with the plan limits.** It is now a section of the plan-limits table, under a bold header row (*Spent · Left · Today*), so its meter sits in the same column as the 5-hour meters instead of in a table of its own with different column widths. A key that does not work gets a row of its own with the reason.

## 12.0.19
- **API credit in dollars.** The per-minute request and token counts are gone from the usage tooltip. With an Admin key (`sk-ant-admin…`, as `ANTHROPIC_ADMIN_KEY` in `~/.claude/settings.json` `env`) it shows what your Claude Console organization spent on the API this month and today. Finished days are Anthropic's own figures; today is the token usage at API list prices (`≈`). Set `claudeTerminal.usage.apiMonthlyBudget` (for example `100` for the API credit included with Max) to see the same meter as the plan limits, the share spent, what is left and when it resets. Anthropic has no balance endpoint, and a normal API key may not read billing data at all; an Admin key cannot call models, so it cannot spend credit. A key that no longer works is still listed with the reason, such as *out of credit*.
- The status bar shows `API 13%` of the budget, or `API $12.50` without one, while `ANTHROPIC_API_KEY` is in use.

## 12.0.18
- Consistent meters: the API key table now fills its meters with the share *used*, like the plan limits, with the share beside it and `remaining/limit` and the refill time below. The status bar shows `API 2%` (used) instead of `API 98% left`.

## 12.0.17
- Usage tooltip polish: a share is never shown above 100% (a window at 102% reads 100%), and the API table heading is shorter (*API limits*), so it no longer wraps onto two lines.

## 12.0.16
- **API keys show what is left.** For a Claude Platform key (`ANTHROPIC_API_KEY`, `sk-ant-api…`, from `~/.claude/settings.json` `env` or the environment), the usage tooltip now has an *API key limits* table: the requests, input-token, output-token and token allowances left, as a meter and `remaining/limit`, and the time each refills. While an API key is set (Claude Code prefers it to a subscription), the status bar shows its tightest allowance, such as `API 98% left`. Anthropic has no balance endpoint for an API key, so a prepaid amount cannot be shown; a key without credit reads *out of credit*. The check is one plain 1-token request to `api.anthropic.com` with your `ANTHROPIC_MODEL` (else Haiku), repeated like the plan-limits check.
- Development moved from npm to pnpm (`pnpm-lock.yaml` replaces `package-lock.json`); `pnpm run check` runs lint and tests.

## 12.0.15
- **Simplified Chinese.** The extension follows VS Code's display language: settings, commands, the Sessions view, status bar items, dialogs, notifications and phone pushes are translated, and times use that language's format. English stays the default for every other language. Voice announcements stay in English, because a system without a Chinese voice would read them garbled or not at all. To contribute a language, see *Translations* in the README.
- **A compact usage tooltip that holds up with many models and tokens.**
  - **Headline:** today's total, then the tokens and the two biggest models' costs on one line; any other models are summed up.
  - **Cost and tokens:** one small table, with the four token kinds as columns and cost and tokens as rows.
  - **Plan limits:** one row per subscription token, one column each for the 5-hour, weekly and Fable weekly windows. Fable is the only model with a weekly limit of its own; the column is left out when no token has it.
    - Each cell has a meter in the theme's colors (yellow near a limit, red at it, each with its icon), the share used, and when the window resets. The reset time is "in N minutes" within the hour, otherwise the time, with the weekday whenever it is not today: a 5-hour window resetting after midnight reads "Thu 01:15".
    - The token in use comes first (✓), then the others with the most headroom first; tokens that failed to check come last.
    - With more than four tokens, the spare ones take one line each.
  - **Footer:** one line with *Refresh*, the price source and the check time.
  - Long model names, long token names and server error messages are shortened, so they no longer widen the tooltip. Amounts have thousands separators.
- **Up to 20 subscription tokens are checked.** It was 8, and any others were left out without a word. Tokens beyond 20 are now counted in the tooltip.
- **Fixed: on first launch, the Python extension's `& .venv\Scripts\Activate.ps1` ended up in Claude's prompt.** The Python extension types that line into every new terminal. While it is still starting up, the line can arrive after Claude is already running. Claude terminals are now created hidden and shown right away, which makes the Python extension skip them. Nothing else about them changes.
- **The Sessions view lists the last week by default** (`sessions.recentHours` is now 168, up from 24), so Friday's sessions are still there on Monday. The list still shows at most 50 sessions.

## 12.0.14
- **Fixed: the computer could sleep while Claude was still working in the background.** Keep-awake let go 60 s after a turn ended even when a background subagent, background shell or Monitor was still running (for example right after a subagent handed back its report, or once a held "finished" alert fired). A session now counts as working until the last of its background tasks ends, for up to 4 hours without any sign of activity (background subagents' own transcripts count as activity). A subagent handing back its report no longer counts as you typing, so it no longer triggers a premature "finished" alert either. The screen may still turn off. On battery, Windows ends any keep-awake request after about 5 minutes; that is a Windows limit.
- **Uninstalling also removes the `settings.json.claude-terminal-*.bak` backups** the extension took each time it edited `~/.claude/settings.json`. Other backups are left alone.
- Cleaner shutdown: pending speech and the start-up prompt are cancelled when the extension stops, and the shared focus timestamp is only written when phone push waits until you are away.
- **Windows: alert sounds and notifications come within milliseconds instead of 1–1.5 s.** One background PowerShell now plays the sound, shows and withdraws notifications, speaks, and keeps the computer awake, instead of starting a new PowerShell for each of these. It starts when a Claude session in this window begins a turn, so it is ready when the turn ends, and exits after 5 idle minutes (not while keeping the computer awake). It uses about 55–95 MB of memory while it runs. If it fails, alerts fall back to one-off commands.
- **Windows: when an alert sound has to start its own PowerShell, it uses PowerShell 7 (`pwsh`) if installed:** the sound starts in about 0.3 s instead of 1.5 s. Notifications and speech stay on Windows PowerShell (PowerShell 7 cannot show them).
- **Windows with Git Bash: each hook event takes about 60 ms instead of 170 ms** (fewer programs started per event; old event files are still cleaned up, now on about one event in 32). Existing installs show as outdated once; click the status bar item to update.

## 12.0.13
- **VS Code asks before stopping a running Claude.** Closing the window, quitting, or opening another folder in the same window now asks for confirmation while Claude is running in a terminal, like the official extension does for its chat sessions. VS Code gives extensions no way to veto a shutdown, so this turns on VS Code's own `terminal.integrated.confirmOnExit: hasChildProcesses` by default. It also asks for other terminals that are running a program. Reloading the window does not ask, because terminals survive a reload (unless `terminal.integrated.enablePersistentSessions` is off). Your own value for the setting still wins; set it to `never` to turn this off. A Claude terminal no longer counts once Claude has exited:
- **Windows `fastLaunch`: PowerShell and cmd now host Claude themselves** instead of opening after it under `cmd.exe`, so an idle terminal no longer asks. PowerShell starts without its profile, runs Claude, then loads your profiles as a normal start would (about 0.15 s slower than before, still about 0.4 s faster than without `fastLaunch`). Git Bash keeps the `cmd.exe` launch (VS Code would not see Claude under Git Bash's launcher) and now opens as a login shell (`--login -i`), like VS Code's own Git Bash profile.
- **Windows Git Bash without `fastLaunch`** starts the real `usr\bin\bash.exe`, so VS Code sees a running Claude and asks before closing.
- After *Reload Window*, VS Code treats a restored terminal as busy until it is closed, even once Claude has exited in it. VS Code does this for every terminal; the extension cannot change it.

## 12.0.12
- **Windows: alerts arrive about a second sooner.** Claude Code runs hooks through Git Bash when it is installed, so the hooks are now a plain shell command (~0.15 s) instead of starting PowerShell for each event (~1.3 s). Sessions are recognised sooner and each turn costs one PowerShell start-up less. Existing installs show as outdated once; click the status bar item to update. Without Git Bash nothing changes.
- **Windows: Claude starts faster (`claudeTerminal.terminal.fastLaunch`, on by default).** It starts Claude straight from `cmd.exe` instead of typing it into your default shell, skipping the shell profile and shell integration before Claude starts (about 0.6–0.9 s faster here). Your default shell opens when Claude exits. It falls back to the normal launch when `cmd.exe` cannot find the command (a PowerShell alias, or a PATH entry only your profile adds) or the command line has cmd special characters. Turn it off if Claude needs environment variables or a proxy that your shell profile sets.

## 12.0.11
- **Fixed: "Claude finished" stayed in the status bar after turning finish alerts off,** and clicking it opened a *"would run it twice"* dialog whose *Cancel* left everything as it was. Turning `notification.onDone` / `onAttention` off now clears what is already showing (status bar, badge, phone push, repeat sound), and a cancelled dialog clears the alert it came from.
- **Only the window that runs a session shows its alert.** Another window with the same folder open no longer shows a bell that could only lead to that dialog.
- **"Needs input" no longer outlives the wait.** Approving a permission clears the alert as soon as Claude carries on (seen from the transcript, as Claude Code has no hook for it), and a finished turn always ends it, even when the finished alert itself is skipped (turned off, shorter than `minDurationSeconds`, or you were looking).
- **The resume warning says where the session runs** (another VS Code window, a terminal Claude Terminal didn't start, or a terminal this window hasn't recognised yet), and it stops once Claude exits there: the new `SessionEnd` hook reports that. Existing installs show as outdated; click the status bar item to update. Several Claude terminals revived at once are no longer taken for another window's.
- `notification.showBell` off now also hides the activity bar count and the ● in the session list.
- Windows: a notification is withdrawn from Action Center once its alert is handled, and clicking an old one only brings VS Code forward instead of resuming a closed session. A toast stays silent only when the extension actually plays its own sound (not at volume 0).
- A closed terminal no longer leaves its session marked *Needs input*.

## 12.0.10
- **Fixed: after *Reload Window*, jumping to a session opened a second copy** (`claude --resume`) instead of the terminal it was running in, and its alerts were treated as coming from another window. VS Code revives terminals without the environment that identified them; the extension now also remembers each terminal's shell process id and recognises revived terminals by it. Terminals started by an older version are recognised from their first hook event.
- Jumping to a session that last ran in a terminal this window does not own asks before resuming it here.

## 12.0.9
- **Windows notifications, reworked after Pi Desktop.** They now show as *Visual Studio Code* (its own icon and notification settings) instead of *Windows PowerShell*, with *Claude Terminal* as the source line. Each session keeps one notification: a newer alert replaces the previous one instead of piling up. Clicking it focuses the very VS Code window that runs the session (even with several windows open) and opens the session; a click on a session that is gone just brings the window forward. The toast is silent when the extension already plays its own sound.

## 12.0.8
- **Windows: click a desktop notification to jump to the session** in VS Code.
- **Windows: hooks never hold Claude up.** Each hook starts PowerShell, which takes about a second and occasionally stalls (antivirus, load) until Claude Code's timeout, delaying your prompt by up to 30 s. The hooks are now installed with `async: true`, so Claude Code starts them in the background and moves on. Existing installs show as outdated; click the status bar item to update.
- A plan review or question no longer alerts twice (once for the dialog, once for Claude Code's own permission prompt).
- A turn interrupted with Esc no longer stays "running" (and no longer keeps the computer awake); approving a permission no longer lets it sleep mid-turn.
- Usage tooltip: share of cost as a plain percentage; one line when every token's limit check fails the same way; the active token marked with ✓.

## 12.0.7
- **Fable weekly limit.** The limit check now asks Fable (falling back to Haiku when Fable is not available to a token), because Anthropic reports a model's own weekly limit only on requests to that model. The tooltip shows it as *Weekly · Fable*. Any other window Anthropic reports gets its own column too.
- **Cleaner usage tooltip**, in VS Code's default style with no custom colors. It opens with today's cost as a heading, followed by tokens and models. Each token kind gets a *share of cost* bar. Plan limits are one table with one row per token and one column per window; each cell shows usage, then time to reset and the reset time on a second line. *Limit reached*, *not on this plan* (—) and token errors each get their own cell.

## 12.0.6
- **Keep the computer awake while Claude works** (`power.keepAwake`, on by default). From the moment you send a prompt until Claude finishes, including background tasks it is still waiting on, idle sleep is held off. The display can still turn off; manual sleep and closing the lid still work. It uses the system's own tool (`SetThreadExecutionState` on Windows, `caffeinate -i` on macOS, `systemd-inhibit --what=idle` on Linux), so there are no new dependencies. The lock is released one minute after the last session finishes, when its terminal is closed, or after 30 minutes with no sign of life (a crashed session never sends its *finished* hook).

## 12.0.5
- **Plan limits in the usage item.** For every Claude subscription token (`sk-ant-oat…`) in `~/.claude/settings.json` (`env`) or `~/.claude/.credentials.json`: the 5-hour and weekly windows (and any other window the plan has), each with a progress bar, the reset time and a countdown. The token in use is marked; its binding window is shown in the status bar (yellow from 90 %, red when the limit is reached). Checked every 15 minutes (`usage.limitsRefreshMinutes`, `0` = only on click) with a 1-token Haiku request per token; turn off with `usage.showLimits`.
- **Redesigned usage tooltip:** one table with tokens *and cost* per kind (so it is obvious that cache reads are most of the bill), a total row, a per-model table only when more than one model was used, and a refresh link.

## 12.0.4
- The usage tooltip no longer lists `<synthetic>` ("price unknown"): these are placeholder messages Claude Code writes for API errors such as a dropped connection, with zero tokens. Models with no tokens today are no longer listed.

## 12.0.3

**Breaking: alerts now come only from Claude Code hooks.**
- Until the hooks are installed, the status bar shows "Claude alerts off"; one click installs them.
- Transcript-based detection is removed: polling session files, emulating permission rules, and the timing-based "permission needed" guess. That guessing was the source of false alarms, for example a long command that auto mode approved ringing as *needs your input*.
- New hooks: `PreToolUse` / `PostToolUse`, scoped to `AskUserQuestion` and `ExitPlanMode` only. Questions and plan reviews alert exactly, and clear when answered. Hooks installed by 2.x are reported as outdated, with a one-click update.
- The *finished* alert shows Claude's last message, taken from the `Stop` hook.
- New sessions start as plain `claude`; the terminal is identified by the hook, so `--session-id` is no longer added.
- Removed settings: `notification.detectPermissionPrompts`, `notification.permissionDelaySeconds`, `terminal.assignSessionId`, and the 1.x `notification.sound`.
- Removed phone push providers: Bark and Telegram. Use a webhook (both accept one) or ntfy. Existing Bark/Telegram users get a notice, and turning push off also deletes the old credentials.

**Performance**
- Session transcripts are no longer read while Claude works. The session list reads only the first 64 KB of each recent transcript, asynchronously.
- All file access in the extension host is asynchronous. One watcher on the events directory replaces one watcher per project directory.
- Usage is recomputed only when hook activity says something changed, plus every 5 minutes.

**Other changes**
- Usage cost now comes from a public price snapshot (LiteLLM `model_prices_and_context_window.json`) instead of a hard-coded table. Any model with an official vendor price is priced (Claude, GPT, Gemini, DeepSeek, Grok, Kimi, GLM, Qwen, Mistral…). Only the maker's own list price is used, never reseller, gateway or cloud prices. The snapshot is refreshed daily and cached, and the built-in table is used only as a fallback. Cache-read, 1-hour cache and long-context (>200k) prices come from the snapshot. New setting `usage.pricingUrl`; leave it empty to stay offline.
- No more *finished* alerts for intermediate turns: when Claude only answers a background task event (`<task-notification>` from a Monitor or a background command) while tasks are still running, the alert is held back. If nothing new happens within `notification.backgroundTurnDelaySeconds` (default 180 s), the last turn counts as finished and alerts. This also catches the final summary of a Monitor that never exits. `notification.alertOnBackgroundTurns` alerts for every such turn immediately.
- Task notifications are no longer used as session titles.

## 2.0.3
- Editor title button now uses the colored logo instead of a dark monochrome icon.

## 2.0.2
- Removed "Unofficial" wording from the listing.

## 2.0.1
- New original icon.
- Sessions view in the activity bar: live status, jump to a session or resume it.
- Permission-prompt detection based on your Claude Code permission rules and mode, including messages with several tool calls.
- New sessions launch with `--session-id`, so alerts are linked to the exact terminal even without hooks.
- Optional precise mode using Claude Code hooks: each event is written to its own file (safe when several sessions fire at once), the hook commands are home-relative and clean up after themselves, and the hooks are removed on uninstall. Sessions whose hooks aren't running still alert through transcript detection.
- Phone push via ntfy, Bark, Telegram or webhook. Credentials are kept in secure storage, pushes contain no project details by default, and muting or responding cancels a pending push.
- Only one VS Code window alerts for a given event. Windows without a folder only track their own terminals. Runs of `claude -p` started by a tool never alert.
- Task duration shown in alerts; optional minimum duration; quiet hours; voice announcements; Windows desktop notifications; volume control and custom sound files on every platform.
- Send the current selection or a file to Claude as an `@file#L` mention. If Claude isn't running yet, the mention is copied to the clipboard instead.
- Today's token usage in the status bar: read incrementally, resets at midnight, unknown models are not priced, and custom prices can be set.
- `~/.claude/settings.json` is written atomically, with a backup and conflict detection.
- Settings that run commands are user-level only, so a workspace cannot override them.
- If you turned sounds off in 1.x (`notification.sound`), they stay off (now `sound.enabled`).
- Fixed: missed alerts when the transcript ended with metadata lines or a new project folder was created; duplicate alerts across windows; stale alerts when old sessions were touched.

## 1.3.1
- Open Claude CLI in the editor area with Cmd+F1, plus a sound and status bar bell when Claude finishes.
