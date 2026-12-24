// Claude Terminal — wiring only. Alerts come exclusively from Claude Code hooks:
//   hook command → ~/.claude/claude-terminal-events/*.json → EventsWatcher → core/hookEvents.reduce
//   → Alerts (sound / notification / bell / push). Transcripts are only read at their head, for the
// session list. See .agents/notes/implemented/architecture/ for the design.
const vscode = require('vscode');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const util = require('./util');
const l10n = require('./l10n');
const hooks = require('./hooks');
const jsonFile = require('./jsonFile');
const claims = require('./claims');
const limitsTap = require('./limitsTap');
const hookEvents = require('./core/hookEvents');
const desktopNotify = require('./core/desktopNotify');
const head = require('./core/transcriptHead');
const { SessionStore } = require('./host/sessions');
const { Terminals } = require('./host/terminals');
const { Alerts } = require('./host/alerts');
const { EventsWatcher } = require('./host/eventsWatcher');
const { KeepAwake } = require('./host/keepAwake');
const { WinHelper } = require('./host/winHelper');
const keepAwakePolicy = require('./core/keepAwake');
const { UsageStatus } = require('./ui/usageStatus');
const { SessionsProvider } = require('./ui/sessionsView');
const { PushService } = require('./ui/pushService');
const soundPicker = require('./ui/soundPicker');
const { PROVIDERS } = require('./push');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const SETTINGS_FILE = path.join(CLAUDE_DIR, 'settings.json');
const EVENTS_DIR = path.join(CLAUDE_DIR, hooks.HOOK_MARKER);
const STATE_DIR = path.join(CLAUDE_DIR, 'claude-terminal-state');
const CLAIMS_DIR = path.join(STATE_DIR, 'claims');
const FOCUS_FILE = path.join(STATE_DIR, 'focus');
const PRICES_FILE = path.join(STATE_DIR, 'prices.json');
const TICK_MS = 30 * 1000;
const SLOW_TICKS = 10; // every 5 minutes: prune, claim GC, usage refresh even without hook activity
const FOCUS_STAMP_MS = 10 * 1000;
const CHILD_TTL_MS = 3600 * 1000;
/** A session last seen running outside this window counts as possibly still running there this long. */
const ELSEWHERE_TTL_MS = 6 * 3600 * 1000;
/** No hook reports an approved permission; the transcript growing after the prompt does. */
const PERMISSION_POLL_MS = 2000;
const PERMISSION_GRACE_MS = 1500;

/** @type {vscode.ExtensionContext} */ let ctx;
/** @type {vscode.LogOutputChannel} */ let out;
/** @type {SessionStore} */ let sessions;
/** @type {Terminals} */ let terminals;
/** @type {Alerts} */ let alerts;
/** @type {EventsWatcher} */ let events;
/** @type {UsageStatus} */ let usage;
/** @type {PushService} */ let pushService;
/** @type {SessionsProvider} */ let tree;
/** @type {KeepAwake} */ let keepAwake;
/** @type {WinHelper | null} Windows: one long-lived process for sounds, toasts, speech and keep-awake */ let winHelper = null;
let hookState = 'none';
let settingsWatcher = null;
/** The readings of the plan limits that Claude Code passes on (null: not enabled). @type {{dispose: () => void} | null} */
let liveLimits = null;
let onboardTimer = null;
const intervals = [];
/** Sessions launched *inside* another Claude session (e.g. `claude -p` run by a tool): id -> first seen. */
const childSessions = new Map();

function cfg(key) {
  return vscode.workspace.getConfiguration('claudeTerminal').get(key);
}

function run(cmd, label) {
  exec(cmd, { windowsHide: true, timeout: 30000 }, (err) => { if (err) out.warn(`${label} failed: ${err.message}`); });
}

function refreshTree() {
  tree?.refresh();
  updateKeepAwake();
}

/**
 * Last write to a transcript or to its background subagents' transcripts (`<session>/subagents/*.jsonl`,
 * where a background agent writes while the main transcript is quiet). Only asked about sessions
 * that are working, so the few stat calls stay rare.
 */
