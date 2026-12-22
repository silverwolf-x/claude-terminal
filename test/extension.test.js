// End-to-end tests of src/extension.js against a mocked vscode API and a temporary HOME.
// Alerts are driven exactly like in real life: the installed hook command writes event files.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

if (process.platform === 'win32') { test('skipped on Windows', () => {}); return; }

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-home-'));
process.env.HOME = HOME;
const WS = path.join(HOME, 'work', 'proj');
const WS2 = path.join(HOME, 'work', 'other');
fs.mkdirSync(WS, { recursive: true });
fs.mkdirSync(WS2, { recursive: true });
const projDir = (cwd) => path.join(HOME, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const SETTINGS = path.join(HOME, '.claude', 'settings.json');
const FOCUS_FILE = path.join(HOME, '.claude', 'claude-terminal-state', 'focus');

// ── vscode mock ──
const calls = { exec: [], messages: [], fetch: [], clipboard: '' };
const settings = {
  'notification.scope': 'workspace', 'notification.onDone': true, 'notification.onAttention': true,
  'notification.suppressWhenFocused': true, 'notification.systemNotification': true, 'notification.showBell': true,
  'notification.showDetails': true, 'notification.minDurationSeconds': 0, 'notification.quietHours': '', 'notification.showDndToggle': true,
  'sound.enabled': true, 'sound.volume': 50, 'sound.done.name': 'Glass', 'sound.attention.name': 'Ping', 'sound.repeatAttentionSeconds': 0,
  'terminal.command': 'claude', 'terminal.args': '', 'terminal.location': 'editor', 'terminal.openToSide': true, 'terminal.reuseExisting': true,
  'sessions.recentHours': 168, 'usage.showInStatusBar': true, 'usage.showCost': true, 'usage.customPricing': {}, 'usage.pricingUrl': '', 'usage.showLimits': false,
  'power.keepAwake': false,
  'push.provider': 'none', 'push.delaySeconds': 1, 'push.onlyWhenAway': true, 'push.onDone': true, 'push.onAttention': true,
  'push.respectQuietHours': true, 'push.content': 'generic', 'push.ntfyServer': 'https://ntfy.sh',
};
const REGISTERED = new Set(require('../package.json').contributes.configuration.flatMap((c) => Object.keys(c.properties)).map((k) => k.replace('claudeTerminal.', '')));
const DEFAULTS = Object.fromEntries(require('../package.json').contributes.configuration.flatMap((c) => Object.entries(c.properties)).map(([k, v]) => [k.replace('claudeTerminal.', ''), v.default]));
for (const k of Object.keys(settings)) if (!REGISTERED.has(k)) throw new Error(`test uses unregistered setting ${k}`);
const statusItems = {};
const terminals = [];
const commands = {};
const state = {};
const secretStore = new Map([['push.webhookUrl', 'https://hooks.example/secret']]);
class EventEmitter { constructor() { this.l = []; this.event = (f) => { this.l.push(f); return { dispose() {} }; }; } fire(v) { this.l.forEach((f) => f(v)); } }
const onActiveTerminal = new EventEmitter();
const onFoldersChanged = new EventEmitter();
const onConfigChanged = new EventEmitter();
const changeSettings = (o) => {
  for (const [k, v] of Object.entries(o)) { if (v === undefined) delete settings[k]; else settings[k] = v; }
  onConfigChanged.fire({ affectsConfiguration: (s) => s === 'claudeTerminal' || Object.keys(o).some((k) => s === `claudeTerminal.${k}`) });
};
let nextAnswer;
const answer = async (...a) => { calls.messages.push(String(a[0])); const v = nextAnswer; nextAnswer = undefined; return v; };
const vscode = {
  EventEmitter, StatusBarAlignment: { Right: 2 }, TerminalLocation: { Editor: 2, Panel: 1 }, ViewColumn: { Beside: -2 },
  TreeItemCollapsibleState: { None: 0 }, ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ThemeColor: class { constructor(id) { this.id = id; } }, ThemeIcon: class { constructor(id) { this.id = id; } },
  MarkdownString: class { constructor(v = '') { this.value = v; } appendMarkdown(s) { this.value += s; return this; } appendText(s) { this.value += s; return this; } },
  TreeItem: class { constructor(label) { this.label = label; } },
  TabInputTerminal: class {},
  Uri: { joinPath: (...p) => p.join('/'), file: (f) => ({ fsPath: f, scheme: 'file' }) },
  env: { uriScheme: 'vscode', clipboard: { writeText: async (t) => { calls.clipboard = t; } } },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: WS } }],
    getConfiguration: (section) => {
      const pre = section === 'claudeTerminal' ? '' : section.replace('claudeTerminal.', '') + '.';
      return {
        get: (k) => (pre + k in settings ? settings[pre + k] : DEFAULTS[pre + k]),
        inspect: (k) => (pre + k in settings ? { globalValue: settings[pre + k] } : {}),
        update: async (k, v) => {
          if (!REGISTERED.has(pre + k)) throw new Error(`Unable to write to User Settings because claudeTerminal.${pre + k} is not a registered configuration.`);
          if (v === undefined) delete settings[pre + k]; else settings[pre + k] = v;
        },
      };
    },
    getWorkspaceFolder: () => ({ uri: { fsPath: WS } }),
    asRelativePath: (u) => path.relative(WS, u.fsPath),
    onDidChangeConfiguration: onConfigChanged.event,
    onDidChangeWorkspaceFolders: onFoldersChanged.event,
  },
  window: {
    registerUriHandler: (h) => { calls.uriHandler = h; return { dispose() {} }; },
    state: { focused: false },
    terminals,
    activeTerminal: undefined,
    activeTextEditor: undefined,
    tabGroups: { all: [], activeTabGroup: { activeTab: undefined } },
    createOutputChannel: () => ({ info(m) { if (process.env.CT_DEBUG) console.log('[log]', m); }, warn(m) { if (process.env.CT_DEBUG) console.log('[warn]', m); }, error(m) { if (process.env.CT_DEBUG) console.log('[err]', m); }, debug() {}, show() {}, dispose() {} }),
    createStatusBarItem: (id) => (statusItems[id] = { id, visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} }),
    createTreeView: (_id, { treeDataProvider }) => (calls.treeView = { provider: treeDataProvider, dispose() {} }),
    createTerminal: (opts) => {
      const t = { name: opts.name, creationOptions: opts, sent: [], sendText(s) { this.sent.push(s); }, show() { vscode.window.activeTerminal = t; onActiveTerminal.fire(t); } };
      terminals.push(t);
      return t;
    },
    activeColorTheme: { kind: 2 },
    onDidChangeActiveColorTheme: () => ({ dispose() {} }),
    onDidChangeActiveTerminal: onActiveTerminal.event,
    onDidChangeWindowState: () => ({ dispose() {} }),
    onDidCloseTerminal: () => ({ dispose() {} }),
    onDidOpenTerminal: () => ({ dispose() {} }),
    showInformationMessage: answer, showWarningMessage: answer, showErrorMessage: answer,
    setStatusBarMessage: () => {},
  },
  commands: { registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; }, executeCommand: async () => {} },
};

