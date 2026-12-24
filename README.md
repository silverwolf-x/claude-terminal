# Claude Terminal

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

> Not affiliated with, endorsed by, or sponsored by Anthropic. "Claude" is a trademark of Anthropic, PBC.

Run the [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code/overview) next to your code with one shortcut. Then switch to something else. This extension tells you **when Claude finishes** and, just as important, **when Claude is stuck waiting for your permission**. You get a sound, a desktop notification, or a push to your phone, and one click takes you back to the right session.

## Why

Claude Code often runs for minutes at a time. Most of that time you're either watching the terminal, or you switch away and come back to find it sat waiting on a permission prompt for ten minutes. This extension fixes both.

## Features

### 🔔 Alerts
- **Two kinds of alert**: *finished* and *needs your input* (permission prompt, question, plan review), each with its own sound.
- **Exact, from Claude Code itself.** Alerts come from Claude Code hooks, which the extension installs with one click. There is no guessing from timings or transcripts, so a long command that auto mode approved never rings as "needs your input". Each alert is linked to the terminal tab it came from.
- **Background work aware.** Progress updates from Monitors or background commands don't ring. The final summary does (see [Alerts](#alerts)).
- **Task duration** in the alert ("finished · my-app (3m 12s)"). You can also set a minimum duration so quick answers don't trigger an alert.
- **Desktop notifications** when VS Code is in the background (macOS, Windows, Linux). On Windows they come from VS Code itself, one per session (a newer one replaces it), and clicking one brings back the exact VS Code window that runs the session and opens it.
- **📱 Phone push** through **ntfy** or any **webhook**. A push is sent only if the alert is still unanswered after N seconds and you're away from VS Code.
- **No noise.** It stays quiet if you're already looking at that session. Each window only tracks its own workspace, so other windows don't repeat the alert. You can also mute everything (Do Not Disturb), set **quiet hours**, or turn on an optional **repeat reminder** and **voice announcement**.
- **Sound control.** Adjustable volume, 14 macOS sounds with live preview, or any wav/mp3/aiff file on every platform.

### 🗂 Sessions view
An activity-bar panel that lists recent sessions in this workspace, with their live status: **needs input**, **working**, **finished** or **idle**. Click a session to jump to its terminal, or resume it in a new one. You can also copy the session ID or open the transcript.

### ⌨️ Terminal
| Shortcut | Action |
|---|---|
| `Cmd/Ctrl+F1` | Open Claude, or focus the one already open |
| `Cmd/Ctrl+Shift+F1` | New parallel session |
| `Cmd/Ctrl+Alt+F1` | Jump to the session that needs you |
| `Cmd/Ctrl+Alt+K` | Send the current selection to Claude as `@file#L10-20` |

The extension also has **Continue Last Conversation** and **Resume a Conversation…** commands, plus "Send File to Claude" in the Explorer context menu. You can set a custom command or arguments, and choose whether Claude opens in the editor area or the panel.

While Claude is running, VS Code asks before you close the window, quit, or open another folder in this window, so a session is not cut off by accident. This sets VS Code's `terminal.integrated.confirmOnExit` to `hasChildProcesses` by default, which also covers other terminals running a program (for example a dev server). Set it to `never` to turn it off. Reloading the window does not ask while `terminal.integrated.enablePersistentSessions` is on. Once Claude exits, its terminal no longer asks (on Windows with `fastLaunch`, except for default shells other than PowerShell, cmd and Git Bash). After *Reload Window*, VS Code treats a restored terminal as busy until you close it, even once Claude has exited there (VS Code does the same for any terminal).

### 📊 Usage
The status bar shows today's token usage across all sessions, including their subagents and team mode teammates. The counts and how far each transcript was read are kept in `~/.claude/claude-terminal-state/usage.json` (token counts and message ids, no text), so a new window only reads what was added since. Hover it for today's cost, the cost and tokens of input, output, cache reads and cache writes, what each model cost, and your **plan limits**. Costs are estimated at public API prices. Claude prices come straight from [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing), checked every 15 minutes while you work, so a new model has its price as soon as it is published. Other vendors' prices come from a public snapshot ([LiteLLM's `model_prices_and_context_window.json`](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json)). Only each vendor's **official** price for its own models is used: Anthropic for Claude, OpenAI for GPT, Google for Gemini, DeepSeek, xAI, Moonshot, Z.ai (GLM), Alibaba (Qwen), Mistral and others. Reseller, gateway and cloud listings are ignored, so a model reached through Bedrock or OpenRouter still shows its maker's list price, and a model with no official price is left unpriced. The snapshot is downloaded at most once a day. Both are cached in `~/.claude/claude-terminal-state/`. The downloads are plain GETs and send none of your data. If one fails, the last cached copy is used, then a built-in table (Claude only). Set `claudeTerminal.usage.pricingUrl` to another snapshot, or leave it empty to stay offline. `claudeTerminal.usage.customPricing` overrides both.