function lastWrite(file) {
  let last = 0;
  try { last = fs.statSync(file).mtimeMs; } catch {}
  const dir = path.join(file.replace(/\.jsonl$/, ''), 'subagents');
  try {
    for (const n of fs.readdirSync(dir)) {
      if (n.endsWith('.jsonl')) try { last = Math.max(last, fs.statSync(path.join(dir, n)).mtimeMs); } catch {}
    }
  } catch {}
  return last;
}

/** Hold off idle sleep while any session in this window is working (setting `power.keepAwake`). */
function updateKeepAwake() {
  if (!keepAwake || !sessions) return;
  if (!winHelper && !cfg('power.keepAwake')) { keepAwake.stop('turned off'); return; }
  const working = keepAwakePolicy.workingSessions(sessions.values(), {
    now: Date.now(),
    terminalAlive: (tid) => terminals.has(tid),
    mtimeOf: lastWrite,
  });
  // A turn in one of our terminals will end with an alert from this window: have the helper ready.
  if (winHelper && working.some((id) => terminals.forSession(id))) winHelper.warm();
  if (!cfg('power.keepAwake')) { keepAwake.stop('turned off'); return; }
  keepAwake.set(working.length > 0, working.length);
}

function recentSince() {
  return Date.now() - (Number(cfg('sessions.recentHours')) || 168) * 3600 * 1000;
}

/**
 * Is a session relevant to this window?
 * - Sessions running in one of this window's terminals always are.
 * - A window without folders only tracks sessions started in its own terminals.
 */
function isInScope(cwd, tid) {
  if (tid && terminals.has(tid)) return true;
  if (cfg('notification.scope') === 'all') return true;
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    if (!cwd) return false;
    const c = util.normalizePath(cwd);
    return terminals.cwds().some((d) => util.normalizePath(d) === c);
  }
  return !!cwd && folders.some((f) => util.isPathInside(cwd, f.uri.fsPath));
}

// ── Hook events ──────────────────────────────────────────────────────────────

/**
 * Another session id reported on a terminal that is bound to a different session:
 *  'switch' – /clear, /resume, or an interactive Claude restarted in the same terminal → re-bind
 *  'nested' – the transcript says `claude -p` / SDK (a tool ran Claude) → ignore its events
 *  'unknown' – no transcript yet → don't re-bind, but still alert normally (never silence)
 */
function classifyOtherSession(tid, s, ev) {
  const t = terminals.get(tid);
  const boundId = t && terminals.infoOf(t)?.sessionId;
  const bound = boundId && sessions.get(boundId);
  if (!boundId || boundId === s.id || !bound?.file) return 'switch';
  if (ev.hook_event_name === 'SessionStart' && ['clear', 'resume', 'compact'].includes(ev.source)) return 'switch';
  const ep = head.describe(head.readHeadSync(ev.transcript_path || s.file)).entrypoint;
  if (!ep) return 'unknown';
  return /^sdk/i.test(ep) ? 'nested' : 'switch';
}

