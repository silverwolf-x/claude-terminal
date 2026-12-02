// Everything that makes noise or shows alert state: sounds, speech, desktop notifications, the
// status-bar bell and mute button, repeat reminders, phone push, background-turn holds, and the
// cross-window claim that lets exactly one VS Code window speak for an event.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const util = require('../util');
const l10n = require('../l10n');
const sound = require('../sound');
const desktopNotify = require('../core/desktopNotify');
const claims = require('../claims');

const MIN_SOUND_GAP_MS = 1500;
/** Windows that don't own the session's terminal let the owner claim the event first. */
const NON_OWNER_CLAIM_DELAY_MS = 700;
const DEFAULT_BACKGROUND_DELAY_S = 180;
/** Title of an alert's notification, bell tooltip and popup. */
function alertTitle(kind, project, duration) {
  if (kind !== 'done') return project ? l10n.t('Claude needs your input · {0}', project) : l10n.t('Claude needs your input');
  if (project && duration) return l10n.t('Claude finished · {0} ({1})', project, duration);
  if (project) return l10n.t('Claude finished · {0}', project);
  if (duration) return l10n.t('Claude finished ({0})', duration);
  return l10n.t('Claude finished');
}

/** Message of an alert that carries none of its own (or whose details are hidden). */
function defaultMessage(kind) {
  return kind === 'done' ? l10n.t('Task complete') : l10n.t('Waiting for you');
}

/** Always English: see speak(). */
function spokenPhrase(kind, project) {
  return `${kind === 'done' ? 'Claude finished' : 'Claude needs your input'}${project ? ' in ' + project : ''}`;
}

class Alerts {
  /**
   * @param {{
   *   ctx: vscode.ExtensionContext, cfg: (k: string) => any, log: vscode.LogOutputChannel,
   *   sessions: import('./sessions').SessionStore, terminals: import('./terminals').Terminals,
   *   push: import('../ui/pushService').PushService, claimsDir: string,
   *   run: (cmd: string, label: string) => void, openSession: (sid: string) => any, onChange: () => void,
   *   helper?: import('./winHelper').WinHelper | null, ps?: 'powershell'|'pwsh',
   * }} deps
   *   helper: Windows only, the long-lived alert helper; ps: the PowerShell for a one-off sound
   */
  constructor(deps) {
    Object.assign(this, deps);
    /** @type {Map<string, {kind: 'done'|'attention', message: string, at: number, project: string}>} */
    this.pending = new Map();
    this.claimTimers = new Map();
    this.holdTimers = new Map();
    this.delays = new Set();
    this.lastSound = { at: 0, kind: '' };
    this.repeatTimer = null;
    this.hookState = 'none';
    /** Sessions with a Windows toast still in Action Center (withdrawn once the alert is handled). */
    this.toasts = new Set();

    this.bell = vscode.window.createStatusBarItem('claudeTerminal.bell', vscode.StatusBarAlignment.Right, 1000);
    this.bell.name = l10n.t('Claude Alerts');
    this.bell.command = 'claude-terminal.focusClaude';
    this.mute = vscode.window.createStatusBarItem('claudeTerminal.dnd', vscode.StatusBarAlignment.Right, 999);
    this.mute.name = l10n.t('Claude Do Not Disturb');
    this.treeView = null;
  }

  /**
   * Desktop notification, one per session (a newer one replaces it). On Windows it is sent as VS Code
   * itself and a click focuses this very window and opens the session (see core/desktopNotify).
   * @param {string|undefined} sid undefined: a test alert, a click just brings the window forward
   * @param {boolean} silent the extension already played its own sound for this alert
   */
  notifyDesktop(sid, title, body, silent) {
    const launchUri = desktopNotify.openUri({
      scheme: vscode.env.uriScheme, extensionId: this.ctx.extension.id, sessionId: sid,
      windowId: desktopNotify.windowIdFromLogPath(this.ctx.logUri?.fsPath),
    });
    const n = { title, body, launchUri, tag: sid || 'test', aumid: this.appUserModelId(), silent: !!silent };
    this.dispatch('Desktop notification', () => desktopNotify.toastRequest(n), () => desktopNotify.notifyCommand(process.platform, n));
    if (sid && process.platform === 'win32') this.toasts.add(sid);
  }

  /** The alert was handled: take its toast out of Action Center, so a late click can't act on it. */
  withdrawDesktop(sid) {
    if (!this.toasts.delete(sid)) return;
    const n = { tag: sid, aumid: this.appUserModelId() };
    this.dispatch('Withdraw notification', () => desktopNotify.removeRequest(n), () => desktopNotify.removeCommand(process.platform, n));
  }

