// Pure interpretation of Claude Code hook events: what one event means for its session and which
// alert (if any) it raises. No I/O, no timers, no vscode — the host applies the result.
const { summarize } = require('../util');
const l10n = require('../l10n');

/** Tools whose call means Claude is waiting for the user (question / plan review). */
const ASK_TOOLS = ['AskUserQuestion', 'ExitPlanMode'];
const ASK_MATCHER = ASK_TOOLS.join('|');

/**
 * Text Claude Code injects as a user turn on its own: a background task finishing or a Monitor
 * emitting an event (`<task-notification>…`), or a background subagent handing its report back
 * ("Another Claude session sent a message: <agent-message …>"). Such turns are not the human talking.
 */
function isAutoPromptText(text) {
  return /^\s*(?:<task-notification>|<agent-message[\s>]|Another Claude session sent a message:)/.test(String(text || ''));
}

/**
 * Background tasks (Monitors, background shells) still running when a Stop hook fired. Each may
 * wake Claude up again with a `<task-notification>` turn, so a stop with running tasks is not
 * necessarily the end of the work. Older Claude Code versions don't send the field: 0.
 */
function runningBackgroundTasks(ev) {
  const list = Array.isArray(ev?.background_tasks) ? ev.background_tasks : [];
  return list.filter((t) => t && (t.status === undefined || t.status === 'running' || t.status === 'pending')).length;
}

function askMessage(ev) {
  if (ev.tool_name === 'ExitPlanMode') return l10n.t('Plan ready for review');
  const i = ev.tool_input || {};
  const q = i.questions?.[0]?.question || i.question;
  return q ? summarize(l10n.t('Question: {0}', q)) : l10n.t('Claude has a question');
}

/**
 * @typedef {{turnOpen?: boolean, turnHuman?: boolean, turnAuto?: boolean, promptAt?: number, humanPromptAt?: number, waiting?: 'ask'|'permission', waitingAt?: number, bgRunning?: number, bgSince?: number}} Turn
 *   Per-session turn bookkeeping, mutated by `reduce`. bgRunning: background tasks (subagents,
 *   background shells, Monitors) the last Stop reported still running — Claude is still working
 *   even though the turn ended, whatever the alert said (keep-awake reads it).
 * @typedef {{kind: 'done'|'attention', message: string, durationMs?: number}} Alert
 * @typedef {{
 *   status?: 'idle'|'running'|'done'|'attention',
 *   alert?: Alert,
 *   hold?: Alert & {running: number},
 *   ack?: boolean,
 *   ended?: boolean,
 *   title?: string,
 * }} Effect
 *   alert: raise now. hold: a background-task turn ended — raise later unless Claude resumes.
 *   ack: the user (or Claude) moved on — clear this session's pending alert and any hold.
 *   ended: Claude exited in that terminal (SessionEnd): nothing runs the session any more.
 */

/**
 * Apply one hook event to a session's turn state.
 * @param {Turn} turn
 * @param {object} ev hook payload (`hook_event_name`, …)
 * @param {number} now
 * @returns {Effect}
 */
function reduce(turn, ev, now) {
  switch (ev?.hook_event_name) {
    case 'SessionStart':
      // Compaction (auto or /compact) restarts the context but not the work: keep the turn going.
      if (ev.source === 'compact') return { ack: true };
      turn.turnOpen = false;
      turn.bgRunning = turn.bgSince = undefined;
      turn.turnAuto = turn.turnHuman = false;
      return { status: 'idle', ack: true };

    case 'UserPromptSubmit': {
      const auto = isAutoPromptText(ev.prompt);
      if (!turn.turnOpen) { turn.turnOpen = true; turn.turnHuman = false; turn.turnAuto = false; }
      if (auto) turn.turnAuto = true;
      else { turn.turnHuman = true; turn.humanPromptAt = now; }
      turn.promptAt = now;
      turn.waiting = undefined;
      return { status: 'running', ack: true, title: !auto && ev.prompt ? summarize(ev.prompt, 70) : undefined };
    }

    case 'Stop': {
      if (ev.stop_hook_active) return {};
      // Only a turn we saw start entirely from task notifications counts as automatic; a window
      // that missed the start (e.g. opened mid-turn) treats it as a normal turn and alerts.
      const autoTurn = !!turn.turnAuto && !turn.turnHuman;
      // Close the turn completely: a next turn whose UserPromptSubmit we never saw must not inherit it.
      turn.turnOpen = false;
      turn.turnAuto = turn.turnHuman = false;
      turn.waiting = undefined;
      const message = summarize(ev.last_assistant_message || '');
      const running = runningBackgroundTasks(ev);
      if (!running) turn.humanPromptAt = undefined; // the work it started is over
      if (running) { turn.bgRunning = running; turn.bgSince = now; } else turn.bgRunning = turn.bgSince = undefined;
      // ack: whatever the turn was waiting on (a permission, a question) is over, even when the
      // finished alert itself ends up skipped (turned off, too short, user looking).
      if (autoTurn && running > 0) {
        const since = turn.humanPromptAt || turn.promptAt;
        return { status: 'running', ack: true, hold: { kind: 'done', message, running, durationMs: since ? now - since : undefined } };
      }
      return { status: 'done', ack: true, alert: { kind: 'done', message, durationMs: turn.promptAt ? now - turn.promptAt : undefined } };
    }

    case 'SessionEnd':
      // /clear ends one session and starts the next in the same terminal; anything else: Claude exited.
      turn.turnOpen = turn.turnAuto = turn.turnHuman = false;
      turn.waiting = undefined;
      turn.bgRunning = turn.bgSince = undefined;
      return { status: 'idle', ack: true, ended: ev.reason !== 'clear' };

    case 'Notification': {
      const type = ev.notification_type || '';
      // idle_prompt repeats "waiting for input" 60 s after every stop. A turn still open then was
      // interrupted (Esc sends no Stop): close it. auth_success is not a request.
      if (type === 'idle_prompt') {
        if (!turn.turnOpen || turn.waiting) return {}; // still on a question / permission dialog
        turn.turnOpen = turn.turnAuto = turn.turnHuman = false;
        return { status: 'idle' };
      }
      if (type === 'auth_success') return {};
      // The dialog of an AskUserQuestion / ExitPlanMode already alerted: one alert per wait.
      if (turn.waiting === 'ask') return { status: 'attention' };
      turn.waiting = 'permission';
      turn.waitingAt = now;
      return { status: 'attention', alert: { kind: 'attention', message: summarize(ev.message || l10n.t('Claude needs your attention')) } };
    }

    case 'PreToolUse':
      if (!ASK_TOOLS.includes(ev.tool_name)) return {};
      turn.waiting = 'ask';
      return { status: 'attention', alert: { kind: 'attention', message: askMessage(ev) } };

    case 'PostToolUse':
      if (!ASK_TOOLS.includes(ev.tool_name)) return {};
      turn.waiting = undefined;
      return { status: 'running', ack: true }; // the question was answered / the plan approved

    default:
      return {};
  }
}

module.exports = { ASK_TOOLS, ASK_MATCHER, isAutoPromptText, runningBackgroundTasks, reduce };
