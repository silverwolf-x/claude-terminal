# Agent Note: 后台任务驱动的中间回合不再报“完成”

Status: implemented

## Problem

在 auto 模式下，Claude 常用 Monitor 或后台命令跑长任务。每当任务输出一条事件，Claude Code 就把一条 `<task-notification>` 当作用户消息注入，Claude 简短回应一句（如 “Waiting.”、“等通配和 1 分钟两组”）然后结束回合，于是触发一次 `Stop` hook。扩展把每个 `Stop` 都当作“完成”来响铃，一次任务能连响十来次，可此时 Claude 既没有真正停下，也没有在等用户。

另有一个误报：时间猜测法（不知道一个工具调用是否需要授权时，运行超过 N 秒就当成“等待授权”）对 auto 模式下运行很久、但已自动放行的 Bash 命令，会报出“需要你的输入”。可是装了 hook 的会话已经能通过 `Notification/permission_prompt` 精确收到真正的授权请求。

## Decision

- **回合来源**：只由 `<task-notification>` 开启、期间没有人工输入的回合，算作“自动回合”。`UserPromptSubmit` 时看 `prompt` 文本，`Stop` 时结算；逻辑在纯函数 `core/hookEvents.reduce()` 里。如果某个窗口没看到这一回合的开头（例如回合中途才打开窗口），按普通回合处理并正常提醒。
- **是否压制**：自动回合结束时，如果 `Stop` 的 `background_tasks` 里还有 `running`/`pending` 的任务（`hookEvents.runningBackgroundTasks`），就不立即报“完成”，而是返回 `hold`。老版本 Claude Code 没有 `background_tasks` 字段，按 0 个任务处理，照常提醒。
- **延迟补报**：`host/alerts.hold()` 为每个会话挂一个计时器，时长为 `notification.backgroundTurnDelaySeconds`，默认 180 秒。期间只要来了新的 `UserPromptSubmit` 或 `SessionStart`（人工或自动的都算），就会产生 `ack`，计时器取消；到期仍无动静，就把最后这个回合当作“完成”报一次。这样永不退出的 Monitor（如 `tail -F`）的最终总结也能响，中间的进度回合仍然不响。设为 0 表示这类回合永不提醒。
- 人工发起的回合一律立即提醒，即使后台任务还在运行。设置 `notification.alertOnBackgroundTurns` 后，每个自动回合也立即提醒。
- 授权时间猜测已随 transcript 检测整体删除，授权提醒只来自 `Notification` hook；见 [hooks-only-alerts](../architecture/2026-11-30-hooks-only-alerts.md)。
- `<task-notification>` 不会被用作会话标题（`reduce` 的 `title` 只取人工输入的 prompt，`transcriptHead.isHumanPrompt` 也会排除它）。

## Alternatives considered

- **凡是后台任务还在运行就不报完成（不管回合是谁发起的）** — 最强理由：语义最纯粹，Claude 会被下一个事件唤醒。否决原因：常驻 dev server 这类后台任务永远不会结束，会让所有真正的完成都静音。
- **只要是 `<task-notification>` 回合就不报（不看后台任务）** — 最强理由：规则简单。否决原因：后台 `npm test` 跑完通知 Claude、Claude 总结结果，这是真正的结束，用户需要知道。
- **压制后改用 `idle_prompt`（60 秒无输入）延迟补报** — 最强理由：能覆盖“最后一次总结”。否决原因：用户本地日志里，中间回合之间的间隔也超过 60 秒（15:33:41 的 `idle_prompt` 就落在两次 Monitor 事件之间），照样误报。
- **把 `alertOnBackgroundTurns` 默认打开** — 最强理由：最后一次总结一定立即响。否决原因：这等于让每个中间进度回合都立即响，回到最初要修的误报（用户本地 15:31–15:35 约十次）。最终和用户一起选了延迟补报。

## Consequences

- **收益**：Monitor 驱动的长任务不再每个事件都响一次。auto 模式下的长命令不再误报“需要输入”。
- **代价与已知上限**：永不退出的 Monitor 的最终总结会晚 `backgroundTurnDelaySeconds` 才响（默认 3 分钟）。如果两次进度事件的间隔超过这个时长，中间回合也会被补报一次。用户本地日志里最长间隔约 91 秒，3 分钟留有余量，事件更稀疏的任务可以调大。如果 Claude Code 将来提供“任务已全部完成”之类的明确信号，应改用那个信号，不再按时间猜。授权检测此后完全依赖 hook 的 `permission_prompt`，如果某个 Claude Code 版本不再发这个事件，就需要恢复时间猜测。

## Verification

`test/core.test.js` 的 `background task turns are held while tasks run…` 和 `task notification text and background task counting` 覆盖判定逻辑；`test/extension.test.js` 的 `background task turns are held; a quiet period alerts once; a new event cancels the hold` 在 GitHub Actions 的 macOS job 上，用真实 hook 命令验证延迟补报、取消以及 `alertOnBackgroundTurns`。