  /**
   * Through the Windows alert helper when there is one (milliseconds), else a one-off process.
   * @param {() => object} request helper request  @param {() => string} command one-off shell command
   */
  dispatch(label, request, command) {
    const oneOff = () => this.run(command(), label);
    if (this.helper?.usable) this.helper.request(request(), label, oneOff);
    else oneOff();
  }

  /**
   * Speech always runs in Windows PowerShell: System.Speech hangs in pwsh 7. The phrase stays English
   * whatever the display language: a translated one is garbled or silent without a matching voice.
   */
  speak(text) {
    this.dispatch('Speech', () => ({ op: 'speak', text }), () => sound.buildSpeakCommand(process.platform, text));
  }

  /** VS Code's Windows identity (product.json `win32AppUserModelId`), so the toast shows as VS Code. */
  appUserModelId() {
    if (this.aumid === undefined) {
      try {
        this.aumid = JSON.parse(fs.readFileSync(path.join(vscode.env.appRoot, 'product.json'), 'utf-8')).win32AppUserModelId || null;
      } catch { this.aumid = null; }
    }
    return this.aumid || undefined;
  }

  isDnd() { return this.ctx.globalState.get('dnd', false); }
  isQuiet() { return this.isDnd() || util.inQuietHours(this.cfg('notification.quietHours')); }
  pushMuted() { return this.isDnd() || (this.cfg('push.respectQuietHours') && util.inQuietHours(this.cfg('notification.quietHours'))); }

  /** @returns {boolean} a sound is playing (false: muted by volume 0 or within the gap of the last one) */
  playSound(kind, force = false) {
    const now = Date.now();
    // Within the gap only an 'attention' sound may interrupt a 'done' sound, never the other way round.
    if (!force && now - this.lastSound.at < MIN_SOUND_GAP_MS && !(kind === 'attention' && this.lastSound.kind !== 'attention')) return false;
    this.lastSound = { at: now, kind };
    const volume = Math.max(0, Math.min(100, Number(this.cfg('sound.volume')) || 0)) / 100;
    if (volume === 0) return false;
    const custom = this.cfg(`sound.${kind}.customFile`);
    const file = custom && fs.existsSync(custom) ? custom : undefined;
    if (custom && !file) this.log.warn(`Custom ${kind} sound not found; using default`);
    this.dispatch('Sound', () => ({ op: 'play', file: sound.winSoundFile(kind, file), volume }),
      () => sound.buildPlayCommand({ platform: process.platform, kind, file, name: this.cfg(`sound.${kind}.name`), volume, ps: this.ps }));
    return true;
  }

  enabled(kind) { return !!this.cfg(kind === 'done' ? 'notification.onDone' : 'notification.onAttention'); }

  /**
   * @param {'done'|'attention'} kind
   * @param {string} sid
   * @param {{message?: string, durationMs?: number, project?: string, dedupKey?: string, foreign?: boolean, claimed?: 'won'|'lost'}} info
   *   dedupKey: identical in every window for the same event — one window makes noise.
   *   foreign: the event came from another window's terminal — that window makes the noise.
   */
  raise(kind, sid, info = {}) {
    const s = this.sessions.get(sid);
    const now = Date.now();
    if (s) {
      s.status = kind;
      if (info.message) s.message = info.message;
      s.updatedAt = now;
    }
    this.onChange();
    if (!this.enabled(kind)) return;
    const minSecs = Number(this.cfg('notification.minDurationSeconds')) || 0;
    if (kind === 'done' && minSecs > 0 && info.durationMs !== undefined && info.durationMs < minSecs * 1000) {
      this.log.info(`Skip done alert: task took ${util.formatDuration(info.durationMs)} (< ${minSecs}s)`);
      return;
    }
    // Claim first (even when we end up suppressing), so no other window makes noise for an alert the
    // user is already looking at.
    const key = info.dedupKey || `${sid}:${kind}:${now}`;
    if (!info.claimed && !info.foreign && !this.terminals.forSession(sid)) {
      clearTimeout(this.claimTimers.get(sid));
      this.claimTimers.set(sid, setTimeout(() => {
        this.claimTimers.delete(sid);
        if ((this.sessions.get(sid)?.turn.promptAt || 0) > now) return; // the user responded meanwhile
        this.raise(kind, sid, { ...info, claimed: claims.claim(this.claimsDir, key) ? 'won' : 'lost' });
      }, NON_OWNER_CLAIM_DELAY_MS));
      return;
    }
    const owner = !info.foreign && (info.claimed ? info.claimed === 'won' : claims.claim(this.claimsDir, key));
    if (this.cfg('notification.suppressWhenFocused') && this.terminals.isLookingAt(sid)) {
      this.log.info(`Suppressed ${kind} alert: user is looking at the session`);
      return;
    }

    const project = info.project || (s?.cwd ? path.basename(s.cwd) : '');
    const duration = info.durationMs !== undefined ? util.formatDuration(info.durationMs) : '';
    const title = alertTitle(kind, project, duration);
    const message = info.message || defaultMessage(kind);
    this.log.info(`Alert: ${kind}${project ? ` · ${project}` : ''}${owner ? '' : ' (handled by another window)'}`);
    // Only the window that speaks for the alert keeps it: a bell here for a session another window
    // runs would lead nowhere (no terminal to show, and resuming would run the session twice).
    if (!owner) return;
    this.pending.set(sid, { kind, message, at: now, project });
    this.updateBell();

    if (!this.isQuiet()) {
      const played = !!this.cfg('sound.enabled') && this.playSound(kind);
      if (this.cfg('sound.speak')) {
        this.later(() => this.speak(spokenPhrase(kind, project)), 600);
      }
      if (this.cfg('notification.systemNotification') && !vscode.window.state.focused) {
        const body = this.cfg('notification.showDetails') ? message : defaultMessage(kind);
        this.notifyDesktop(sid, title, body, played);
      }
      if (this.cfg('notification.showMessage')) {
        const show = kind === 'attention' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
        Promise.resolve(show(l10n.t('{0}: {1}', title, message), l10n.t('Go to Claude')))
          .then((a) => { if (a) return this.openSession(sid); })
          .catch((e) => this.log.error(String(e)));
      }
    }
    this.push.schedule(sid, kind, { project, message }, () => {
      const p = this.pending.get(sid);
      return !!p && p.at === now && p.kind === kind;
    });
    this.scheduleRepeat();
  }