// The assertions use the macOS command shapes (afplay, osascript); CI runs on Linux, where the POSIX
// hook command is identical and the sound/notification commands are intercepted below anyway.
Object.defineProperty(process, 'platform', { value: 'darwin' });

const cp = require('child_process');
const realExec = cp.exec;
cp.exec = (cmd, opts, cb) => {
  if (typeof cmd === 'string' && /^(afplay|osascript|say|paplay|notify-send|powershell)/.test(cmd)) { calls.exec.push(cmd); (typeof opts === 'function' ? opts : cb)?.(null); return; }
  return realExec(cmd, opts, cb);
};
globalThis.fetch = async (url, init) => { calls.fetch.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, text: async () => '' }; };
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'vscode' ? vscode : origLoad.call(this, req, ...rest); };

const ext = require(process.env.EXTENSION_ENTRY || '../src/extension'); // CI also points it at the bundle that ships
const hooks = require('../src/hooks');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const entry = (sid, cwd, o) => JSON.stringify({ sessionId: sid, cwd, timestamp: new Date().toISOString(), uuid: `u${++n}`, ...o });
const transcript = (sid, ...entries) => {
  fs.mkdirSync(projDir(WS), { recursive: true });
  const f = path.join(projDir(WS), `${sid}.jsonl`);
  fs.writeFileSync(f, entries.map((e) => entry(sid, WS, e)).join('\n') + '\n');
  return f;
};
const prompt = (text, extra = {}) => ({ type: 'user', message: { role: 'user', content: text }, ...extra });
const claimCount = () => { try { return fs.readdirSync(path.join(HOME, '.claude', 'claude-terminal-state', 'claims')).length; } catch { return 0; } };
const sounds = () => calls.exec.filter((c) => c.startsWith('afplay'));
const lastNotification = () => calls.exec.filter((c) => c.startsWith('osascript')).at(-1) || '';
const fireHook = (tid, ev) => cp.execSync(hooks.hookCommand(process.platform), {
  input: JSON.stringify({ cwd: WS, ...ev }), env: { ...process.env, CLAUDE_TERMINAL_ID: tid }, shell: '/bin/sh',
});
const ask = (tid, sid, text) => fireHook(tid, { hook_event_name: 'UserPromptSubmit', session_id: sid, prompt: text });
const stop = (tid, sid, extra = {}) => fireHook(tid, { hook_event_name: 'Stop', session_id: sid, ...extra });
const lookAt = (t) => {
  vscode.window.state.focused = true;
  vscode.window.activeTerminal = t;
  vscode.window.tabGroups.activeTabGroup.activeTab = { input: new vscode.TabInputTerminal(), label: t.name };
};
const lookAway = () => {
  vscode.window.state.focused = false;
  vscode.window.tabGroups.activeTabGroup.activeTab = undefined;
};
/** Leave the 1.5 s sound de-bounce window of the previous alert. */
const settle = () => wait(1600);