**Plan limits.** For each Claude subscription OAuth token (`sk-ant-oat…`) found in `~/.claude/settings.json` (`env.CLAUDE_CODE_OAUTH_TOKEN*`), the environment or `~/.claude/.credentials.json`, the tooltip shows one row per token, the one in use first: how much of the 5-hour, weekly and Fable weekly windows is used, and when each resets. Each window also shows the dollars used of what the full window is worth at API list prices (`≈$70 / $260`). Anthropic does not publish that value, so it is estimated at every check, from the first one on. For the account you use in Claude Code, each rise of the share used is compared with the dollars spent meanwhile. The latest rises (about 30 points) count, so the estimate goes up and down with every check. Rises more than twice off the usual are left out: a burst of use by other programs, on other computers or on claude.ai, or work paid by another account. Steady use elsewhere at the same time cannot be told apart and makes the estimate too low. An account that has not yet been measured over 3% shows the dollars spent divided by the shares used of all accounts, which assumes they are on the same plan. Between two answers, the share and the dollars of the account in use move with what Claude Code spends, to a tenth of a percent. The server itself reports whole percents only, so the decimal is an estimate; warnings go by the server's number alone. Nothing but Claude Code's own transcripts and Anthropic's response headers is read. The measurements are kept in `~/.claude/claude-terminal-state/limits.json`, with a short hash for each account, never the token. The dollars are hidden while `claudeTerminal.usage.showCost` is off. The status bar shows the active token's binding window and turns yellow at 90 % and red at 98 %. 

**Live plan limits.** Every answer Claude Code gets, also those of its subagents, carries the current limits. With your consent (asked once, or *Claude Terminal: Enable Live Plan Limits*) the extension adds a small mod to `~/.claude/skills/terminal-limits-tap` that saves these limits and the account id to `~/.claude/claude-terminal-state/limits/`, and the numbers follow every answer at once, without a request. The mod runs in every Claude Code session, reads no token and sends nothing; `settings.json` and your status line stay as they are. Sessions that are already open need `/reload-plugins` or a restart. *Remove Live Plan Limits* and uninstalling the extension delete it. The tooltip says *live limits* while it works.