/** @param {string} key the event file name — identical in every window, used for cross-window de-dup */
function onHookEvent(tid, ev, key) {
  if (!ev || typeof ev !== 'object' || !ev.session_id) return;
  if (childSessions.has(ev.session_id) || !isInScope(ev.cwd, tid)) return;
  usage.markDirty();
  // A revived terminal we lost track of: only when the session is inside one of this window's folders.
  if (tid && !terminals.has(tid) && ev.cwd && vscode.workspace.workspaceFolders?.some((f) => util.isPathInside(ev.cwd, f.uri.fsPath))
    && terminals.adoptOrphan(tid, ev.cwd)) out.info('Recognised a reopened Claude terminal from its hook events');
  const s = sessions.ensure(ev.session_id, { cwd: ev.cwd, file: ev.transcript_path });
  const ours = !!tid && terminals.has(tid);
  // An unknown terminal id while Claude terminals here are still unidentified (several revived at
  // once) may well be one of ours: neither hand it to another window nor stay silent.
  const maybeOurs = !!tid && !ours && terminals.orphans().length > 0
    && !!vscode.workspace.workspaceFolders?.some((f) => util.isPathInside(ev.cwd || '', f.uri.fsPath));
  if (ours) s.elsewhereAt = s.elsewhere = undefined;
  else { s.elsewhereAt = Date.now(); s.elsewhere = maybeOurs ? 'unknown' : tid ? 'window' : 'outside'; }
  if (ours && s.terminalId !== tid) {
    const verdict = classifyOtherSession(tid, s, ev);
    if (verdict === 'nested') {
      childSessions.set(s.id, Date.now());
      forgetSession(s.id); // also drops anything it raised while still classified 'unknown'
      out.debug('Ignoring hook event from a nested claude -p run');
      return;
    }
    if (verdict === 'switch') terminals.bind(s.id, tid);
  }
  const project = ev.cwd ? path.basename(ev.cwd) : '';
  out.info(`Hook ${ev.hook_event_name}${ev.notification_type ? '/' + ev.notification_type : ''}${ev.tool_name ? '/' + ev.tool_name : ''}${project ? ` · ${project}` : ''}`);

  const now = Date.now();
  const fx = hookEvents.reduce(s.turn, ev, now);
  if (fx.title && !s.title) s.title = fx.title;
  if (fx.ack) alerts.acknowledge(s.id);
  if (fx.status) { s.status = fx.status; s.updatedAt = now; }
  if (fx.ended) { // Claude exited: nothing runs the session now, so resuming it is safe anywhere
    s.elsewhereAt = s.elsewhere = undefined;
    if (ours) terminals.unbind(s.id);
  }
  // Started in a Claude terminal of another VS Code window: that window makes the noise.
  const route = { project, dedupKey: `hook:${key}`, foreign: !!tid && !ours && !maybeOurs };
  if (fx.alert) alerts.raise(fx.alert.kind, s.id, { ...fx.alert, ...route });
  if (fx.hold) alerts.hold(s.id, { ...fx.hold, ...route });
  refreshTree();
}

// ── Hooks setup ──────────────────────────────────────────────────────────────

function readClaudeSettings() {
  try { return { ok: true, data: jsonFile.readJson(SETTINGS_FILE) }; } catch (e) { return { ok: false, data: {}, error: e }; }
}

/** Which hook form this machine runs: on Windows, the fast shell one when Claude Code has Git Bash. */
function hookOptions(settings) {
  if (process.platform !== 'win32') return {};
  return { gitBash: !!hooks.findGitBash({ settingsEnv: settings?.env, exists: (p) => fs.existsSync(p) }) };
}

function refreshHookState() {
  const prev = hookState;
  const cur = readClaudeSettings();
  if (!cur.ok) return; // keep the last known state while the file is mid-edit / invalid
  hookState = hooks.hooksStatus(cur.data, process.platform, hookOptions(cur.data));
  if (prev !== hookState) out.info(`Hooks: ${hookState}`);
  if (hookState !== 'none') events.start(); else events.stop();
  alerts.hookState = hookState;
  alerts.updateMute();
  vscode.commands.executeCommand('setContext', 'claudeTerminal.hooks', hookState);
}

async function installHooks(silent = false) {
  const cur = readClaudeSettings();
  if (!cur.ok) { vscode.window.showErrorMessage(cur.error.message); return; }
  refreshHookState();
  if (hookState === 'current') {
    if (!silent) vscode.window.showInformationMessage(l10n.t('Claude Terminal alerts are already enabled.'));
    return;
  }
  if (!silent) {
    const enable = l10n.t('Enable');
    const ok = await vscode.window.showInformationMessage(
      l10n.t('Enable Claude Terminal alerts?'),
      { modal: true, detail: l10n.t('Adds {0} hooks to {1}. A backup is saved next to it and your other settings and hooks are kept.', [...new Set(hooks.HOOK_EVENTS)].join(', '), SETTINGS_FILE) },
      enable);
    if (ok !== enable) return;
  }
  try {
    // Re-reads the file and re-applies the change, so edits made while the dialog was open are kept.
    const { backup } = jsonFile.updateJsonFileAtomic(SETTINGS_FILE, (data) => hooks.addHooks(data, process.platform, hookOptions(data)));
    out.info(`Hooks installed${backup ? `; backup: ${backup}` : ''}`);
  } catch (e) {
    vscode.window.showErrorMessage(l10n.t('Could not update {0}: {1}', SETTINGS_FILE, e.message));
    return;
  }
  refreshHookState();
  vscode.window.showInformationMessage(l10n.t('Claude Terminal alerts enabled. Claude sessions that are already running pick them up after a restart.'));
}