test('end to end', async (t) => {
  fs.mkdirSync(path.join(HOME, '.claude', 'projects'), { recursive: true });
  const api = ext.activate({
    subscriptions: { push() {} }, extensionUri: '/ext', extension: { id: 'cjnoname.claude-terminal' },
    globalState: { get: (k, d) => (k in state ? state[k] : d), update: async (k, v) => { state[k] = v; } },
    workspaceState: { get: (k, d) => (('ws.' + k) in state ? state['ws.' + k] : d), update: async (k, v) => { state['ws.' + k] = v; } },
    secrets: {
      get: async (k) => secretStore.get(k), store: async (k, v) => { secretStore.set(k, v); }, delete: async (k) => { secretStore.delete(k); },
      onDidChange: () => ({ dispose() {} }),
    },
  });
  await wait(100);

  await t.test('without hooks, alerts are off and the status bar offers to install them', () => {
    assert.strictEqual(api.state().hookState, 'none');
    assert.match(statusItems['claudeTerminal.dnd'].text, /alerts off/);
    assert.strictEqual(statusItems['claudeTerminal.dnd'].command, 'claude-terminal.installHooks');
  });

  await t.test('installing hooks keeps other settings and adds every event', async () => {
    fs.writeFileSync(SETTINGS, JSON.stringify({ env: { KEEP: '1' } }));
    nextAnswer = 'Enable';
    await commands['claude-terminal.installHooks']();
    const s = JSON.parse(fs.readFileSync(SETTINGS, 'utf-8'));
    assert.deepStrictEqual(s.env, { KEEP: '1' });
    assert.deepStrictEqual(Object.keys(s.hooks).sort(), [...hooks.HOOK_EVENTS].sort());
    assert.strictEqual(api.state().hookState, 'current');
    assert.strictEqual(statusItems['claudeTerminal.dnd'].command, 'claude-terminal.toggleDnd');
    await wait(300); // the events watcher starts asynchronously
  });

  let t1;
  let tid1;
  await t.test('opens a terminal with a tracking id and a plain command, and reuses it', async () => {
    await commands['claude-terminal.open']();
    t1 = terminals[0];
    tid1 = t1.creationOptions.env.CLAUDE_TERMINAL_ID;
    assert.match(tid1, /^ct-/);
    assert.strictEqual(t1.sent[0], 'claude', 'no --session-id: hooks identify the terminal');
    await commands['claude-terminal.open']();
    assert.strictEqual(terminals.length, 1);
    lookAway();
  });

  await t.test('SessionStart binds the session to its terminal', async () => {
    const f = transcript('S1', { ...prompt('hello'), entrypoint: 'cli' });
    fireHook(tid1, { hook_event_name: 'SessionStart', session_id: 'S1', source: 'startup', transcript_path: f });
    await wait(600);
    assert.strictEqual(api.state().sessions.find((s) => s.id === 'S1').terminalId, tid1);
  });

  await t.test('done alert: message from the Stop hook, duration, desktop notification when unfocused', async () => {
    ask(tid1, 'S1', 'refactor auth');
    await wait(1200);
    const before = sounds().length;
    stop(tid1, 'S1', { last_assistant_message: 'Refactor complete.' });
    await wait(600);
    assert.strictEqual(sounds().length, before + 1);
    assert.match(lastNotification(), /Claude finished · proj \(\ds\)/);
    assert.match(lastNotification(), /Refactor complete\./);
    assert.ok(statusItems['claudeTerminal.bell'].visible);
    assert.strictEqual(api.state().sessions.find((s) => s.id === 'S1').title, 'refactor auth');
  });

  await t.test('jump goes to the bound terminal and clears the alert', async () => {
    vscode.window.state.focused = true;
    await commands['claude-terminal.focusClaude']();
    assert.strictEqual(vscode.window.activeTerminal, t1);
    assert.ok(!statusItems['claudeTerminal.bell'].visible);
    lookAway();
  });

  await t.test('clicking the desktop notification opens the session; stale clicks do nothing', async () => {
    await settle();
    vscode.window.activeTerminal = undefined;
    ask(tid1, 'S1', 'again');
    stop(tid1, 'S1', { last_assistant_message: 'Done again.' });
    await wait(600);
    assert.ok(statusItems['claudeTerminal.bell'].visible);
    calls.uriHandler.handleUri({ path: '/open', query: 'session=GONE&windowId=1' });
    await wait(50);
    assert.strictEqual(vscode.window.activeTerminal, undefined, 'an unknown session is not resumed');
    calls.uriHandler.handleUri({ path: '/open', query: 'session=S1&windowId=1' });
    await wait(50);
    assert.strictEqual(vscode.window.activeTerminal, t1);
    assert.ok(!statusItems['claudeTerminal.bell'].visible, 'the alert is acknowledged');
    lookAway();
  });

  await t.test('suppressed while looking at that exact session (and other windows stay quiet)', async () => {
    await settle();
    lookAt(t1);
    const before = sounds().length;
    const claimsBefore = claimCount();
    ask(tid1, 'S1', 'again');
    stop(tid1, 'S1');
    await wait(600);
    assert.strictEqual(sounds().length, before);
    assert.strictEqual(claimCount(), claimsBefore + 1, 'a suppressed alert is still claimed, so no other window beeps');
    lookAway();
  });

  await t.test('looking at a different Claude terminal does NOT suppress', async () => {
    await commands['claude-terminal.newSession']();
    const t2 = terminals[1];
    fireHook(t2.creationOptions.env.CLAUDE_TERMINAL_ID, { hook_event_name: 'SessionStart', session_id: 'S2', source: 'startup' });
    await settle();
    lookAt(t2);
    const before = sounds().length;
    ask(tid1, 'S1', 'third');
    stop(tid1, 'S1');
    await wait(600);
    assert.strictEqual(sounds().length, before + 1);
    vscode.window.state.focused = true;
    await commands['claude-terminal.focusClaude']();
    lookAway();
  });

  await t.test('permission prompts and questions alert; idle reminders do not; answering acknowledges', async () => {
    await settle();
    const before = sounds().length;
    ask(tid1, 'S1', 'deploy');
    fireHook(tid1, { hook_event_name: 'Notification', session_id: 'S1', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    await wait(600);
    assert.strictEqual(sounds().length, before + 1);
    assert.match(sounds().at(-1), /Ping/);
    assert.match(lastNotification(), /permission to use Bash/);
    await settle();
    fireHook(tid1, { hook_event_name: 'Notification', session_id: 'S1', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
    await wait(600);
    assert.strictEqual(sounds().length, before + 1, 'idle reminder ignored');
    fireHook(tid1, { hook_event_name: 'PreToolUse', session_id: 'S1', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which DB?' }] } });
    await wait(600);
    assert.strictEqual(sounds().length, before + 2);
    assert.match(statusItems['claudeTerminal.bell'].tooltip.value, /Question: Which DB\?/);
    fireHook(tid1, { hook_event_name: 'PostToolUse', session_id: 'S1', tool_name: 'AskUserQuestion' });
    await wait(600);
    assert.ok(!statusItems['claudeTerminal.bell'].visible, 'answering the question acknowledges it');
  });

  await t.test('an approved permission clears its alert once Claude moves on (no hook reports the approval)', async () => {
    await settle();
    const f = api.state().sessions.find((s) => s.id === 'S1') && path.join(projDir(WS), 'S1.jsonl');
    ask(tid1, 'S1', 'deploy again');
    fireHook(tid1, { hook_event_name: 'Notification', session_id: 'S1', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    await wait(2500);
    assert.ok(statusItems['claudeTerminal.bell'].visible, 'no transcript write yet: still waiting');
    fs.appendFileSync(f, entry('S1', WS, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }) + '\n');
    await wait(2500);
    assert.ok(!statusItems['claudeTerminal.bell'].visible, 'the tool ran: the user answered');
    assert.strictEqual(api.state().sessions.find((s) => s.id === 'S1').status, 'running');
  });

  await t.test('turning an alert kind off clears what is already showing; a skipped finish still ends "needs input"', async () => {
    await settle();
    ask(tid1, 'S1', 'x');
    stop(tid1, 'S1');
    await wait(600);
    assert.ok(statusItems['claudeTerminal.bell'].visible);
    changeSettings({ 'notification.onDone': false });
    assert.ok(!statusItems['claudeTerminal.bell'].visible, 'the "Claude finished" left over is gone at once');
    await settle();
    ask(tid1, 'S1', 'y');
    fireHook(tid1, { hook_event_name: 'Notification', session_id: 'S1', notification_type: 'permission_prompt', message: 'perm' });
    await wait(600);
    assert.match(statusItems['claudeTerminal.bell'].text, /needs input/);
    stop(tid1, 'S1');
    await wait(600);
    assert.ok(!statusItems['claudeTerminal.bell'].visible, 'no "finished" alert (off), and the turn is over: no "needs input" either');
    changeSettings({ 'notification.onDone': true });
  });

  await t.test('showBell off hides every indicator: status bar, activity badge, list marker', async () => {
    await settle();
    changeSettings({ 'notification.showBell': false });
    ask(tid1, 'S1', 'z');
    stop(tid1, 'S1');
    await wait(600);
    assert.ok(!statusItems['claudeTerminal.bell'].visible);
    assert.strictEqual(calls.treeView.badge, undefined);
    const item = calls.treeView.provider.getTreeItem(calls.treeView.provider.getChildren().find((s) => s.id === 'S1'));
    assert.ok(!item.description.includes('●'));
    changeSettings({ 'notification.showBell': true });
    assert.strictEqual(calls.treeView.badge.value, 1, 'still pending: back when turned on again');
    await commands['claude-terminal.clearAlerts']();
  });

  await t.test('sessions outside the workspace are ignored', async () => {
    const before = sounds().length;
    stop('', 'X', { cwd: '/elsewhere' });
    await wait(1500);
    assert.strictEqual(sounds().length, before);
    assert.ok(!api.state().sessions.some((s) => s.id === 'X'));
  });

  await t.test('push: generic content, and muting cancels a scheduled push', async () => {
    fs.rmSync(FOCUS_FILE, { force: true }); // nobody was at VS Code recently
    settings['push.provider'] = 'webhook';
    ask(tid1, 'S1', 'push me');
    stop(tid1, 'S1', { last_assistant_message: 'secret summary' });
    await wait(2500);
    assert.strictEqual(calls.fetch.length, 1);
    assert.strictEqual(calls.fetch[0].url, 'https://hooks.example/secret', 'credentials come from secure storage');
    assert.ok(!JSON.stringify(calls.fetch[0].body).includes('secret summary'), 'no details by default');
    assert.ok(!JSON.stringify(calls.fetch[0].body).includes('proj'), 'no project name by default');

    ask(tid1, 'S1', 'again');
    stop(tid1, 'S1');
    await wait(1000); // alert raised, push scheduled for +1 s
    await commands['claude-terminal.toggleDnd']();
    await wait(1500);
    assert.strictEqual(calls.fetch.length, 1, 'muted before send → no push');
    await commands['claude-terminal.toggleDnd']();
    settings['push.provider'] = 'none';
    await commands['claude-terminal.clearAlerts']();
  });

  await t.test('background task turns are held; a quiet period alerts once; a new event cancels the hold', async () => {
    settings['notification.backgroundTurnDelaySeconds'] = 3;
    await settle();
    const before = sounds().length;
    const running = [{ id: 'm1', type: 'monitor', status: 'running' }];
    const event = (i) => `<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "probe"</summary>\n<event>row ${i}</event>\n</task-notification>`;
    const backgroundTurn = (i, reply) => { ask(tid1, 'S1', event(i)); stop(tid1, 'S1', { last_assistant_message: reply, background_tasks: running }); };

    ask(tid1, 'S1', 'start the probe');
    stop(tid1, 'S1', { last_assistant_message: 'Monitor started.', background_tasks: running });
    await wait(600);
    assert.strictEqual(sounds().length, before + 1, 'a turn you started alerts even with tasks running');
    await commands['claude-terminal.clearAlerts']();
    await settle();

    backgroundTurn(1, 'Waiting.');
    await wait(2000);
    backgroundTurn(2, 'Probe finished: not faster.'); // within the delay → the first hold is cancelled
    await wait(2000);
    assert.strictEqual(sounds().length, before + 1, 'progress updates stay quiet');
    assert.ok(!statusItems['claudeTerminal.bell'].visible);
    await wait(2000);
    assert.strictEqual(sounds().length, before + 2, 'quiet for 3 s → the last turn counts as finished');
    assert.match(lastNotification(), /Probe finished: not faster\./);
    await wait(2000);
    assert.strictEqual(sounds().length, before + 2, 'exactly once');

    settings['notification.alertOnBackgroundTurns'] = true;
    backgroundTurn(3, 'Row 3 seen.');
    await wait(600);
    assert.strictEqual(sounds().length, before + 3, 'alertOnBackgroundTurns: every such turn alerts at once');
    delete settings['notification.alertOnBackgroundTurns'];
    delete settings['notification.backgroundTurnDelaySeconds'];
    await commands['claude-terminal.clearAlerts']();
  });

  await t.test('a nested claude -p run inheriting the terminal id is ignored and keeps the binding', async () => {
    await settle();
    const before = sounds().length;
    const child = transcript('CHILD', { ...prompt('q'), entrypoint: 'sdk-cli' });
    fireHook(tid1, { hook_event_name: 'SessionStart', session_id: 'CHILD', source: 'startup', transcript_path: child });
    stop(tid1, 'CHILD', { transcript_path: child });
    await wait(1500);
    assert.strictEqual(sounds().length, before, 'no "finished" for the nested run');
    ask(tid1, 'S1', 'go on');
    stop(tid1, 'S1');
    await wait(600);
    assert.strictEqual(sounds().length, before + 1, 'parent still alerts');
    vscode.window.state.focused = true;
    await commands['claude-terminal.focusClaude']();
    assert.strictEqual(vscode.window.activeTerminal, t1, 'binding intact');
    lookAway();
  });

  await t.test('an interactive restart in the same terminal re-binds it', async () => {
    await settle();
    const f = transcript('RESTART', { ...prompt('new work'), entrypoint: 'cli' });
    fireHook(tid1, { hook_event_name: 'SessionStart', session_id: 'RESTART', source: 'startup', transcript_path: f });
    ask(tid1, 'RESTART', 'new work');
    const before = sounds().length;
    stop(tid1, 'RESTART', { transcript_path: f });
    await wait(800);
    assert.strictEqual(sounds().length, before + 1);
    assert.strictEqual(api.state().sessions.find((s) => s.id === 'RESTART').terminalId, tid1);
    vscode.window.state.focused = true;
    await commands['claude-terminal.focusClaude']();
    assert.strictEqual(vscode.window.activeTerminal, t1);
    lookAway();
  });

  await t.test('the user responding during the non-owner delay cancels the alert', async () => {
    await commands['claude-terminal.clearAlerts']();
    await settle();
    const before = sounds().length;
    stop('', 'QUICK');
    await wait(150);
    ask('', 'QUICK', 'next');
    await wait(1500);
    assert.strictEqual(sounds().length, before);
    assert.ok(!statusItems['claudeTerminal.bell'].visible);
  });

  await t.test('session list: recent transcripts from their head; claude -p runs are not listed', async () => {
    transcript('LISTED', { type: 'summary', summary: 'Fix the login bug' }, { ...prompt('hello'), gitBranch: 'dev', entrypoint: 'cli' });
    await commands['claude-terminal.refreshSessions']();
    const listed = api.state().sessions.find((s) => s.id === 'LISTED');
    assert.ok(listed, 'listed');
    assert.strictEqual(listed.title, 'Fix the login bug');
    assert.ok(!api.state().sessions.some((s) => s.id === 'CHILD'), 'sdk run not listed');
  });

  await t.test('send selection: relative to the Claude terminal cwd', async () => {
    vscode.window.activeTextEditor = {
      document: { uri: { fsPath: path.join(WS, 'src', 'a.ts'), scheme: 'file' } },
      selections: [{ isEmpty: false, start: { line: 9, character: 0 }, end: { line: 20, character: 0 } }],
    };
    await commands['claude-terminal.sendSelection']();
    assert.strictEqual(vscode.window.activeTerminal.sent.at(-1), '@src/a.ts#L10-20 ');
  });

  await t.test('a workspace change drops out-of-scope sessions and their alerts', async () => {
    await settle();
    ask('', 'S9', 'p');
    stop('', 'S9');
    await wait(1500);
    assert.ok(statusItems['claudeTerminal.bell'].visible);
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: WS2 } }];
    onFoldersChanged.fire();
    assert.ok(!statusItems['claudeTerminal.bell'].visible);
    const before = sounds().length;
    ask('', 'S9', 'p2');
    stop('', 'S9');
    await wait(1500);
    assert.strictEqual(sounds().length, before);
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: WS } }];
    onFoldersChanged.fire();
    await commands['claude-terminal.clearAlerts']();
  });

  await t.test('panel mode never suppresses', async () => {
    await settle();
    settings['terminal.location'] = 'panel';
    lookAt(t1);
    const before = sounds().length;
    ask(tid1, 'RESTART', 'x');
    stop(tid1, 'RESTART');
    await wait(600);
    assert.strictEqual(sounds().length, before + 1);
    settings['terminal.location'] = 'editor';
    lookAway();
    await commands['claude-terminal.clearAlerts']();
  });

  await t.test("a hook from another window's terminal: that window alerts, this one stays out of it", async () => {
    await settle();
    const before = sounds().length;
    stop('ct-other-window', 'FOREIGN1');
    await wait(1000);
    assert.strictEqual(sounds().length, before);
    assert.ok(!statusItems['claudeTerminal.bell'].visible, 'no bell that could only lead to a "would run it twice" dialog');
    const msgs = calls.messages.length;
    await commands['claude-terminal.openSession']('FOREIGN1');
    assert.match(calls.messages.at(-1), /another VS Code window/);
    assert.strictEqual(calls.messages.length, msgs + 1);
  });

  await t.test('once Claude exits there (SessionEnd), the session resumes here without a warning', async () => {
    fireHook('ct-other-window', { hook_event_name: 'SessionEnd', session_id: 'FOREIGN1', reason: 'prompt_input_exit' });
    await wait(600);
    const msgs = calls.messages.length;
    const count = terminals.length;
    await commands['claude-terminal.openSession']('FOREIGN1');
    assert.strictEqual(calls.messages.length, msgs, 'no dialog');
    assert.strictEqual(terminals.length, count + 1);
    assert.match(terminals.at(-1).sent[0], /--resume FOREIGN1/);
    lookAway();
  });

  await t.test('several revived terminals at once: an unknown id is not mistaken for another window', async () => {
    await settle();
    const mk = (name) => ({ name, creationOptions: {}, sent: [], sendText(s) { this.sent.push(s); }, show() {} });
    const orphans = [mk('Claude (7)'), mk('Claude (8)')];
    terminals.push(...orphans);
    const before = sounds().length;
    stop('ct-unknown', 'U1');
    await wait(1500);
    assert.strictEqual(sounds().length, before + 1, 'alerted here (it may well be ours)');
    nextAnswer = undefined;
    await commands['claude-terminal.openSession']('U1');
    assert.match(calls.messages.at(-1), /not recognised yet/);
    assert.ok(!statusItems['claudeTerminal.bell'].visible, 'a cancelled dialog does not leave the alert to reopen it');
    for (const o of orphans) terminals.splice(terminals.indexOf(o), 1);
  });

  await t.test('a terminal revived after a reload (no env) is recognised from its hooks; jump never opens a second copy', async () => {
    await settle();
    // VS Code revives persistent terminals with empty creationOptions, so the id in env is gone.
    const revived = { name: 'Claude (9)', creationOptions: {}, sent: [], sendText(s) { this.sent.push(s); }, show() { vscode.window.activeTerminal = revived; onActiveTerminal.fire(revived); } };
    terminals.push(revived);
    const count = terminals.length;
    const before = sounds().length;
    ask('ct-revived', 'RV1', 'long job');
    stop('ct-revived', 'RV1', { last_assistant_message: 'Finished.' });
    await wait(1000);
    assert.strictEqual(api.state().sessions.find((s) => s.id === 'RV1').terminalId, 'ct-revived', 'bound to the revived terminal');
    assert.strictEqual(sounds().length, before + 1, 'this window alerts: the terminal is ours');
    vscode.window.activeTerminal = undefined;
    await commands['claude-terminal.focusClaude']();
    assert.strictEqual(vscode.window.activeTerminal, revived, 'jump shows the existing terminal');
    assert.strictEqual(terminals.length, count, 'no new terminal, no --resume');
    lookAway();
    await commands['claude-terminal.clearAlerts']();
  });

  await t.test('an empty window only tracks its own terminals (wherever they run)', async () => {
    await settle();
    vscode.workspace.workspaceFolders = undefined;
    const before = sounds().length;
    stop('', 'E1', { cwd: WS2 });
    await wait(1500);
    assert.strictEqual(sounds().length, before);
    stop(tid1, 'E2', { cwd: '/anywhere' });
    await wait(1500);
    assert.strictEqual(sounds().length, before + 1);
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: WS } }];
    await commands['claude-terminal.clearAlerts']();
  });

  await t.test('a session running outside Claude Terminal: the warning says so, and cancelling clears the alert', async () => {
    await settle();
    fireHook('', { hook_event_name: 'PreToolUse', session_id: 'R1', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which DB?' }] } });
    await wait(1500);
    assert.ok(statusItems['claudeTerminal.bell'].visible);
    const count = terminals.length;
    nextAnswer = undefined; // the user dismisses "Resume Here Anyway"
    await commands['claude-terminal.focusClaude']();
    assert.match(calls.messages.at(-1), /terminal Claude Terminal did not start/);
    assert.strictEqual(terminals.length, count, 'not resumed');
    assert.ok(!statusItems['claudeTerminal.bell'].visible, 'seen: clicking the bell again does not repeat the dialog');
  });

  await t.test('2.x hooks count as outdated; removing hooks keeps other settings and turns alerts off', async () => {
    const v2 = hooks.addHooks({ env: { KEEP: '1' } }, process.platform);
    delete v2.hooks.PreToolUse;
    delete v2.hooks.PostToolUse;
    fs.writeFileSync(SETTINGS, JSON.stringify(v2));
    nextAnswer = undefined; // decline the update dialog
    await commands['claude-terminal.installHooks']();
    assert.strictEqual(api.state().hookState, 'outdated');
    await commands['claude-terminal.uninstallHooks']();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(SETTINGS, 'utf-8')), { env: { KEEP: '1' } });
    assert.strictEqual(api.state().hookState, 'none');
    assert.match(statusItems['claudeTerminal.dnd'].text, /alerts off/);
  });

  ext.deactivate();
});

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