  /**
   * A turn that only answered background task events while tasks still run: usually progress, not a
   * finish. Raise the "finished" alert only if nothing new happens for `backgroundTurnDelaySeconds`
   * (any new prompt or event acknowledges the session, which cancels the hold).
   */
  hold(sid, info) {
    if (this.cfg('notification.alertOnBackgroundTurns')) { this.raise('done', sid, info); return; }
    this.cancelHold(sid);
    const raw = Number(this.cfg('notification.backgroundTurnDelaySeconds') ?? DEFAULT_BACKGROUND_DELAY_S);
    const delay = Number.isFinite(raw) ? Math.max(0, raw) : DEFAULT_BACKGROUND_DELAY_S;
    this.log.info(`Hold done alert: background task event, ${info.running} task(s) still running${delay ? `; alerting in ${delay}s unless Claude resumes` : ''}`);
    if (delay > 0) {
      this.holdTimers.set(sid, setTimeout(() => {
        this.holdTimers.delete(sid);
        this.log.info(`Background task quiet for ${delay}s: treating the last turn as finished`);
        this.raise('done', sid, info);
      }, delay * 1000));
    } else {
      const s = this.sessions.get(sid);
      if (s) s.status = 'done';
    }
  }

  cancelHold(sid) {
    clearTimeout(this.holdTimers.get(sid));
    this.holdTimers.delete(sid);
  }

  acknowledge(sid) {
    this.cancelHold(sid);
    clearTimeout(this.claimTimers.get(sid));
    this.claimTimers.delete(sid);
    if (this.pending.delete(sid)) {
      this.push.cancel(sid);
      this.updateBell();
    }
    this.withdrawDesktop(sid);
    this.onChange();
    if (![...this.pending.values()].some((p) => p.kind === 'attention')) clearTimeout(this.repeatTimer);
  }

  /** Forget a session entirely (it left this window's scope). */
  forget(sid) {
    this.acknowledge(sid);
  }

  acknowledgeTerminal(t) {
    const sid = this.terminals.infoOf(t)?.sessionId;
    if (sid && this.terminals.forSession(sid) === t) this.acknowledge(sid);
  }

  /** "Clear Alerts": pending alerts, and held background-turn alerts that would fire later. */
  clear() {
    for (const sid of new Set([...this.holdTimers.keys(), ...this.pending.keys()])) this.acknowledge(sid);
  }

  /** Settings changed: drop alerts of a kind that was just turned off (bell, push, repeat, holds). */
  applySettings() {
    for (const [sid, p] of [...this.pending]) if (!this.enabled(p.kind)) this.acknowledge(sid);
    if (!this.enabled('done')) for (const sid of [...this.holdTimers.keys()]) this.cancelHold(sid);
    if (!(Number(this.cfg('sound.repeatAttentionSeconds')) > 0)) clearTimeout(this.repeatTimer);
    this.updateBell();
    this.onChange();
  }

  /** Alerts are shown (bell, badge, ● in the list) — `notification.showBell`. */
  showsPending(sid) { return !!this.cfg('notification.showBell') && this.pending.has(sid); }

  /** Pending alerts, most urgent first. */
  queue() {
    return [...this.pending.entries()].sort((a, b) =>
      (a[1].kind === b[1].kind ? 0 : a[1].kind === 'attention' ? -1 : 1) || b[1].at - a[1].at);
  }