async function uninstallHooks() {
  const cur = readClaudeSettings();
  if (!cur.ok) { vscode.window.showErrorMessage(cur.error.message); return; }
  if (hooks.hooksStatus(cur.data, process.platform) === 'none') {
    vscode.window.showInformationMessage(l10n.t('Claude Terminal hooks are not installed.'));
    return;
  }
  try {
    jsonFile.updateJsonFileAtomic(SETTINGS_FILE, (data) => hooks.removeHooks(data));
  } catch (e) {
    vscode.window.showErrorMessage(l10n.t('Could not update {0}: {1}', SETTINGS_FILE, e.message));
    return;
  }
  refreshHookState();
  vscode.window.showInformationMessage(l10n.t('Claude Terminal hooks removed. Alerts are off until you enable them again.'));
}

async function maybeOnboard() {
  refreshHookState();
  if (hookState === 'outdated') {
    const update = l10n.t('Update');
    const remove = l10n.t('Remove');
    const a = await vscode.window.showInformationMessage(l10n.t('Claude Terminal: your alert hooks are from an older version.'), update, remove);
    if (a === update) await installHooks(true);
    else if (a === remove) await uninstallHooks();
    return;
  }
  if (hookState !== 'none' || ctx.globalState.get('hooksPromptDeclined')) return;
  const enable = l10n.t('Enable');
  const never = l10n.t("Don't ask again");
  const a = await vscode.window.showInformationMessage(
    l10n.t('Claude Terminal needs Claude Code hooks to tell when Claude finishes or needs your input (adds hooks to ~/.claude/settings.json).'),
    enable, l10n.t('Not now'), never);
  if (a === enable) await installHooks(true);
  else if (a === never) await ctx.globalState.update('hooksPromptDeclined', true);
}

// ── Live plan limits (a mod for Claude Code, see limitsTap.js) ───────────────

const limitsMod = () => path.join(ctx.extensionPath, 'mod');

/** Follow the readings if the user has enabled them; a mod from another version of the extension is replaced. */
function followLimits() {
  const state = limitsTap.status(limitsMod(), CLAUDE_DIR);
  if (state === 'none') return;
  if (state === 'outdated') { limitsTap.install(limitsMod(), CLAUDE_DIR); out.info('Live limits: mod for Claude Code updated'); }
  liveLimits ??= limitsTap.watch(CLAUDE_DIR, (reading) => usage.onReading(reading), (m) => out.warn(m));
}

function enableLiveLimits() {
  try {
    limitsTap.install(limitsMod(), CLAUDE_DIR);
    followLimits();
  } catch (e) {
    vscode.window.showErrorMessage(l10n.t('Live plan limits could not be enabled: {0}', e.message));
    return;
  }
  vscode.window.showInformationMessage(l10n.t('Live plan limits enabled. Claude sessions that are already open pick them up after /reload-plugins or a restart.'));
}

function disableLiveLimits() {
  liveLimits?.dispose();
  liveLimits = null;
  try {
    limitsTap.remove(CLAUDE_DIR);
  } catch (e) {
    vscode.window.showErrorMessage(l10n.t('Live plan limits could not be removed: {0}', e.message));
    return;
  }
  vscode.window.showInformationMessage(l10n.t('Live plan limits removed. The limits are checked by request again.'));
}

/** Asked once: the mod runs inside every Claude Code session. */
async function offerLiveLimits() {
  if (!cfg('usage.showInStatusBar') || !cfg('usage.showLimits') || ctx.globalState.get('liveLimitsDeclined')) return;
  if (limitsTap.status(limitsMod(), CLAUDE_DIR) !== 'none' || !(await usage.readTokens()).tokens.length) return;
  const enable = l10n.t('Enable');
  const never = l10n.t("Don't ask again");
  const a = await vscode.window.showInformationMessage(
    l10n.t('Show plan limits in real time? This adds a small mod to {0}. It runs in every Claude Code session and saves the limits that come with each answer, and the account id, to a local file. It reads no token and sends nothing.', '~/.claude/skills/terminal-limits-tap'),
    enable, l10n.t('Not now'), never);
  if (a === enable) enableLiveLimits();
  else if (a === never) await ctx.globalState.update('liveLimitsDeclined', true);
}