Without it, and for the accounts not in use, the numbers come from the rate-limit headers of a one-token request to `api.anthropic.com` (Fable, because a model's own weekly limit is only reported for requests to that model; Haiku if Fable is not available), repeated every `claudeTerminal.usage.limitsRefreshMinutes` (default 15) and, for the account in use while no live limits arrive, after about 1% of the 5-hour window was spent, at most once a minute (`0` = only on demand). Tokens are never shown or logged. Set `claudeTerminal.usage.showLimits` to `false` to turn this off.

**API credit.** Anthropic has no balance endpoint, and a normal API key (`sk-ant-api…`) may not read any billing data, so the dollars come from an **Admin key**: create one in the [Claude Console](https://platform.claude.com) under *Settings → Admin keys* (an individual account first sets up an organization under *Settings → Organization*) and put it in `~/.claude/settings.json` as `env.ANTHROPIC_ADMIN_KEY`. An Admin key cannot call models, so it cannot spend credit. `claudeTerminal.usage.apiCredit` says how much the credit is and when it is renewed: the default is `{"amount": 100, "refresh": "20"}`, $100 renewed on the 20th of each month, counted from the latest 20th (a range such as `"12-20"` also works). A one-off credit uses `{"amount": 5, "since": "2026-12-17"}` (add `"expires"` if it has an end date); `{"amount": 100}` alone is a plan's monthly credit, counted from the 1st. The tooltip then shows the API credit like a plan window: the share spent, the dollars of the credit and the day it starts over, and below that today's spend, what is left and when a one-off credit ends. The spend is the whole organization's (every key in it draws on the same credit), since the latest renewal day, the grant day, or the 1st of the month; finished days are Anthropic's own figures from the cost report; today, and a day the cost report has not caught up with, are the token usage at API list prices, marked `≈`. Without an amount, only the dollars spent are shown. Each API key (`ANTHROPIC_API_KEY` and any other `sk-ant-api…` value in `env`) is also checked with a plain one-token request; a key that no longer works is listed with the reason, such as *out of credit*. Claude Code uses an API key before a subscription, so while `ANTHROPIC_API_KEY` is set the status bar shows the share of the credit spent (`API 13%`), or the dollars spent without an amount (`API $12.50`). Keys are only ever sent to `api.anthropic.com` and never shown or logged.

### ☕ Keep awake
While a Claude session is working (from your prompt until Claude finishes, including background tasks it is still waiting on), the computer does not go to sleep from inactivity. The display can still turn off, and sleeping manually or closing the lid works as usual. Background work counts: a session stays "working" until its last background subagent, background command or Monitor ends. The lock is released a minute after the last session finishes, when its terminal is closed, or after 30 minutes with no sign of life (4 hours while only background tasks run; a background subagent's writes count as life). On battery, Windows ends any such request after about 5 minutes. It uses the system's own tool: `SetThreadExecutionState` on Windows (held by the background alert helper), `caffeinate -i` on macOS, `systemd-inhibit --what=idle` on Linux. It needs the hooks; turn it off with `claudeTerminal.power.keepAwake`.

## Alerts

Alerts need Claude Code hooks. On first start the extension offers to install them, and until you do, the status bar shows **Claude alerts off**; click it to install. You can also run **Claude Terminal: Enable Alerts (Install Claude Code Hooks)**. This adds `SessionStart`, `UserPromptSubmit`, `Notification`, `Stop` and `SessionEnd` hooks to `~/.claude/settings.json`. It also adds `PreToolUse` / `PostToolUse` hooks, scoped to `AskUserQuestion` and `ExitPlanMode` only, so ordinary tool calls never run a hook.

- Your other settings and hooks are kept. The file is updated atomically, a timestamped backup is saved, and symlinked dotfiles are written through.
- Each hook writes one small file to `~/.claude/claude-terminal-events/`. Files older than an hour are deleted automatically. Nothing leaves your machine.
- Sessions that were already running when you installed the hooks are picked up after they restart.
- To undo it, run **Remove Claude Code Hooks**. Uninstalling the extension removes the hooks too, along with its event and state folders and the settings backups it took. Without hooks the extension still runs Claude, lists sessions and shows usage, but it doesn't alert.
- Background work: when Claude only answers an event from a background task (a Monitor or a background command, delivered as `<task-notification>`) and tasks are still running, the *finished* alert is held back. If no new prompt or event arrives within `claudeTerminal.notification.backgroundTurnDelaySeconds` (default 180 s), that last turn counts as finished and you are alerted. This catches Claude's final summary even when a Monitor never exits (e.g. `tail -F`), without a ring for every progress update. Turns you start yourself always alert at once. Set the delay to `0` to never alert for these turns, or turn on `claudeTerminal.notification.alertOnBackgroundTurns` to alert for each of them immediately.
- `~/.claude` is shared by VS Code, Insiders, Cursor and other editors. If you use this extension in more than one of them, uninstalling it from one also removes the hooks for the others. Run **Enable Alerts** again there.

## Phone notifications

Run **Claude Terminal: Set Up Phone Notifications…** and pick one:
- **ntfy** – free and no account needed. Install the ntfy app and subscribe to the topic the setup generates.
- **Webhook** – receives a POST with JSON `{title, message, kind}`. Use it for Bark, Telegram, Slack, Discord, Feishu, Home Assistant or anything else that accepts a webhook.

Credentials are stored in VS Code's secure storage, not in `settings.json`. By default a push only says *"Claude finished"* or *"Claude needs your input"*. The `claudeTerminal.push.content` setting can add the project name, or the reply summary and the command waiting for approval. A push is sent only if the alert is still unanswered after `push.delaySeconds` and no VS Code window is focused.

## Privacy & security

- Everything is processed locally. The only network requests are the phone pushes you configure, the daily download of the public price list (a plain GET; set `claudeTerminal.usage.pricingUrl` to empty to turn it off), and the plan-limits check, which sends each local OAuth token, API key and Admin key only to `api.anthropic.com` (set `claudeTerminal.usage.showLimits` to `false` to turn it off).
- Settings that run commands or reach the network (`terminal.command`, `terminal.args`, custom sound files, push provider and server) can only be set in **user** settings. A repository's `.vscode/settings.json` cannot change them.

## Requirements

- The Claude Code CLI must be installed and available on your `PATH`.

## Development

```bash
pnpm install
pnpm run check     # lint + tests
pnpm run package   # bundle into dist/ and build the .vsix
```

To release, set the new version in `package.json`, put the notes under a `## <version>` heading in `CHANGELOG.md`, then push a matching tag:

```bash
git tag v12.0.3 && git push origin v12.0.3
```

The Release workflow checks that the tag matches `package.json`, runs the full test suite, and publishes a GitHub Release. The release has the `.vsix` attached and that version's changelog as its notes.

### Translations

The UI follows VS Code's display language. English is the source; Simplified Chinese ships with the extension.

- **Settings, commands and views:** the English text is in `package.nls.json`, and each translation is in `package.nls.<locale>.json` (for example `package.nls.zh-cn.json`).
- **Messages shown at runtime:** written in the code as `l10n.t('English text')`. `pnpm run l10n:export` collects them into `l10n/bundle.l10n.json`, and each translation is in `l10n/bundle.l10n.<locale>.json`. The English text is the key; `{0}` stands for a value filled in at runtime.
- **Adding a language:** copy both English files under the locale's name and translate the values. Keep every `{0}`, `$(icon)`, `` `code` ``, `#setting#` and `[link](command:…)` as they are.

`pnpm run check` fails when a string has no translation, a translation drops one of those tokens, or `l10n/bundle.l10n.json` no longer matches the code. Voice announcements (`sound.speak`) stay in English, because a system without a voice for the display language would read them garbled or not at all.


## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE.txt): MIT-style terms for everyone except Anthropic, PBC. The parts that come from [cjnoname/claude-terminal](https://github.com/cjnoname/claude-terminal) stay under the MIT license.