  scheduleRepeat() {
    clearTimeout(this.repeatTimer);
    const secs = Number(this.cfg('sound.repeatAttentionSeconds')) || 0;
    if (secs <= 0) return;
    this.repeatTimer = setTimeout(() => {
      const waiting = [...this.pending.entries()].filter(([sid, p]) => p.kind === 'attention' && !this.terminals.isLookingAt(sid));
      if (waiting.length && !this.isQuiet() && this.cfg('sound.enabled')) this.playSound('attention', true);
      if (waiting.length) this.scheduleRepeat();
    }, secs * 1000);
  }

  updateBell() {
    const items = [...this.pending.values()];
    const attention = items.filter((p) => p.kind === 'attention').length;
    const show = !!this.cfg('notification.showBell');
    if (!items.length || !show) {
      this.bell.hide();
    } else {
      const n = items.length;
      this.bell.text = attention
        ? (n > 1 ? l10n.t('$(bell-dot) Claude needs input ({0})', n) : l10n.t('$(bell-dot) Claude needs input'))
        : (n > 1 ? l10n.t('$(check-all) Claude finished ({0})', n) : l10n.t('$(check-all) Claude finished'));
      this.bell.backgroundColor = new vscode.ThemeColor(attention ? 'statusBarItem.errorBackground' : 'statusBarItem.warningBackground');
      const md = new vscode.MarkdownString();
      for (const p of items) {
        md.appendMarkdown(`${p.kind === 'attention' ? '⚠️' : '✅'} **`);
        md.appendText(p.project || 'Claude');
        md.appendMarkdown('** — ');
        md.appendText(p.message);
        md.appendMarkdown('\n\n');
      }
      md.appendMarkdown(`_${l10n.t('Click to jump there')}_`);
      this.bell.tooltip = md;
      this.bell.show();
    }
    if (this.treeView) {
      this.treeView.badge = items.length && show ? { value: items.length, tooltip: attention ? l10n.t('{0} waiting for input', attention) : l10n.t('{0} finished', items.length) } : undefined;
    }
  }

  /** Mute button; doubles as the "alerts are off — install hooks" warning. */
  updateMute() {
    if (this.hookState === 'none') {
      this.mute.text = l10n.t('$(warning) Claude alerts off');
      this.mute.tooltip = l10n.t('Claude Code hooks are not installed, so Claude Terminal cannot tell when Claude finishes or needs you. Click to install them.');
      this.mute.command = 'claude-terminal.installHooks';
      this.mute.show();
      return;
    }
    const dnd = this.isDnd();
    const quietNow = util.inQuietHours(this.cfg('notification.quietHours'));
    this.mute.text = dnd ? '$(bell-slash)' : quietNow ? '$(bell-slash-dot)' : '$(bell)';
    this.mute.tooltip = dnd ? l10n.t('Claude alerts muted — click to unmute') : quietNow ? l10n.t('Quiet hours — sounds muted') : l10n.t('Claude alerts on — click to mute');
    this.mute.command = 'claude-terminal.toggleDnd';
    if (this.cfg('notification.showDndToggle')) this.mute.show(); else this.mute.hide();
  }

  async toggleDnd() {
    const next = !this.isDnd();
    await this.ctx.globalState.update('dnd', next);
    if (next) { this.push.cancelAll(); clearTimeout(this.repeatTimer); }
    this.updateMute();
    vscode.window.setStatusBarMessage(next ? l10n.t('$(bell-slash) Claude alerts muted') : l10n.t('$(bell) Claude alerts on'), 2500);
  }

  async test(kind) {
    this.playSound(kind, true);
    const title = kind === 'done' ? l10n.t('Claude finished (test)') : l10n.t('Claude needs your input (test)');
    if (this.cfg('sound.speak')) this.later(() => this.speak(`${spokenPhrase(kind)} (test)`), 600);
    if (this.cfg('notification.systemNotification')) this.notifyDesktop(undefined, title, l10n.t('This is a test alert'));
    await this.push.sendTest(kind, title);
  }

  /** Cancel every pending timer (held background alerts, claim delays, repeat reminders). */
  /** A short delay (speech after the sound) that stopTimers() cancels. */
  later(fn, ms) {
    const t = setTimeout(() => { this.delays.delete(t); fn(); }, ms);
    this.delays.add(t);
  }

  stopTimers() {
    for (const m of [this.claimTimers, this.holdTimers]) { for (const t of m.values()) clearTimeout(t); m.clear(); }
    for (const t of this.delays) clearTimeout(t);
    this.delays.clear();
    clearTimeout(this.repeatTimer);
  }

  dispose() {
    this.stopTimers();
    this.bell.dispose();
    this.mute.dispose();
  }
}

module.exports = { Alerts };