/** Push providers removed in 3.0 (Bark, Telegram): tell the user once instead of failing silently. */
async function checkPushProvider() {
  const p = cfg('push.provider');
  if (!p || p === 'none' || PROVIDERS.includes(p)) return;
  out.warn(`Push provider "${p}" is no longer supported`);
  const a = await vscode.window.showWarningMessage(
    l10n.t('Claude Terminal: the "{0}" phone push was removed. Use ntfy, or a webhook (Bark and Telegram both accept one).', p), l10n.t('Set Up Phone Notifications…'));
  if (a) await pushService.setup();
}

// ── Sessions & terminals ─────────────────────────────────────────────────────

async function loadRecentSessions() {
  const scopeAll = cfg('notification.scope') === 'all';
  const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath);
  await sessions.loadRecent({
    projectsDir: PROJECTS_DIR,
    since: recentSince(),
    folders: scopeAll || !folders?.length ? null : folders,
    inScope: (cwd) => isInScope(cwd),
  });
  terminals.restoreBindings();
  refreshTree();
}

function forgetSession(sid) {
  alerts.acknowledge(sid);
  sessions.delete(sid);
}

function pruneOutOfScope() {
  for (const s of [...sessions.values()]) if (!isInScope(s.cwd, s.terminalId)) forgetSession(s.id);
}

/**
 * Claude Code has no hook for an answered permission prompt, so its alert would stay up for the
 * whole turn. Claude writes the tool's result (or the refusal) to the transcript once the user
 * answers: a transcript that grew after the prompt means the user responded.
 */
function checkPermissionsAnswered() {
  for (const s of sessions.values()) {
    if (s.turn.waiting !== 'permission' || !s.file) continue;
    let mtime;
    try { mtime = fs.statSync(s.file).mtimeMs; } catch { continue; }
    if (mtime <= (s.turn.waitingAt || 0) + PERMISSION_GRACE_MS) continue;
    out.info('Permission answered: the transcript moved on');
    s.turn.waiting = undefined;
    if (s.status === 'attention') { s.status = 'running'; s.updatedAt = Date.now(); }
    alerts.acknowledge(s.id);
  }
}

function prune() {
  const keep = (sid) => alerts.pending.has(sid) || alerts.holdTimers.has(sid) || !!terminals.forSession(sid);
  sessions.prune(recentSince(), keep);
  claims.gc(CLAIMS_DIR);
  for (const [id, at] of childSessions) if (Date.now() - at > CHILD_TTL_MS) childSessions.delete(id);
  refreshTree();
}

async function openOrFocus() {
  const t = cfg('terminal.reuseExisting') ? terminals.preferred() : undefined;
  if (t) { terminals.show(t); alerts.acknowledgeTerminal(t); return; }
  terminals.create();
}

/** Why resuming a session here might run it twice, or '' when it is safe. */
function runningElsewhere(s) {
  if (!s) return '';
  if (s.elsewhereAt && Date.now() - s.elsewhereAt < ELSEWHERE_TTL_MS) {
    return s.elsewhere === 'window' ? l10n.t('This session is open in a Claude terminal of another VS Code window.')
      : s.elsewhere === 'outside' ? l10n.t('This session was last running in a terminal Claude Terminal did not start (another app, or a plain VS Code terminal).')
        : l10n.t('This session may still be running in a Claude terminal this window has not recognised yet.');
  }
  if (Date.now() - s.updatedAt < 2 * 60 * 1000 && (s.status === 'running' || s.status === 'attention')) return l10n.t('This session was working moments ago.');
  return '';
}

/** Focus the session's terminal, or resume it in a new one. The alert is only cleared once the user gets there. */
async function openSession(sid) {
  if (!sid) return;
  const t = terminals.forSession(sid);
  if (t) { terminals.show(t); alerts.acknowledge(sid); return; }
  const s = sessions.get(sid);
  const why = runningElsewhere(s);
  if (why) {
    const anyway = l10n.t('Resume Here Anyway');
    const pick = await vscode.window.showWarningMessage(why,
      { modal: true, detail: l10n.t('Resuming it here as well would run the same session twice. Go back to where it runs, or resume here only if that one is closed.') },
      anyway);
    // Seen either way: a cancelled dialog must not leave the alert behind to open it again.
    if (pick !== anyway) { alerts.acknowledge(sid); return; }
  }
  const cwd = s?.cwd && fs.existsSync(s.cwd) ? s.cwd : undefined;
  if (terminals.create({ args: ['--resume', sid], cwd, resumeId: sid })) alerts.acknowledge(sid);
}

/** Jump to the session that most needs attention. */
async function jumpToClaude() {
  const queue = alerts.queue();
  for (const [sid] of queue) {
    const t = terminals.forSession(sid);
    if (t) { terminals.show(t); alerts.acknowledge(sid); return; }
  }
  if (queue.length) { await openSession(queue[0][0]); return; }
  await openOrFocus();
}

// ── Send context to Claude ───────────────────────────────────────────────────

function mention(uri, range, baseDir) {
  let rel = baseDir ? path.relative(baseDir, uri.fsPath) : vscode.workspace.asRelativePath(uri, false);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) rel = uri.fsPath;
  if (process.platform === 'win32') rel = rel.replace(/\\/g, '/');
  if (/\s/.test(rel)) rel = `"${rel}"`;
  if (!range) return `@${rel}`;
  const start = range.start.line + 1;
  let end = range.end.line + 1;
  if (range.end.character === 0 && range.end.line > range.start.line) end--;
  return start === end ? `@${rel}#L${start}` : `@${rel}#L${start}-${end}`;
}

/** Types text into the Claude prompt. If no Claude is running yet we can't know when it's ready, so copy instead. */
async function deliverToClaude(build) {
  const t = terminals.preferred();
  if (t) {
    t.sendText(build(terminals.infoOf(t)?.cwd), false);
    terminals.show(t);
    return;
  }
  await vscode.env.clipboard.writeText(build(terminals.defaultCwd()));
  terminals.create();
  vscode.window.showInformationMessage(l10n.t('Claude is starting. The reference was copied — paste it ({0}) once Claude is ready.', process.platform === 'darwin' ? '⌘V' : 'Ctrl+V'));
}

async function sendSelection() {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.document.uri.scheme !== 'file') return;
  await deliverToClaude((base) => [...new Set(ed.selections.map((s) => mention(ed.document.uri, s.isEmpty ? null : s, base)))].join(' ') + ' ');
}

async function sendFiles(uri, uris) {
  const list = (uris && uris.length ? uris : [uri || vscode.window.activeTextEditor?.document.uri]).filter((u) => u && u.scheme === 'file');
  if (!list.length) return;
  await deliverToClaude((base) => list.map((u) => mention(u, null, base)).join(' ') + ' ');
}

// ── Focus (for "push only when away") ────────────────────────────────────────

/**
 * Any VS Code window focused recently? Each focused window refreshes a shared timestamp file — only
 * while phone push is set to wait until you are away, the one thing that reads it.
 */
function stampFocus() {
  if (!vscode.window.state.focused) return;
  const p = cfg('push.provider');
  if (!p || p === 'none' || !cfg('push.onlyWhenAway')) return;
  fs.promises.mkdir(STATE_DIR, { recursive: true })
    .then(() => { const t = new Date(); return fs.promises.utimes(FOCUS_FILE, t, t).catch(() => fs.promises.writeFile(FOCUS_FILE, '')); })
    .catch(() => {});
}

function userAtVsCode() {
  if (vscode.window.state.focused) return true;
  try { return Date.now() - fs.statSync(FOCUS_FILE).mtimeMs < FOCUS_STAMP_MS * 1.5; } catch { return false; }
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function activate(context) {
  ctx = context;
  l10n.use(vscode.l10n || null, vscode.env.language);
  out = vscode.window.createOutputChannel('Claude Terminal', { log: true });
  sessions = new SessionStore();
  terminals = new Terminals({ ctx, cfg, sessions });
  usage = new UsageStatus(PROJECTS_DIR, cfg, out, PRICES_FILE);
  pushService = new PushService(context, cfg, out, { muted: () => alerts.pushMuted(), userAtVsCode });
  const win = process.platform === 'win32';
  if (win) winHelper = new WinHelper({ log: out });
  // One-off fallbacks (helper unavailable): pwsh starts in ~0.2 s, Windows PowerShell in ~1 s.
  const ps = win && util.onWindowsPath('pwsh', process.env, (p) => fs.existsSync(p)) ? 'pwsh' : 'powershell';
  alerts = new Alerts({ ctx, cfg, log: out, sessions, terminals, push: pushService, claimsDir: CLAIMS_DIR, run, openSession, onChange: refreshTree, helper: winHelper, ps });
  events = new EventsWatcher(EVENTS_DIR, onHookEvent, out);
  keepAwake = new KeepAwake({ log: out, helper: winHelper });
  context.subscriptions.push(out, alerts, usage, pushService, keepAwake, { dispose: () => events.stop() });
  // A clicked desktop notification opens vscode://<extension>/open?session=…&windowId=…: VS Code has
  // already focused this window. Like Pi Desktop, a stale click (session gone) only brings the window
  // forward; a session this window doesn't know is never resumed blindly.
  context.subscriptions.push(vscode.window.registerUriHandler({
    handleUri(uri) {
      const sid = desktopNotify.parseOpenUri(uri);
      // A notification clicked after its alert was handled (or its terminal closed) only brings the
      // window forward: never resume a session nobody asked for.
      if (sid && (terminals.forSession(sid) || alerts.pending.has(sid))) openSession(sid);
    },
  }));

  tree = new SessionsProvider({
    sessions: sessions.map,
    isPending: (id) => alerts.showsPending(id),
    isLive: (id) => !!terminals.forSession(id),
    recentHours: () => Number(cfg('sessions.recentHours')) || 168,
  });
  const treeView = vscode.window.createTreeView('claudeTerminal.sessions', { treeDataProvider: tree });
  alerts.treeView = treeView;
  context.subscriptions.push(tree, treeView);

  terminals.adoptExisting().then(() => { terminals.restoreBindings(); refreshTree(); }).catch((e) => out.warn(`Terminals: ${e.message}`));
  refreshHookState();
  try {
    settingsWatcher = fs.watch(CLAUDE_DIR, (_e, name) => { if (name !== 'settings.json') return; refreshHookState(); usage.checkAccount().catch((e) => out.warn(`Plan limits: ${e.message}`)); });
    settingsWatcher.on('error', () => {});
  } catch {}
  loadRecentSessions().catch((e) => out.warn(`Session list: ${e.message}`));
  alerts.updateMute();
  try { followLimits(); } catch (e) { out.warn(`Live limits: ${e.message}`); }
  usage.update(true);

  let ticks = 0;
  intervals.push(setInterval(() => {
    ticks++;
    alerts.updateMute(); // quiet hours start / end
    const slow = ticks % SLOW_TICKS === 0;
    usage.update(slow);
    if (slow) prune();
    updateKeepAwake(); // a turn that went silent (crash, no Stop hook) eventually lets go
  }, TICK_MS));
  stampFocus();
  intervals.push(setInterval(stampFocus, FOCUS_STAMP_MS));
  intervals.push(setInterval(checkPermissionsAnswered, PERMISSION_POLL_MS));

  const loadSecrets = () => pushService.load().catch((e) => out.error(`Secrets: ${e.message}`));
  loadSecrets();
  context.subscriptions.push(context.secrets.onDidChange(loadSecrets));

  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg('claude-terminal.open', openOrFocus);
  reg('claude-terminal.newSession', () => terminals.create());
  reg('claude-terminal.continue', () => terminals.create({ args: ['--continue'] }));
  reg('claude-terminal.resume', () => terminals.create({ args: ['--resume'] }));
  reg('claude-terminal.focusClaude', jumpToClaude);
  reg('claude-terminal.openSession', (arg) => openSession(typeof arg === 'string' ? arg : arg?.id));
  reg('claude-terminal.resumeSession', (s) => s && openSession(s.id));
  reg('claude-terminal.copySessionId', (s) => s && vscode.env.clipboard.writeText(s.id));
  reg('claude-terminal.revealTranscript', (s) => s?.file && vscode.window.showTextDocument(vscode.Uri.file(s.file), { preview: true }));
  reg('claude-terminal.refreshSessions', () => loadRecentSessions());
  reg('claude-terminal.sendSelection', sendSelection);
  reg('claude-terminal.sendFile', sendFiles);
  reg('claude-terminal.toggleDnd', () => alerts.toggleDnd());
  reg('claude-terminal.testSound', async () => {
    const kind = await soundPicker.pickKind(l10n.t('Preview which alert? (sound, speech, desktop notification and push — as configured)'));
    if (kind) await alerts.test(kind);
  });
  reg('claude-terminal.chooseSound', () => soundPicker.chooseSound({ cfg, run, play: (kind) => alerts.playSound(kind, true) }));
  reg('claude-terminal.setupPush', () => pushService.setup());
  reg('claude-terminal.installHooks', () => installHooks(false));
  reg('claude-terminal.uninstallHooks', uninstallHooks);
  reg('claude-terminal.clearAlerts', () => alerts.clear());
  reg('claude-terminal.refreshUsage', () => { usage.update(true); usage.refreshLimits(true); });
  reg('claude-terminal.enableLiveLimits', enableLiveLimits);
  reg('claude-terminal.disableLiveLimits', disableLiveLimits);
  reg('claude-terminal.showLog', () => out.show());

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTerminal((t) => {
      if (t && terminals.infoOf(t)) {
        terminals.lastActive = t;
        if (vscode.window.state.focused) alerts.acknowledgeTerminal(t);
      }
    }),
    vscode.window.onDidChangeWindowState((st) => {
      stampFocus();
      const t = vscode.window.activeTerminal;
      const sid = t && terminals.infoOf(t)?.sessionId;
      if (st.focused && sid && terminals.isLookingAt(sid)) alerts.acknowledge(sid);
    }),
    vscode.window.onDidOpenTerminal((t) => {
      // Terminals VS Code revives after a reload can appear after activation.
      terminals.readopt(t).then((ok) => { if (ok) { terminals.restoreBindings(); refreshTree(); } }).catch(() => {});
    }),
    vscode.window.onDidCloseTerminal((t) => {
      const info = terminals.closed(t);
      if (info?.sessionId) alerts.acknowledge(info.sessionId); // a held alert must not fire for a closed session
      refreshTree();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('claudeTerminal')) return;
      alerts.updateMute(); alerts.applySettings(); usage.update(true); updateKeepAwake();
      if (e.affectsConfiguration('claudeTerminal.notification.scope') || e.affectsConfiguration('claudeTerminal.sessions')) {
        pruneOutOfScope();
        loadRecentSessions().catch(() => {});
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { pruneOutOfScope(); loadRecentSessions().catch(() => {}); }),
    { dispose: deactivate },
  );

  onboardTimer = setTimeout(() => {
    maybeOnboard().then(offerLiveLimits).catch((e) => out.error(String(e)));
    checkPushProvider().catch((e) => out.error(String(e)));
  }, 3000);
  out.info(`Activated (hooks: ${hookState})`);

  // Read-only snapshot for diagnostics and end-to-end tests.
  return {
    state: () => ({
      hookState,
      keepAwake: !!keepAwake?.active,
      pending: Object.fromEntries(alerts.pending),
      sessions: [...sessions.values()].map((s) => ({ id: s.id, status: s.status, terminalId: s.terminalId, cwd: s.cwd, title: s.title, message: s.message })),
    }),
  };
}

function deactivate() {
  events?.stop();
  liveLimits?.dispose();
  liveLimits = null;
  try { settingsWatcher?.close(); } catch {}
  settingsWatcher = null;
  for (const t of intervals.splice(0)) clearInterval(t);
  clearTimeout(onboardTimer);
  pushService?.cancelAll();
  alerts?.stopTimers();
  usage?.dispose();
  keepAwake?.dispose();
  winHelper?.dispose();
}

module.exports = { activate, deactivate };
