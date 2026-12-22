const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const util = require('../src/util');
const hookEvents = require('../src/core/hookEvents');
const transcriptHead = require('../src/core/transcriptHead');
const sound = require('../src/sound');
const desktopNotify = require('../src/core/desktopNotify');
const push = require('../src/push');
const hooks = require('../src/hooks');
const usage = require('../src/usage');
const jsonFile = require('../src/jsonFile');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-test-'));
const write = (name, entries) => {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return f;
};
const user = (text, t = '2026-01-01T10:00:00Z') => ({ type: 'user', uuid: 'u' + Math.random(), timestamp: t, sessionId: 'S', cwd: '/w/proj', message: { role: 'user', content: text } });

// ── util ──
test('formatDuration', () => {
  assert.strictEqual(util.formatDuration(5000), '5s');
  assert.strictEqual(util.formatDuration(192000), '3m 12s');
  assert.strictEqual(util.formatDuration(3 * 3600e3 + 60e3), '3h 1m');
});

test('quiet hours across midnight', () => {
  const at = (h, m) => new Date(2026, 0, 1, h, m);
  assert.ok(util.inQuietHours('22:00-08:00', at(23, 0)));
  assert.ok(util.inQuietHours('22:00-08:00', at(7, 59)));
  assert.ok(!util.inQuietHours('22:00-08:00', at(8, 0)));
  assert.ok(util.inQuietHours('12:00-13:00', at(12, 30)));
  assert.ok(!util.inQuietHours('', at(12, 30)));
  assert.ok(!util.inQuietHours('garbage', at(12, 30)));
});

test('encodeProjectDir matches Claude Code', () => {
  assert.strictEqual(util.encodeProjectDir('/Users/me/my.app'), '-Users-me-my-app');
});

test('projectDirMatches: Windows drive-letter case and sub-folders', () => {
  assert.ok(util.projectDirMatches('C--Users-me-proj', 'c:\\Users\\me\\proj', 'win32'));
  assert.ok(util.projectDirMatches('C--Users-me-proj-sub', 'c:\\Users\\me\\proj', 'win32'));
  assert.ok(!util.projectDirMatches('-home-Me-proj', '/home/me/proj', 'linux'), 'case-sensitive on Linux');
  assert.ok(!util.projectDirMatches('-a-projX', '/a/proj', 'linux'));
});

test('paths are compared through symlinks', () => {
  const real = path.join(tmp, 'realproj');
  const link = path.join(tmp, 'linkproj');
  fs.mkdirSync(path.join(real, 'sub'), { recursive: true });
  fs.symlinkSync(real, link);
  assert.ok(util.isPathInside(path.join(real, 'sub'), link), 'workspace opened via a symlink');
  assert.ok(util.projectDirMatches(util.encodeProjectDir(fs.realpathSync(real)), link));
  assert.ok(util.isPathInside(path.join(link, 'new-dir', 'not-yet.txt'), real), 'files that do not exist yet');
});

test('isPathInside', () => {
  assert.ok(util.isPathInside('/a/b/c', '/a/b', 'linux'));
  assert.ok(!util.isPathInside('/a/bc', '/a/b', 'linux'));
});

// ── sound ──
test('sound commands per platform', () => {
  assert.match(sound.buildPlayCommand({ platform: 'darwin', kind: 'done', name: 'Hero', volume: 0.5 }), /afplay -v 0\.50 '\/System\/Library\/Sounds\/Hero\.aiff'/);
  assert.match(sound.buildPlayCommand({ platform: 'darwin', kind: 'done', name: 'Nope', volume: 1 }), /Glass/);
  assert.match(sound.buildPlayCommand({ platform: 'linux', kind: 'attention', volume: 1 }), /dialog-warning/);
  const win = sound.buildPlayCommand({ platform: 'win32', kind: 'done', file: "C:\\it's.mp3", volume: 0.3 });
  const decoded = Buffer.from(win.split(' ').pop(), 'base64').toString('utf16le');
  assert.match(decoded, /'C:\\it''s\.mp3'/);
  assert.match(decoded, /Volume = 0\.30/);
});

test('notification command escapes quotes', () => {
  const c = desktopNotify.notifyCommand('darwin', { title: 'It "works"', body: "it's" });
  assert.ok(c.startsWith('osascript -e '));
  assert.ok(c.includes('\\"works\\"'));
});

test('desktop notification: sent as VS Code, one per session, a click opens the session in its own window', () => {
  const winId = desktopNotify.windowIdFromLogPath('C:\\Users\\me\\AppData\\Roaming\\Code\\logs\\20261130T184340\\window3\\exthost\\cjnoname.claude-terminal');
  assert.strictEqual(winId, '3');
  assert.strictEqual(desktopNotify.windowIdFromLogPath('/tmp/logs/x'), undefined);
  const uri = desktopNotify.openUri({ scheme: 'vscode', extensionId: 'cjnoname.claude-terminal', sessionId: 'S 1&x', windowId: winId });
  assert.strictEqual(uri, 'vscode://cjnoname.claude-terminal/open?session=S+1%26x&windowId=3');
  const u = new URL(uri);
  assert.strictEqual(desktopNotify.parseOpenUri({ path: u.pathname, query: u.search.slice(1) }), 'S 1&x');
  assert.strictEqual(desktopNotify.parseOpenUri({ path: '/open', query: '' }), '', 'a test alert just brings the window forward');
  assert.strictEqual(desktopNotify.parseOpenUri({ path: '/other', query: 'session=x' }), null);

  const cmd = desktopNotify.notifyCommand('win32', { title: 'T <b>', body: "it's", launchUri: uri, tag: 'S1', aumid: 'Microsoft.VisualStudioCode', silent: true });
  const script = Buffer.from(/-EncodedCommand (\S+)/.exec(cmd)[1], 'base64').toString('utf16le');
  assert.ok(script.includes(`launch="${uri.replace(/&/g, '&amp;')}"`) && script.includes('activationType="protocol"'), 'a click opens the URI');
  assert.ok(script.includes("CreateToastNotifier('Microsoft.VisualStudioCode')"), 'shows as VS Code');
  assert.ok(script.includes("$t.Tag = 'S1'") && script.includes("$t.Group = 'claude-terminal'"), 'replaces the session\'s previous toast');
  assert.ok(script.includes('<audio silent="true"/>'), 'no second sound');
  assert.ok(script.includes('T &lt;b&gt;') && script.includes("it''s"), 'XML and PowerShell escaping');
  const removed = Buffer.from(/-EncodedCommand (\S+)/.exec(desktopNotify.removeCommand('win32', { tag: 'S1;x', aumid: 'Microsoft.VisualStudioCode' }))[1], 'base64').toString('utf16le');
  assert.ok(removed.includes("History.Remove('S1x', 'claude-terminal', 'Microsoft.VisualStudioCode')"), 'withdraws the same tag/group/app it was shown with');
  assert.strictEqual(desktopNotify.removeCommand('darwin', { tag: 'S1' }), null);
  const fallback = Buffer.from(/-EncodedCommand (\S+)/.exec(desktopNotify.notifyCommand('win32', { title: 'T', body: 'B' }))[1], 'base64').toString('utf16le');
  assert.ok(fallback.includes(desktopNotify.POWERSHELL_AUMID) && !fallback.includes('<audio'));
});

// ── push ──
test('push request builders', () => {
  const n = { title: 'T', message: 'M', kind: 'attention', project: 'p', sessionId: 's' };
  const ntfy = push.buildPushRequest({ provider: 'ntfy', ntfyTopic: 'abc', ntfyServer: 'https://ntfy.sh/' }, n);
  assert.strictEqual(ntfy.url, 'https://ntfy.sh');
  assert.strictEqual(JSON.parse(ntfy.init.body).topic, 'abc');
  assert.strictEqual(push.buildPushRequest({ provider: 'ntfy' }, n), null);
  const wh = push.buildPushRequest({ provider: 'webhook', webhookUrl: 'https://x/hook' }, n);
  assert.strictEqual(JSON.parse(wh.init.body).source, 'claude-terminal');
  assert.strictEqual(push.buildPushRequest({ provider: 'telegram', telegramBotToken: 'K', telegramChatId: '1' }, n), null, 'removed providers are not configured');
  assert.deepStrictEqual(push.PROVIDERS, ['ntfy', 'webhook']);
  assert.strictEqual(push.buildPushRequest({ provider: 'none' }, n), null);
});

test('sendPush surfaces HTTP errors', async () => {
  const fake = async () => ({ ok: false, status: 403, text: async () => 'nope' });
  await assert.rejects(push.sendPush({ provider: 'webhook', webhookUrl: 'http://x' }, { title: 't' }, fake), /HTTP 403/);
});

test('push content levels never leak details by default', () => {
  const n = { kind: 'attention', project: 'secret-proj', message: 'Permission needed — Bash: deploy --token=abc' };
  const g = push.shapeContent(undefined, n);
  assert.ok(!JSON.stringify(g).includes('secret-proj') && !JSON.stringify(g).includes('abc'));
  assert.ok(push.shapeContent('project', n).title.includes('secret-proj'));
  assert.ok(!push.shapeContent('project', n).message.includes('abc'));
  assert.ok(push.shapeContent('full', n).message.includes('abc'));
});

// ── hooks ──
const EV_DIR = '/home/me/.claude/claude-terminal-events';

test('hooks add / status / remove keep user hooks', () => {
  const base = { env: { A: 1 }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
  assert.strictEqual(hooks.hooksStatus(base, 'darwin', EV_DIR), 'none');
  const added = hooks.addHooks(base, 'darwin', EV_DIR);
  assert.strictEqual(hooks.hooksStatus(added, 'darwin', EV_DIR), 'current');
  assert.strictEqual(added.hooks.Stop.length, 2);
  const twice = hooks.addHooks(added, 'darwin', EV_DIR);
  assert.strictEqual(hooks.hooksStatus(twice, 'darwin', EV_DIR), 'current');
  assert.strictEqual(twice.hooks.Stop.length, 2, 'idempotent');
  assert.deepStrictEqual(hooks.removeHooks(added), base);
});

test('hooks from older versions are detected as outdated and replaced', () => {
  const old = { hooks: { Stop: [{ hooks: [{ type: 'command', command: `cat >> /home/me/.claude/claude-terminal-events.jsonl` }] }] } };
  assert.strictEqual(hooks.hooksStatus(old, 'darwin', EV_DIR), 'outdated');
  const upgraded = hooks.addHooks(old, 'darwin', EV_DIR);
  assert.strictEqual(hooks.hooksStatus(upgraded, 'darwin', EV_DIR), 'current');
  assert.strictEqual(upgraded.hooks.Stop.length, 1);
  const partial = hooks.addHooks({}, 'darwin', EV_DIR);
  delete partial.hooks.Notification;
  assert.strictEqual(hooks.hooksStatus(partial, 'darwin', EV_DIR), 'outdated');
});

test('windows hook commands are recognised through base64', () => {
  const dir = 'C:\\u\\.claude\\claude-terminal-events';
  const win = hooks.addHooks({}, 'win32', dir);
  assert.strictEqual(hooks.hooksStatus(win, 'win32', dir), 'current');
  assert.ok(Object.values(win.hooks).every((gs) => gs[0].hooks[0].async === true), 'PowerShell hooks never block Claude');
  const blocking = JSON.parse(JSON.stringify(win));
  for (const gs of Object.values(blocking.hooks)) delete gs[0].hooks[0].async;
  assert.strictEqual(hooks.hooksStatus(blocking, 'win32', dir), 'outdated', 'older blocking installs get updated');
  assert.ok(!('async' in hooks.addHooks({}, 'darwin').hooks.Stop[0].hooks[0]), 'the fast shell hook stays in order');
  assert.deepStrictEqual(hooks.removeHooks(win), {});
});

test('windows with Git Bash gets the shell hook, rooted at USERPROFILE; each machine is offered its own form', () => {
  const bash = { gitBash: true };
  const fast = hooks.addHooks({}, 'win32', bash);
  const cmd = fast.hooks.Stop[0].hooks[0].command;
  assert.ok(cmd.startsWith('d="${USERPROFILE:-$HOME}/.claude/claude-terminal-events"'), 'not Git Bash $HOME, which may differ');
  assert.ok(!/\$\((date|od)\b/.test(cmd) && cmd.includes('$RANDOM') && cmd.includes('${EPOCHREALTIME/[.,]/}'), 'bash builtins instead of forks');
  assert.match(cmd, /\(\( RANDOM % 32 \)\) \|\| find "\$d" -type f -mmin \+60 -delete/, 'cleans up after itself now and then, even with the extension disabled');
  assert.ok(!hooks.hookCommand('linux').includes('RANDOM'), 'macOS/Linux keep the POSIX form');
  assert.ok(Object.values(fast.hooks).every((gs) => gs[0].hooks[0].async === true));
  assert.strictEqual(hooks.hooksStatus(fast, 'win32', bash), 'current');
  assert.strictEqual(hooks.hooksStatus(fast, 'win32', {}), 'outdated', 'synced to a machine without Git Bash');
  const ps = hooks.addHooks({}, 'win32', {});
  assert.strictEqual(hooks.hooksStatus(ps, 'win32', bash), 'outdated', 'PowerShell install is upgraded once Git Bash is found');
  assert.strictEqual(hooks.hooksStatus(hooks.addHooks(ps, 'win32', bash), 'win32', bash), 'current');
  assert.deepStrictEqual(hooks.removeHooks(fast), {});
});

test('Git Bash is found only where Claude Code would look (explicit path, or beside git), never guessed', () => {
  const files = new Set(['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\bin\\bash.exe', 'D:\\gb\\bash.exe']);
  const exists = (p) => files.has(p);
  const PATH = 'C:\\Windows\\System32;"C:\\Program Files\\Git\\cmd\\";C:\\x';
  assert.strictEqual(hooks.findGitBash({ env: { Path: PATH }, exists }), 'C:\\Program Files\\Git\\bin\\bash.exe');
  assert.strictEqual(hooks.findGitBash({ env: { PATH: 'C:\\Windows' }, exists }), '');
  assert.strictEqual(hooks.findGitBash({ env: { PATH, CLAUDE_CODE_GIT_BASH_PATH: 'D:\\gb\\bash.exe' }, exists }), 'D:\\gb\\bash.exe');
  assert.strictEqual(hooks.findGitBash({ env: { PATH }, settingsEnv: { CLAUDE_CODE_GIT_BASH_PATH: 'D:\\missing.exe' }, exists }), '',
    'an explicit path that does not exist wins (Claude would fail on it too): stay on PowerShell');
  assert.strictEqual(hooks.findGitBash({ env: { PATH: 'C:\\tools' }, exists: (p) => p === 'C:\\tools\\git.exe' }), '', 'git without bash beside it');
});

test('Windows fast launch runs Claude before the default shell, which stays the root or follows cmd; falls back whenever cmd could get it wrong', () => {
  const files = new Set(['d:\\node\\claude.cmd', 'c:\\bin\\my-claude.exe']); // compared lower-case, as Windows does
  const env = { Path: 'C:\\Windows;D:\\node', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const CMD = 'C:\\WINDOWS\\system32\\cmd.exe';
  const o = (line, extra = {}) => util.fastLaunchSpec({ line, shell: PWSH, comspec: CMD, env, exists: (p) => files.has(p.toLowerCase()), ...extra });
  // PowerShell is the root (nothing running once Claude exits), skips its profile until then, runs Claude through cmd.
  const ps = o('claude --resume abc-123');
  assert.strictEqual(ps.shellPath, PWSH);
  assert.ok(ps.shellArgs.startsWith(`-NoLogo -NoProfile -NoExit -Command "try { & '${CMD}' /d /s /c 'claude --resume abc-123' } finally { foreach ($ctProfile in $PROFILE.AllUsersAllHosts, `), ps.shellArgs);
  assert.ok(ps.shellArgs.endsWith('Remove-Variable ctProfile -ErrorAction Ignore }"'), ps.shellArgs);
  assert.strictEqual(o('claude', { shell: 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }).shellPath, 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  for (const bad of ["claude --name it's", 'claude $x', 'claude `x']) assert.strictEqual(o(bad), null, `${bad}: inside PowerShell single quotes`);
  // cmd stays open as itself.
  assert.deepStrictEqual(o('claude', { shell: CMD }), { shellPath: CMD, shellArgs: '/s /k "claude"' });
  // Git Bash (and any other shell) follows cmd: a lone bash child is ignored by VS Code, so it must not be the root.
  assert.deepStrictEqual(o('claude', { shell: 'C:\\Program Files\\Git\\bin\\bash.exe' }), {
    shellPath: CMD,
    shellArgs: '/d /s /c "claude & "C:\\Program Files\\Git\\bin\\bash.exe" --login -i"',
  });
  assert.deepStrictEqual(o("claude --name it's", { shell: 'C:\\tools\\nu.exe' }), { shellPath: CMD, shellArgs: '/d /s /c "claude --name it\'s & "C:\\tools\\nu.exe""' });
  assert.ok(o('C:\\bin\\my-claude --model opus'), 'an absolute path to a program');
  assert.strictEqual(o('cc'), null, 'not on PATH: maybe a PowerShell alias or function');
  for (const bad of ['claude & calc', 'claude --x "a b"', 'claude %USERPROFILE%', 'claude | more', 'claude ^x', 'claude (x)']) assert.strictEqual(o(bad), null, bad);
  assert.strictEqual(o('claude', { shell: '' }), null, 'no default shell known');
  assert.strictEqual(o('claude', { cwd: '\\\\wsl$\\Ubuntu\\home\\me' }), null, 'cmd cannot start in a UNC folder');
  assert.ok(o('claude', { cwd: 'E:\\proj' }));
});

test('Git Bash without fast launch starts the real bash, so a running Claude counts as running', () => {
  const g = (shell, exists = () => true, env = {}) => util.gitBashSpec({ shell, env, exists });
  const GIT = 'C:\\Program Files\\Git\\bin\\bash.exe';
  assert.deepStrictEqual(g(GIT), {
    shellPath: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    shellArgs: ['--login'],
    env: { MSYSTEM: 'UCRT64', CHERE_INVOKING: '1' },
  });
  const mingwOnly = (p) => !/ucrt64/i.test(p); // older installs: git lives in mingw64
  assert.strictEqual(g(GIT, mingwOnly).env.MSYSTEM, 'MINGW64');
  assert.strictEqual(g(GIT, () => true, { MSYSTEM: 'CLANG64' }).env.MSYSTEM, 'CLANG64', 'an MSYSTEM already set wins');
  assert.strictEqual(g(GIT, (p) => p.endsWith('usr\\bin\\bash.exe')), null, 'no git environment found: leave it to VS Code');
  assert.strictEqual(g('C:\\WINDOWS\\System32\\bash.exe', () => false), null, 'WSL bash');
  assert.strictEqual(g('C:\\Program Files\\Git\\usr\\bin\\bash.exe'), null, 'already the real bash');
  assert.strictEqual(g('C:\\Program Files\\PowerShell\\7\\pwsh.exe'), null);
  assert.strictEqual(g(undefined), null);
});

test('malformed hooks sections do not crash', () => {
  assert.strictEqual(hooks.hooksStatus({ hooks: { Stop: 'nope', X: [null] } }, 'darwin', EV_DIR), 'none');
  assert.doesNotThrow(() => hooks.removeHooks({ hooks: { Stop: 'nope' } }));
});

test('tool hooks are matcher-scoped to the tools that wait for you; 2.x installs are outdated', () => {
  const s = hooks.addHooks({}, 'darwin');
  assert.deepStrictEqual(s.hooks.PreToolUse.map((g) => g.matcher), ['AskUserQuestion|ExitPlanMode']);
  assert.deepStrictEqual(s.hooks.PostToolUse.map((g) => g.matcher), ['AskUserQuestion|ExitPlanMode']);
  assert.strictEqual(s.hooks.Stop[0].matcher, undefined);
  const widened = JSON.parse(JSON.stringify(s));
  widened.hooks.PreToolUse[0].matcher = '*';
  assert.strictEqual(hooks.hooksStatus(widened, 'darwin'), 'outdated', 'a hook on every tool call would be far too costly');
  const v2 = JSON.parse(JSON.stringify(s));
  delete v2.hooks.PreToolUse;
  delete v2.hooks.PostToolUse;
  assert.strictEqual(hooks.hooksStatus(v2, 'darwin'), 'outdated');
  assert.strictEqual(hooks.hooksStatus(hooks.addHooks(v2, 'darwin'), 'darwin'), 'current');
});

/** A POSIX sh to run the macOS/Linux hook with: /bin/sh, or Git for Windows' sh on Windows. */
const SH = ['/bin/sh', 'C:\\Program Files\\Git\\bin\\sh.exe'].find((b) => fs.existsSync(b));
test('posix hook writes one complete file per event, even under concurrency', { skip: !SH && 'no POSIX sh' }, async () => {
  const { exec } = require('child_process');
  const home = path.join(tmp, 'hookhome');
  const dir = path.join(home, '.claude', 'claude-terminal-events');
  fs.mkdirSync(dir, { recursive: true });
  const stale = path.join(dir, 'stale.json');
  fs.writeFileSync(stale, '{}');
  fs.utimesSync(stale, new Date(Date.now() - 3 * 3600e3), new Date(Date.now() - 3 * 3600e3));
  const cmd = hooks.hookCommand('linux');
  assert.ok(!cmd.includes(os.homedir()), 'home-relative, portable across machines');
  const run = (input, tid) => new Promise((resolve, reject) => {
    const p = exec(cmd, { env: { ...process.env, HOME: home, CLAUDE_TERMINAL_ID: tid }, shell: SH }, (e) => (e ? reject(e) : resolve()));
    p.stdin.end(input);
  });
  const big = 'x'.repeat(200 * 1024); // larger than a pipe buffer
  await Promise.all(Array.from({ length: 24 }, (_, i) =>
    run(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: `S${i}`, prompt: i % 4 === 0 ? big : `p\n"${i}"` }), `ct-${i}`)));
  const files = fs.readdirSync(dir);
  assert.ok(!files.includes('stale.json'), 'hook garbage-collects files older than an hour');
  assert.strictEqual(files.filter((f) => f.endsWith('.json')).length, 24);
  assert.ok(!files.some((f) => f.endsWith('.tmp')));
  const events = files.map((f) => hooks.parseHookLine(fs.readFileSync(path.join(dir, f), 'utf-8')));
  assert.ok(events.every(Boolean), 'every file parses');
  assert.deepStrictEqual(new Set(events.map((e) => e.tid)).size, 24);
  const e3 = events.find((e) => e.event.session_id === 'S3');
  assert.strictEqual(e3.tid, 'ct-3');
  assert.strictEqual(e3.event.prompt, 'p\n"3"', 'escaped newlines inside JSON strings survive');
  assert.strictEqual(hooks.parseHookLine('not json'), null);
});

const BASH = ['/bin/bash', 'C:\\Program Files\\Git\\bin\\bash.exe'].find((b) => fs.existsSync(b));
test('Windows Git Bash hook: one complete file per event under USERPROFILE, unique names, under concurrency', { skip: !BASH && 'no bash' }, async () => {
  const { execFile } = require('child_process');
  const home = fs.mkdtempSync(path.join(tmp, 'gbhome-'));
  const dir = path.join(home, '.claude', 'claude-terminal-events');
  const cmd = hooks.hookCommand('win32', { gitBash: true });
  const run = (input, tid) => new Promise((resolve, reject) => {
    const p = execFile(BASH, ['-c', cmd], { env: { ...process.env, USERPROFILE: home, HOME: path.join(home, 'elsewhere'), CLAUDE_TERMINAL_ID: tid } }, (e) => (e ? reject(e) : resolve()));
    p.stdin.end(input);
  });
  const big = '中文 '.repeat(40 * 1024); // larger than a pipe buffer, multi-byte
  await Promise.all(Array.from({ length: 16 }, (_, i) =>
    run(JSON.stringify({ hook_event_name: 'Stop', session_id: `S${i}`, last_assistant_message: i % 4 === 0 ? big : `p\n"${i}"` }) + '\r\n', `ct-${i}`)));
  const files = fs.readdirSync(dir);
  assert.strictEqual(files.filter((f) => f.endsWith('.json')).length, 16, 'none lost to a repeated name');
  assert.ok(!files.some((f) => f.endsWith('.tmp')));
  const events = files.map((f) => hooks.parseHookLine(fs.readFileSync(path.join(dir, f), 'utf-8').trim()));
  assert.strictEqual(new Set(events.map((e) => e.tid)).size, 16);
  assert.strictEqual(events.find((e) => e.event.session_id === 'S0').event.last_assistant_message, big);
  assert.strictEqual(events.find((e) => e.event.session_id === 'S3').event.last_assistant_message, 'p\n"3"');
});

// ── settings file ──
test('atomic JSON update keeps other keys, backs up, and survives concurrent edits', () => {
  const f = path.join(tmp, 'cfg', 'settings.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ env: { A: 1 } }));
  let raced = false;
  const { backup } = jsonFile.updateJsonFileAtomic(f, (d) => ({ ...d, hooks: { x: 1 } }), {
    beforeWrite: () => { if (!raced) { raced = true; fs.writeFileSync(f, JSON.stringify({ env: { A: 1 }, model: 'opus' })); } },
  });
  const now = JSON.parse(fs.readFileSync(f, 'utf-8'));
  assert.deepStrictEqual(now, { env: { A: 1 }, model: 'opus', hooks: { x: 1 } }, 'concurrent edit preserved');
  assert.ok(backup && fs.existsSync(backup));
  assert.ok(!fs.readdirSync(path.dirname(f)).some((n) => n.includes('.tmp-')));
});

test('atomic JSON update refuses to overwrite an unparseable file', () => {
  const f = path.join(tmp, 'cfg2', 'settings.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{ broken');
  assert.throws(() => jsonFile.updateJsonFileAtomic(f, (d) => d), /Cannot parse/);
  assert.strictEqual(fs.readFileSync(f, 'utf-8'), '{ broken');
});

test('backups are pruned', () => {
  const f = path.join(tmp, 'cfg3', 'settings.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{}');
  for (let i = 0; i < 6; i++) jsonFile.updateJsonFileAtomic(f, (d) => ({ ...d, n: i }), { keepBackups: 2 });
  assert.ok(fs.readdirSync(path.dirname(f)).filter((n) => n.endsWith('.bak')).length <= 2);
});

// ── usage ──
const usageLine = (id, t, model = 'claude-sonnet-4-5', u = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 }) =>
  JSON.stringify({ type: 'assistant', timestamp: t, message: { id, model, usage: u } });

test('usage dedupes streamed messages and filters by day', () => {
  const since = Date.parse('2026-01-01T00:00:00Z');
  const text = [usageLine('m1', '2026-01-01T01:00:00Z'), usageLine('m1', '2026-01-01T01:00:01Z'), usageLine('m2', '2025-12-31T23:00:00Z'), usageLine('m3', '2026-01-01T02:00:00Z', 'au.anthropic.claude-opus-4-5-v1:0')].join('\n');
  const t = usage.usageFromText(text, since);
  assert.strictEqual(t.output, 200);
  assert.strictEqual(t.cacheRead, 2000);
  assert.ok(t.byModel['claude-opus-4-5']);
  const expected = (10 * 3 + 100 * 15 + 1000 * 0.3) / 1e6 + (10 * 5 + 100 * 25 + 1000 * 0.5) / 1e6;
  assert.ok(Math.abs(t.cost - expected) < 1e-9);
});

test('unknown models are not priced; custom pricing applies; 1h cache costs 2x', () => {
  const since = 0;
  const unknown = usage.usageFromText(usageLine('a', '2026-01-01T01:00:00Z', 'gpt-9'), since);
  assert.strictEqual(unknown.cost, 0);
  assert.strictEqual(unknown.unpricedTokens, 1110);
  const custom = usage.usageFromText(usageLine('a', '2026-01-01T01:00:00Z', 'gpt-9'), since, { 'gpt-9': { input: 1, output: 2 } });
  assert.ok(custom.cost > 0 && custom.unpricedTokens === 0);
  const u = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1e6, cache_creation: { ephemeral_1h_input_tokens: 1e6 } };
  assert.strictEqual(usage.usageFromText(usageLine('a', '2026-01-01T01:00:00Z', 'claude-sonnet-4', u), since).cost, 6);
});

test("Claude Code's synthetic placeholder messages are not a model", () => {
  const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const t = usage.usageFromText([usageLine('s1', '2026-01-01T01:00:00Z', '<synthetic>', zero), usageLine('m1', '2026-01-01T01:00:01Z')].join('\n'), 0);
  assert.deepStrictEqual(Object.keys(t.byModel), ['claude-sonnet-4-5']);
  assert.strictEqual(t.unpricedTokens, 0);
});

test('pricing families', () => {
  assert.strictEqual(usage.pricing('claude-3-haiku-20240307').input, 0.25);
  assert.strictEqual(usage.pricing('claude-3-5-haiku-20241022').input, 0.8);
  assert.strictEqual(usage.pricing('claude-opus-4-1').output, 75);
  assert.strictEqual(usage.pricing('au.anthropic.claude-opus-4-8').output, 25);
  assert.strictEqual(usage.pricing('claude-haiku-4-5').input, 1);
  assert.strictEqual(usage.pricing('mystery'), null);
});

test('usage tracker reads incrementally, counts subagents and teammates once, and resets at midnight', async () => {
  const root = path.join(tmp, 'projects');
  const dir = path.join(root, '-p');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 's.jsonl');
  const day = new Date(2030, 0, 2, 12);
  const ts = (h) => new Date(2030, 0, 2, h).toISOString();
  fs.writeFileSync(f, usageLine('m1', ts(1)) + '\n');
  const touch = () => fs.utimesSync(f, day, day);
  touch();
  const tr = new usage.UsageTracker(root);
  assert.strictEqual((await tr.compute(day)).output, 100);
  fs.appendFileSync(f, usageLine('m2', ts(2)) + '\n' + usageLine('m3', ts(3)).slice(0, 20)); // partial trailing line
  touch();
  assert.strictEqual((await tr.compute(day)).output, 200);
  fs.appendFileSync(f, usageLine('m3', ts(3)).slice(20) + '\n');
  touch();
  assert.strictEqual((await tr.compute(day)).output, 300);
  // Subagents and team mode teammates write below the session's folder; their usage was missing until 12.0.23.
  const sub = path.join(dir, 's', 'subagents');
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text + '\n'); fs.utimesSync(file, day, day); };
  put(path.join(sub, 'agent-a1.jsonl'), usageLine('a1', ts(4)) + '\n' + usageLine('m3', ts(3))); // a fork repeats its parent's message
  put(path.join(sub, 'agent-areviewer-2.jsonl'), usageLine('t1', ts(4)));
  put(path.join(sub, 'workflows', 'wf_1', 'agent-a3.jsonl'), usageLine('w1', ts(4)));
  put(path.join(dir, 's', 'tool-results', 'copy.jsonl'), usageLine('x1', ts(4)));
  assert.strictEqual((await tr.compute(day)).output, 600);
  assert.strictEqual(Math.round(tr.tally.spending({ sonnet: { input: 0, output: 1e6 } })(Date.parse(ts(3)), /claude/)), 400, 'dollars since a time');
  fs.utimesSync(f, new Date(2030, 0, 3, 1), new Date(2030, 0, 3, 1));
  assert.strictEqual((await tr.compute(new Date(2030, 0, 3, 9))).output, 0, 'new day starts at zero');
});

test('notify-send cannot be fed options through the message', () => {
  const c = desktopNotify.notifyCommand('linux', { title: '-t', body: '--icon=/etc/passwd' });
  assert.match(c, /notify-send -a 'Claude Terminal' -- '-t' '--icon=\/etc\/passwd'/);
});

test('cross-window claims: exactly one winner', () => {
  const claims = require('../src/claims');
  const dir = path.join(tmp, 'claims');
  assert.strictEqual(claims.claim(dir, 'k1'), true);
  assert.strictEqual(claims.claim(dir, 'k1'), false);
  assert.strictEqual(claims.claim(dir, 'k2'), true);
  assert.strictEqual(claims.claim(dir, 'k1', Date.now() + claims.TTL_MS + 1000), true, 'stale claims expire');
  // A directory under a regular file can't be created on any OS (on Windows, /dev/null/... is an
  // ordinary path that a first run would create, and every later run would then find claimed).
  const file = path.join(tmp, 'claims-not-a-dir');
  fs.writeFileSync(file, '');
  assert.strictEqual(claims.claim(path.join(file, 'nope'), 'k'), true, 'I/O errors never silence alerts');
  assert.strictEqual(claims.claim(path.join(file, 'nope'), 'k'), true, 'and keep not silencing them');
});

test('atomic update writes through symlinks', () => {
  const real = path.join(tmp, 'dot', 'settings.json');
  const link = path.join(tmp, 'dotlink', 'settings.json');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.writeFileSync(real, '{"a":1}');
  fs.symlinkSync(real, link);
  jsonFile.updateJsonFileAtomic(link, (d) => ({ ...d, b: 2 }));
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'link preserved');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(real, 'utf-8')), { a: 1, b: 2 });
});

test('uninstall cleanup removes only our hooks and files', () => {
  const { cleanup } = require('../src/uninstall');
  const home = path.join(tmp, 'uninst');
  const cdir = path.join(home, '.claude');
  fs.mkdirSync(path.join(cdir, 'claude-terminal-events'), { recursive: true });
  const user = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say hi' }] }] } };
  fs.writeFileSync(path.join(cdir, 'settings.json'), JSON.stringify(hooks.addHooks(user, process.platform)));
  fs.writeFileSync(path.join(cdir, 'settings.json.claude-terminal-2026-01-01T00-00-00-000Z.bak'), '{}');
  fs.writeFileSync(path.join(cdir, 'settings.json.mine.bak'), '{}');
  cleanup(home);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(cdir, 'settings.json'), 'utf-8')), user);
  assert.ok(!fs.existsSync(path.join(cdir, 'claude-terminal-events')));
  assert.deepStrictEqual(fs.readdirSync(cdir).filter((n) => n.endsWith('.bak')), ['settings.json.mine.bak'], 'our backups go, including the one uninstall itself took; others stay');
});

// ── live pricing snapshot ──
const pricing = require('../src/pricing');
const SNAPSHOT = {
  'claude-opus-5-5': { litellm_provider: 'anthropic', input_cost_per_token: 4e-6, output_cost_per_token: 2e-5, cache_creation_input_token_cost: 5e-6, cache_creation_input_token_cost_above_1hr: 8e-6, cache_read_input_token_cost: 2e-7 },
  'claude-opus-5': { litellm_provider: 'anthropic', input_cost_per_token: 5e-6, output_cost_per_token: 2.5e-5 },
  'us.anthropic.claude-opus-5-5-v1:0': { litellm_provider: 'bedrock_converse', input_cost_per_token: 4.4e-6, output_cost_per_token: 2.2e-5 },
  'claude-sonnet-4-5': { litellm_provider: 'anthropic', input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, input_cost_per_token_above_200k_tokens: 6e-6, output_cost_per_token_above_200k_tokens: 2.25e-5 },
  'gpt-5': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1e-7 },
  'text-embedding-3-large': { litellm_provider: 'openai', mode: 'embedding', input_cost_per_token: 1.3e-7, output_cost_per_token: 0 },
  'deepseek-v4-pro': { litellm_provider: 'deepseek', mode: 'chat', input_cost_per_token: 1.32e-6, output_cost_per_token: 3.96e-6 },
  'deepseek/deepseek-v4-pro': { litellm_provider: 'deepseek', mode: 'chat', input_cost_per_token: 0, output_cost_per_token: 0 },
  'gemini/gemini-3-pro': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 2e-6, output_cost_per_token: 1.2e-5 },
  'dashscope/qwen-max': { litellm_provider: 'dashscope', mode: 'chat', input_cost_per_token: 1.6e-6, output_cost_per_token: 6.4e-6 },
  // resellers, gateways and clouds — never official, even for a vendor's own reseller listings
  'dashscope/deepseek-v4-flash': { litellm_provider: 'dashscope', mode: 'chat', input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
  'mistral/glm-5-2': { litellm_provider: 'mistral', mode: 'chat', input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
  'novita/zai-org/glm-5.3': { litellm_provider: 'novita', mode: 'chat', input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
  'openrouter/anthropic/claude-haiku-9': { litellm_provider: 'openrouter', mode: 'chat', input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
  'azure/gpt-6': { litellm_provider: 'azure', mode: 'chat', input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
  'claude-broken': { litellm_provider: 'anthropic' },
};
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

test('price snapshot: only official vendor prices for the vendor\'s own models, per MTok', () => {
  const t = pricing.tableFromSnapshot(SNAPSHOT);
  assert.deepStrictEqual(Object.keys(t).sort(), ['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-4-5', 'deepseek-v4-pro', 'gemini-3-pro', 'gpt-5', 'qwen-max']);
  close(t['claude-opus-5-5'].input, 4); // not Bedrock's 4.4
  close(t['claude-opus-5-5'].output, 20);
  close(t['claude-opus-5-5'].cacheRead, 0.2); // taken from the snapshot, not derived
  close(t['claude-opus-5-5'].cacheWrite1h, 8);
  close(t['claude-opus-5'].cacheWrite5m, 6.25); // Claude without cache prices: Anthropic's multipliers
  close(t['claude-opus-5'].cacheRead, 0.5);
  close(t['claude-sonnet-4-5'].long.input, 6);
  close(t['deepseek-v4-pro'].input, 1.32); // the plain key wins over a stale `deepseek/…` duplicate
  close(t['gpt-5'].cacheRead, 0.1); // vendor's own cache price
  close(t['gpt-5'].cacheWrite5m, 1); // no published cache-write price → plain input, no Anthropic multiplier
  close(t['gemini-3-pro'].cacheRead, 2); // no published discount → plain input
  assert.strictEqual(pricing.lookup(t, 'deepseek-v4-flash'), null, 'only resold elsewhere → not priced');
  assert.strictEqual(pricing.lookup(t, 'glm-5.3'), null);
  close(usage.resolvePrice('openrouter/deepseek/deepseek-v4-pro', {}, t).input, 1.32); // gateway id → maker's price
});

test('price lookup: normalised ids, dated snapshots, no fall-through to a different model', () => {
  const t = pricing.tableFromSnapshot(SNAPSHOT);
  assert.notStrictEqual(pricing.normalizeModel('deepseek-v3'), pricing.normalizeModel('deepseek-v2'), 'only Bedrock -vN:M is a version suffix');
  for (const id of ['claude-opus-5-5', 'claude-opus-5-5-20270101', 'claude-opus-5-5[1m]', 'eu.anthropic.claude-opus-5-5-v1:0', 'anthropic/claude-opus-5-5', 'claude-opus-5-5@20270101']) {
    assert.strictEqual(pricing.lookup(t, id), t['claude-opus-5-5'], id);
  }
  assert.strictEqual(pricing.lookup(t, 'claude-opus-5-6'), null, 'a newer model is not priced as an older one');
  assert.strictEqual(pricing.lookup(t, 'claude-opus-5-5-fast'), null);
  assert.strictEqual(pricing.lookup(null, 'claude-opus-5-5'), null);
});

test('cost uses custom > snapshot > built-in prices, and long-context rates above 200k', () => {
  const t = pricing.tableFromSnapshot(SNAPSHOT);
  const u = { input_tokens: 1e6, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  close(usage.usageFromText(usageLine('a', '2026-01-01T01:00:00Z', 'claude-opus-5-5', u), 0, {}, t).cost, 4);
  close(usage.usageFromText(usageLine('a', '2026-01-01T01:00:00Z', 'claude-opus-5-5', u), 0, {}, null).cost, 4, 'built-in table without a snapshot');
  close(usage.usageFromText(usageLine('a', '2026-01-01T01:00:00Z', 'claude-opus-5-5', u), 0, { 'opus-5-5': { input: 1, output: 1 } }, t).cost, 1);
  close(usage.usageFromText(usageLine('a', '2026-01-01T01:00:00Z', 'claude-haiku-4-5', u), 0, {}, t).cost, 1, 'unknown to the snapshot → built-in');
  const small = { input_tokens: 100000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  close(usage.usageFromText(usageLine('a', '2026-01-01T01:00:00Z', 'claude-sonnet-4-5', small), 0, {}, t).cost, 0.3);
  const big = { input_tokens: 10000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 250000 };
  close(usage.usageFromText(usageLine('a', '2026-01-01T01:00:00Z', 'claude-sonnet-4-5', big), 0, {}, t).cost, (10000 * 6 + 250000 * 7.5) / 1e6);
});

test('price book: caches downloads, refreshes daily, keeps the old table on failure', async () => {
  const file = path.join(tmp, 'prices', 'prices.json');
  let now = 1e12;
  let calls = 0;
  let fail = false;
  const deps = { now: () => now, download: async () => { calls++; if (fail) throw new Error('offline'); return JSON.stringify(SNAPSHOT); } };
  const a = new pricing.PriceBook(file, deps);
  assert.strictEqual(a.table, null);
  assert.strictEqual(await a.refresh('u'), true);
  assert.strictEqual(await a.refresh('u'), false, 'fresh table is not downloaded again');
  assert.strictEqual(calls, 1);
  const b = new pricing.PriceBook(file, deps);
  close(b.table['claude-opus-5-5'].input, 4, 'loaded from the disk cache');
  assert.strictEqual(await b.refresh('u'), false);
  now += pricing.REFRESH_MS + 1;
  fail = true;
  assert.strictEqual(await b.refresh('u'), false);
  assert.strictEqual(b.lastError, 'offline');
  assert.ok(b.table['claude-opus-5-5'], 'stale table kept');
  assert.strictEqual(await b.refresh('u'), false);
  assert.strictEqual(calls, 2, 'failed downloads are retried hourly, not on every update');
  fail = false;
  assert.strictEqual(await b.refresh('other-url'), false, 'still inside the retry window');
  now += 3600e3 + 1;
  assert.strictEqual(await b.refresh('u'), true);
  // Anthropic's page is ahead of the snapshot when a model is new, and wins over it.
  const row = (name, ...usd) => `| Claude ${name} | ${usd.map((x) => `$${x} / MTok`).join(' | ')} |`;
  const page = [row('Opus 5.6 ([new](https://x))', 4, 5, 8, '0.20<sup>2</sup>', 20), row('Opus 5.5', 3, 4, 6, '0.15', 15), '| Claude Opus 5.6 | $8 / MTok | $40 / MTok |'].join('\n').replaceAll('<sup>2</sup> / MTok', ' / MTok<sup>2</sup>');
  const c = new pricing.PriceBook(file, { now: () => now, download: async (url) => (url === pricing.CLAUDE_URL ? page : JSON.stringify(SNAPSHOT)) });
  assert.strictEqual(await c.refreshClaude(), true);
  assert.strictEqual(await c.refreshClaude(), false, 'not asked again at once');
  now += pricing.REFRESH_MS + 1;
  await c.refresh('u');
  const d = new pricing.PriceBook(file, deps);
  assert.deepStrictEqual(d.table['claude-opus-5-6'], { input: 4, output: 20, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2 });
  assert.deepStrictEqual([d.table['claude-opus-5-5'].input, d.table['gpt-5'].input], [3, c.table['gpt-5'].input], 'a new snapshot does not undo the page');
  const empty = new pricing.PriceBook(path.join(tmp, 'prices', 'x.json'), { now: () => now, download: async () => '{"gpt-5": {}}' });
  assert.strictEqual(await empty.refresh('u'), false, 'a snapshot without Claude models is rejected');
});

// ── hook events (the only alert source) ──
const reduceAll = (events, t0 = 1000) => {
  const turn = {};
  return events.map((ev, i) => hookEvents.reduce(turn, ev, t0 + i * 1000));
};
const note = (status = '') => `<task-notification>\n<task-id>m1</task-id>\n${status ? `<status>${status}</status>\n` : ''}<summary>Monitor event: "probe"</summary>\n</task-notification>`;
const UP = (prompt) => ({ hook_event_name: 'UserPromptSubmit', prompt });
const STOP = (extra = {}) => ({ hook_event_name: 'Stop', last_assistant_message: 'Done.\nAll tests pass.', ...extra });
const RUNNING = [{ id: 'm1', type: 'monitor', status: 'running' }];

test('a turn you started ends with a done alert: message from the Stop payload, duration from the prompt', () => {
  const [up, stop] = reduceAll([UP('refactor auth'), STOP()]);
  assert.deepStrictEqual(up, { status: 'running', ack: true, title: 'refactor auth' });
  assert.deepStrictEqual(stop, { status: 'done', ack: true, alert: { kind: 'done', message: 'Done. All tests pass.', durationMs: 1000 } });
  assert.deepStrictEqual(hookEvents.reduce({}, STOP({ stop_hook_active: true }), 0), {}, 'a Stop hook continuing the turn is not a finish');
});

test('background task turns are held while tasks run; your own turns always alert', () => {
  const fx = reduceAll([UP('run the probe'), STOP({ background_tasks: RUNNING }), UP(note()), STOP({ background_tasks: RUNNING })]);
  assert.strictEqual(fx[1].alert.kind, 'done', 'started by you → alert even with tasks running');
  assert.strictEqual(fx[2].title, undefined, 'notifications are not titles');
  assert.ok(!fx[3].alert && fx[3].hold, 'automatic turn with running tasks → hold');
  assert.strictEqual(fx[3].hold.running, 1);
  assert.strictEqual(fx[3].hold.durationMs, 3000, 'duration counts from your last prompt');
  const later = reduceAll([UP('quick fix'), STOP(), UP(note()), STOP({ background_tasks: RUNNING })]);
  assert.strictEqual(later[3].hold.durationMs, 1000, 'a finished human turn no longer anchors the duration');
  const finished = reduceAll([UP(note('completed')), STOP({ background_tasks: [] })]);
  assert.strictEqual(finished[1].alert.kind, 'done', 'no task left → a real finish');
  const mixed = reduceAll([UP(note()), UP('also do X'), STOP({ background_tasks: RUNNING })]);
  assert.strictEqual(mixed[2].alert.kind, 'done', 'a human prompt in the turn makes it a real turn');
  const unseen = hookEvents.reduce({}, STOP({ background_tasks: RUNNING }), 0);
  assert.strictEqual(unseen.alert.kind, 'done', 'a turn whose start we missed alerts normally');
});

test('needs-input events: permission prompts and questions alert; idle reminders do not; answers acknowledge', () => {
  const perm = hookEvents.reduce({}, { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }, 0);
  assert.deepStrictEqual(perm.alert, { kind: 'attention', message: 'Claude needs your permission to use Bash' });
  for (const t of ['idle_prompt', 'auth_success']) assert.deepStrictEqual(hookEvents.reduce({}, { hook_event_name: 'Notification', notification_type: t }, 0), {});
  const [, interrupted, next] = reduceAll([UP('long job'), { hook_event_name: 'Notification', notification_type: 'idle_prompt' }, UP(note()), STOP({ background_tasks: RUNNING })]);
  assert.deepStrictEqual(interrupted, { status: 'idle' }, 'idle reminder closes a turn interrupted without Stop');
  assert.ok(next.status === 'running');
  const plan = reduceAll([UP('plan it'), { hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode' }, { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'x' }, { hook_event_name: 'Notification', notification_type: 'idle_prompt' }]);
  assert.ok(plan[1].alert && !plan[2].alert, 'the plan dialog alerts once');
  assert.deepStrictEqual(plan[3], {}, 'idle reminder on an open dialog keeps the turn');
  const q = hookEvents.reduce({}, { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which DB?' }] } }, 0);
  assert.strictEqual(q.alert.message, 'Question: Which DB?');
  assert.strictEqual(hookEvents.reduce({}, { hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode' }, 0).alert.message, 'Plan ready for review');
  assert.deepStrictEqual(hookEvents.reduce({}, { hook_event_name: 'PreToolUse', tool_name: 'Bash' }, 0), {}, 'ordinary tools never alert');
  assert.deepStrictEqual(hookEvents.reduce({}, { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion' }, 0), { status: 'running', ack: true });
  assert.deepStrictEqual(hookEvents.reduce({}, { hook_event_name: 'SessionStart', source: 'startup' }, 0), { status: 'idle', ack: true });
  assert.deepStrictEqual(hookEvents.reduce({}, { hook_event_name: 'Mystery' }, 0), {});
});

test('a finished turn ends any wait (even when its own alert is skipped); SessionEnd means nothing runs the session', () => {
  const turn = {};
  hookEvents.reduce(turn, UP('deploy'), 0);
  hookEvents.reduce(turn, { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'x' }, 5);
  assert.strictEqual(turn.waiting, 'permission');
  assert.strictEqual(turn.waitingAt, 5, 'when the prompt appeared: an answer shows up as transcript writes after it');
  const stop = hookEvents.reduce(turn, STOP(), 9);
  assert.ok(stop.ack, 'Stop acknowledges the earlier "needs input"');
  assert.strictEqual(turn.waiting, undefined);
  assert.ok(reduceAll([UP(note()), STOP({ background_tasks: RUNNING })])[1].ack, 'a held background turn too');
  const open = {};
  hookEvents.reduce(open, UP('x'), 0);
  assert.deepStrictEqual(hookEvents.reduce(open, { hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }, 1), { status: 'idle', ack: true, ended: true });
  assert.strictEqual(open.turnOpen, false);
  assert.strictEqual(hookEvents.reduce({}, { hook_event_name: 'SessionEnd', reason: 'clear' }, 1).ended, false, '/clear: the terminal goes on with a new session');
});

test('background work outlives the turn: recorded on Stop whatever the alert, cleared when it ends', () => {
  const turn = {};
  const handBack = 'Another Claude session sent a message:\n<agent-message from="a1">\nreport\n</agent-message>';
  const r = (ev, t) => hookEvents.reduce(turn, ev, t);
  const AGENT = [{ id: 'a1', type: 'agent', status: 'running' }];
  assert.strictEqual(r(UP('investigate with a subagent'), 1000).status, 'running');
  const first = r(STOP({ background_tasks: AGENT }), 2000);
  assert.strictEqual(first.status, 'done', 'your own turn still alerts done…');
  assert.deepStrictEqual([turn.bgRunning, turn.bgSince], [1, 2000], '…but Claude is still working in the background');
  r(UP(handBack), 3000);
  const second = r(STOP({ background_tasks: AGENT }), 4000);
  assert.ok(second.hold && !second.alert, 'a subagent hand-back turn is automatic, like a task notification');
  assert.strictEqual(turn.bgSince, 4000);
  r(STOP({ background_tasks: [] }), 5000);
  assert.strictEqual(turn.bgRunning, undefined, 'nothing left running');
  r(STOP({ background_tasks: AGENT }), 6000);
  r({ hook_event_name: 'SessionStart', source: 'compact' }, 7000);
  assert.strictEqual(turn.bgRunning, 1, 'compaction does not stop the work');
  r({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }, 8000);
  assert.strictEqual(turn.bgRunning, undefined, 'Claude exited');
  assert.ok(hookEvents.isAutoPromptText(handBack));
  assert.ok(hookEvents.isAutoPromptText('<agent-message from="x">hi</agent-message>'));
  assert.ok(!hookEvents.isAutoPromptText('what does "Another Claude session sent a message:" mean?'));
});

test('task notification text and background task counting', () => {
  assert.ok(hookEvents.isAutoPromptText(note()));
  assert.ok(!hookEvents.isAutoPromptText('please explain <task-notification>'));
  assert.strictEqual(hookEvents.runningBackgroundTasks({}), 0);
  assert.strictEqual(hookEvents.runningBackgroundTasks({ background_tasks: [] }), 0);
  assert.strictEqual(hookEvents.runningBackgroundTasks({ background_tasks: [{ status: 'running' }, { status: 'completed' }, { status: 'pending' }, null] }), 2);
});

// ── transcript heads (session list only) ──
test('transcript head: title, cwd, branch; notifications, tool results and slash commands handled', async () => {
  const f = write('head.jsonl', [
    { type: 'permission-mode' },
    { ...user(note()), origin: { kind: 'task-notification' } },
    { ...user([{ type: 'tool_result', content: 'x' }]) },
    { ...user('<command-name>/review</command-name><command-args>PR 12</command-args>'), gitBranch: 'main', entrypoint: 'cli' },
    user('second'),
  ]);
  const d = transcriptHead.describe(await transcriptHead.readHead(f));
  assert.strictEqual(d.title, '/review PR 12');
  assert.strictEqual(d.cwd, '/w/proj');
  assert.strictEqual(d.branch, 'main');
  assert.strictEqual(d.sessionId, 'S');
  assert.strictEqual(d.nonInteractive, false);
  const summary = transcriptHead.describe([{ type: 'summary', summary: 'Fix login' }, user('hello')]);
  assert.strictEqual(summary.title, 'Fix login');
  assert.ok(transcriptHead.describe([{ ...user('q'), entrypoint: 'sdk-cli' }]).nonInteractive, 'claude -p / SDK runs');
  assert.deepStrictEqual(await transcriptHead.readHead(path.join(tmp, 'missing.jsonl')), []);
});

test('transcript head reads only the start and drops a cut-off last line', async () => {
  const f = write('big.jsonl', [user('first'), user('x'.repeat(100 * 1024))]);
  const entries = await transcriptHead.readHead(f, 4096);
  assert.strictEqual(entries.length, 1);
  assert.deepStrictEqual(transcriptHead.readHeadSync(f, 4096).length, 1);
});

test('compaction keeps the turn going; a turn whose start was missed does not inherit the last one', () => {
  const turn = {};
  hookEvents.reduce(turn, UP(note()), 1);
  assert.deepStrictEqual(hookEvents.reduce(turn, { hook_event_name: 'SessionStart', source: 'compact' }, 2), { ack: true }, 'no status change mid-turn');
  assert.ok(hookEvents.reduce(turn, STOP({ background_tasks: RUNNING }), 3).hold, 'still the same automatic turn after compaction');
  assert.strictEqual(hookEvents.reduce(turn, STOP({ background_tasks: RUNNING }), 4).alert.kind, 'done', 'next turn (prompt event missed) alerts normally');
  const fresh = {};
  hookEvents.reduce(fresh, UP(note()), 1);
  hookEvents.reduce(fresh, { hook_event_name: 'SessionStart', source: 'clear' }, 2);
  assert.strictEqual(hookEvents.reduce(fresh, STOP({ background_tasks: RUNNING }), 3).alert.kind, 'done', '/clear starts over');
});

// ── hook events directory watcher ──
const { EventsWatcher } = require('../src/host/eventsWatcher');
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
/** The watcher scans on its own (fs.watch + poll); wait for its deliveries instead of racing it. */
const until = async (cond, ms = 6000) => { for (const end = Date.now() + ms; !cond() && Date.now() < end;) await settle(50); };
const eventFile = (dir, name, ev) => fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ tid: 't', event: ev }));

test('events watcher: no replay of old files, in-order delivery, exactly once', async () => {
  const dir = path.join(tmp, 'events-order');
  fs.mkdirSync(dir, { recursive: true });
  eventFile(dir, '0-old', { hook_event_name: 'Stop', session_id: 'OLD' });
  const got = [];
  const w = new EventsWatcher(dir, (tid, ev, key) => got.push([ev.session_id, key]), { error() {} });
  await w.start();
  // Written in one go (no event-loop turn in between), so the watcher sees both in the same scan.
  eventFile(dir, '2-b', { hook_event_name: 'Stop', session_id: 'B' });
  eventFile(dir, '1-a', { hook_event_name: 'UserPromptSubmit', session_id: 'A' });
  const past = new Date(Date.now() - 5000);
  fs.utimesSync(path.join(dir, '1-a.json'), past, past); // older mtime → delivered first, whatever the name
  fs.writeFileSync(path.join(dir, '3-c.json.tmp'), 'partial'); // not renamed yet → ignored
  await until(() => got.length >= 2);
  await w.scan();
  await settle(200);
  w.stop();
  assert.deepStrictEqual(got, [['A', '1-a.json'], ['B', '2-b.json']]);
});

test('events watcher: an unreadable file is retried, not dropped', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = path.join(tmp, 'events-retry');
  fs.mkdirSync(dir, { recursive: true });
  const got = [];
  const w = new EventsWatcher(dir, (tid, ev) => got.push(ev.session_id), { error() {} });
  await w.start();
  eventFile(dir, '1-locked', { hook_event_name: 'Stop', session_id: 'L' });
  fs.chmodSync(path.join(dir, '1-locked.json'), 0o000);
  await w.scan();
  await settle(300);
  assert.deepStrictEqual(got, [], 'not readable yet');
  fs.chmodSync(path.join(dir, '1-locked.json'), 0o644);
  await until(() => got.length >= 1);
  await settle(200);
  w.stop();
  assert.deepStrictEqual(got, ['L'], 'delivered once readable, exactly once');
});

test('events watcher: stop/start while starting leaves exactly one watcher', async () => {
  const dir = path.join(tmp, 'events-race');
  const w = new EventsWatcher(dir, () => {}, { error() {} });
  const first = w.start();
  w.stop();
  const second = w.start();
  await Promise.all([first, second]);
  assert.strictEqual(w.timers.length, 2, 'one poll + one gc interval, not two of each');
  w.stop();
  assert.strictEqual(w.timers.length, 0);
  await settle();
});

// ── plan limits ──
const limits = require('../src/core/limits');
const apiSpend = require('../src/core/apiSpend');
const OAT = (n) => `sk-ant-oat01-${String(n).repeat(20)}`;
// The header set a real check returned (values from an actual response).
const REAL_HEADERS = {
  'anthropic-organization-id': '67d258c9-0000',
  'anthropic-ratelimit-unified-5h-reset': '1796032800',
  'anthropic-ratelimit-unified-5h-status': 'allowed',
  'anthropic-ratelimit-unified-5h-utilization': '0.86',
  'anthropic-ratelimit-unified-7d-reset': '1796418000',
  'anthropic-ratelimit-unified-7d-status': 'allowed',
  'anthropic-ratelimit-unified-7d-utilization': '0.31',
  'anthropic-ratelimit-unified-fallback': 'available',
  'anthropic-ratelimit-unified-fallback-percentage': '0.5',
  'anthropic-ratelimit-unified-overage-disabled-reason': 'org_level_disabled',
  'anthropic-ratelimit-unified-overage-status': 'rejected',
  'anthropic-ratelimit-unified-representative-claim': 'five_hour',
  'anthropic-ratelimit-unified-reset': '1796032800',
  'anthropic-ratelimit-unified-status': 'allowed',
};

test('plan limits: subscription tokens from settings env, environment and login, in-use first, no duplicates', () => {
  const found = limits.findTokens({
    settings: { env: { CLAUDE_CODE_OAUTH_TOKEN1: OAT(1), CLAUDE_CODE_OAUTH_TOKEN: OAT(0), SAME: OAT(0), ANTHROPIC_API_KEY: 'sk-ant-api03-x', OTHER: 42 } },
    credentials: { claudeAiOauth: { accessToken: OAT(2) } },
    env: { CLAUDE_CODE_OAUTH_TOKEN: OAT(3) },
  });
  assert.deepStrictEqual(found.map((t) => [t.name, t.source, !!t.active]), [
    ['CLAUDE_CODE_OAUTH_TOKEN', 'settings.json', true],
    ['CLAUDE_CODE_OAUTH_TOKEN', 'environment', false],
    ['claude /login', '.credentials.json', false],
    ['CLAUDE_CODE_OAUTH_TOKEN1', 'settings.json', false],
  ]);
  assert.strictEqual(limits.findTokens({ credentials: { claudeAiOauth: { accessToken: OAT(2) } } })[0].active, true);
  assert.deepStrictEqual(limits.findTokens({ settings: { env: 'nope' } }), []);
});

test('plan limits: unified rate-limit headers → windows, in 5h / weekly order', () => {
  const l = limits.parseLimitHeaders(REAL_HEADERS);
  assert.deepStrictEqual(l.windows.map((w) => [w.id, w.label, w.utilization, w.resetAt, w.status]), [
    ['5h', '5 hours', 0.86, 1796032800000, 'allowed'],
    ['7d', 'Weekly', 0.31, 1796418000000, 'allowed'],
  ]);
  assert.strictEqual(l.representative, 'five_hour');
  const opus = limits.parseLimitHeaders({ ...REAL_HEADERS, 'anthropic-ratelimit-unified-7d_opus-utilization': '0.95', 'anthropic-ratelimit-unified-7d_opus-status': 'allowed_warning' });
  assert.deepStrictEqual(opus.windows.map((w) => w.id), ['5h', '7d', '7d_opus'], 'new windows appear without code changes');
  assert.strictEqual(limits.parseLimitHeaders({ 'content-type': 'application/json' }), null);
  // seen on a real Fable request: the Fable weekly limit is reported as `7d_oi`
  const fable = limits.parseLimitHeaders({ ...REAL_HEADERS, 'anthropic-ratelimit-unified-7d_oi-utilization': '0.14', 'anthropic-ratelimit-unified-7d_oi-reset': '1796418000', 'anthropic-ratelimit-unified-7d_oi-status': 'allowed' });
  assert.deepStrictEqual(fable.windows.map((w) => [w.id, w.label]), [['5h', '5 hours'], ['7d', 'Weekly'], ['7d_oi', 'Weekly · Fable']]);
});

test('plan limits: probe = smallest request; retries a retired model; reports errors without the token', async () => {
  const calls = [];
  const res = (status, headers, body = '{}') => ({ status, headers: new Map(Object.entries(headers)), text: async () => body });
  const ok = await limits.probeLimits(OAT(0), { fetchImpl: async (url, init) => { calls.push([url, JSON.parse(init.body), init.headers]); return res(200, REAL_HEADERS); } });
  assert.ok(ok.ok);
  assert.strictEqual(ok.windows[0].utilization, 0.86);
  assert.strictEqual(calls[0][0], 'https://api.anthropic.com/v1/messages');
  assert.strictEqual(calls[0][1].max_tokens, 1);
  assert.strictEqual(calls[0][2].authorization, `Bearer ${OAT(0)}`);

  const models = [];
  const retired = await limits.probeLimits(OAT(0), { fetchImpl: async (u, init) => {
    models.push(JSON.parse(init.body).model);
    return models.length === 1 ? res(404, {}, '{"error":{"message":"model not found"}}') : res(200, REAL_HEADERS);
  } });
  assert.ok(retired.ok);
  assert.deepStrictEqual(models, limits.PROBE_MODELS.slice(0, 2));
  assert.strictEqual(limits.PROBE_MODELS[0], 'claude-fable-5-2', 'Fable first: only a Fable request reports the Fable weekly limit');

  // Fable not usable with this token (bare 429, no limit headers): fall back to Haiku
  models.length = 0;
  const noFable = await limits.probeLimits(OAT(0), { fetchImpl: async (u, init) => {
    models.push(JSON.parse(init.body).model);
    return models.length === 1 ? res(429, {}, '{"error":{"type":"rate_limit_error","message":"Error"}}') : res(200, REAL_HEADERS);
  } });
  assert.ok(noFable.ok);
  assert.deepStrictEqual(models, limits.PROBE_MODELS.slice(0, 2));
  assert.ok(!noFable.windows.some((w) => w.id === '7d_oi'));

  // nothing works: the last error is reported
  const none = await limits.probeLimits(OAT(0), { fetchImpl: async () => res(403, {}, '{"error":{"message":"nope"}}') });
  assert.deepStrictEqual([none.ok, none.error], [false, 'not allowed: nope']);

  let tries = 0;
  const bad = await limits.probeLimits(OAT(0), { fetchImpl: async () => { tries++; return res(401, {}, '{"error":{"message":"Invalid bearer token"}}'); } });
  assert.strictEqual(tries, 1, 'a bad token is not retried with other models');
  assert.deepStrictEqual([bad.ok, bad.error], [false, 'token invalid or expired: Invalid bearer token']);
  assert.ok(!bad.error.includes('sk-ant'));
  const limited = await limits.probeLimits(OAT(0), { fetchImpl: async () => res(429, { ...REAL_HEADERS, 'anthropic-ratelimit-unified-5h-status': 'rejected', 'anthropic-ratelimit-unified-5h-utilization': '1' }) });
  assert.deepStrictEqual([limited.ok, limited.windows[0].status], [true, 'rejected'], 'a 429 still carries the limits');
  const down = await limits.probeLimits(OAT(0), { timeoutMs: 20, fetchImpl: (u, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))) });
  assert.deepStrictEqual([down.ok, down.error], [false, 'timed out']);
});

test('plan limits: what a full window is worth, measured while Claude Code is the only one using it', () => {
  const H = 3600e3;
  const t0 = 1000 * H;
  const state = {};
  const spends = []; // [time, dollars]
  let weekly;
  const check = (at, active, shares) => {
    const results = Object.entries(shares).map(([key, [utilization, resetAt, week = 0]]) => (
      { key, active: key === active, ok: true, windows: [{ id: '5h', utilization, resetAt }, { id: '7d', utilization: week, resetAt: t0 + 100 * H }] }));
    const worth = limits.learnWorth(state, results, (since) => spends.reduce((sum, [t, usd]) => sum + (t >= since && t < at ? usd : 0), 0), at);
    weekly = Object.fromEntries(Object.entries(worth).map(([k, v]) => [k, v['7d']]));
    return Object.fromEntries(Object.entries(worth).map(([k, v]) => [k, Math.round(v['5h'])]));
  };
  const end = t0 + 5 * H;
  spends.push([t0 + 1, 20]);
  assert.deepStrictEqual(check(t0 + H, 'big', { big: [0.1, end], small: [0.3, end, 0.05] }), {}, 'which account the dollars before the first check belong to is not known');
  spends.push([t0 + H + 1, 20]);
  assert.deepStrictEqual(check(t0 + 1.5 * H, 'big', { big: [0.2, end], small: [0.3, end, 0.05] }), { big: 200 }, 'a spare is not guessed at');
  spends.push([t0 + 1.5 * H + 1, 2]);
  assert.deepStrictEqual(check(t0 + 2 * H, 'big', { big: [0.5, end], small: [0.3, end, 0.05] }), { big: 200 }, 'mostly another program: this rise does not pull down what was measured alone');
  spends.push([t0 + 2 * H + 1, 40]);
  assert.deepStrictEqual(check(t0 + 3 * H, 'big', { big: [0.7, end], small: [0.3, end, 0.05] }), { big: 200 });
  spends.push([t0 + 3 * H + 1, 50]);
  assert.deepStrictEqual(check(t0 + 4 * H, 'small', { big: [0.8, end], small: [0.4, end, 0.075] }), { big: 200 }, 'switched in between: nobody knows who paid');
  spends.push([t0 + 4 * H + 1, 4]);
  assert.deepStrictEqual(check(t0 + 4.5 * H, 'small', { big: [0.8, end], small: [0.5, end, 0.1] }), { big: 200, small: 40 }, 'each account has its own');
  const next = t0 + 11 * H;
  assert.deepStrictEqual(check(t0 + 6 * H, 'small', { big: [0, next], small: [0.1, next, 0.1] }), { big: 200, small: 40 }, 'a new window starts from the last estimate');
  // Another program uses it; both shares see that, so the week is still measured: 40% of a 5-hour window was 10% of it.
  check(t0 + 7 * H, 'small', { big: [0, next], small: [0.5, next, 0.2] });
  assert.strictEqual(Math.round(weekly.small), 160);
});

test('plan limits: countdowns', () => {
  const now = Date.UTC(2026, 10, 30, 9, 8);
  assert.strictEqual(limits.formatIn(now + 52 * 60e3, now), 'in 52m');
  assert.strictEqual(limits.formatIn(now + 3 * 3600e3, now), 'in 3h');
  assert.strictEqual(limits.formatIn(now + (4 * 24 + 11) * 3600e3 + 5 * 60e3, now), 'in 4d 11h');
  assert.strictEqual(limits.formatIn(now - 1000, now), 'now');
  // A 5-hour window that resets after midnight carries its weekday; one later today shows the time only.
  const late = new Date(2026, 11, 2, 23, 30).getTime();
  const afterMidnight = new Date(2026, 11, 3, 1, 15).getTime();
  assert.match(limits.formatAt(afterMidnight, late), /^[A-Za-z]{3} 0?1:15/); // "Thu 01:15 AM" (12- or 24-hour clock)
  assert.match(limits.formatAt(new Date(2026, 11, 2, 23, 50).getTime(), late), /^(11|23):50/);
});

// What a plain Claude Platform request really returned (values from an actual response).
const API_KEY = (n) => `sk-ant-api03-${String(n).repeat(20)}`;
const API_HEADERS = {
  'anthropic-ratelimit-input-tokens-limit': '2000000',
  'anthropic-ratelimit-input-tokens-remaining': '1500000',
  'anthropic-ratelimit-input-tokens-reset': '2026-12-17T18:09:47Z',
  'anthropic-ratelimit-output-tokens-limit': '400000',
  'anthropic-ratelimit-output-tokens-remaining': '400000',
  'anthropic-ratelimit-output-tokens-reset': '2026-12-17T18:09:47Z',
  'anthropic-ratelimit-requests-limit': '4000',
  'anthropic-ratelimit-requests-remaining': '3999',
  'anthropic-ratelimit-requests-reset': '2026-12-17T18:09:46Z',
  'anthropic-ratelimit-tokens-limit': '2400000',
  'anthropic-ratelimit-tokens-remaining': '1900000',
  'anthropic-ratelimit-tokens-reset': '2026-12-17T18:09:47Z',
};

test('API keys: ANTHROPIC_API_KEY from settings, then the environment, in use first, no duplicates', () => {
  const found = limits.findApiKeys({
    settings: { env: { SPARE_KEY: API_KEY(1), ANTHROPIC_API_KEY: API_KEY(0), SAME: API_KEY(0), CLAUDE_CODE_OAUTH_TOKEN: OAT(0), OTHER: 42 } },
    env: { ANTHROPIC_API_KEY: API_KEY(2) },
  });
  assert.deepStrictEqual(found.map((t) => [t.name, t.source, !!t.active]), [
    ['ANTHROPIC_API_KEY', 'settings.json', true],
    ['ANTHROPIC_API_KEY', 'environment', false],
    ['SPARE_KEY', 'settings.json', false],
  ]);
  assert.strictEqual(limits.findApiKeys({ env: { ANTHROPIC_API_KEY: API_KEY(2) } })[0].active, true);
  assert.strictEqual(limits.findApiKeys({ settings: { env: { ANTHROPIC_API_KEY1: API_KEY(3) } } })[0].active ?? false, false, 'a key under another name is not what Claude Code reads');
  assert.deepStrictEqual(limits.findApiKeys({ settings: { env: 'nope' }, env: { ANTHROPIC_API_KEY: 'not-a-key' } }), []);
});

test('API keys: probe is a plain 1-token request (no Claude Code identity), keeps the key out of errors', async () => {
  const res = (status, headers, body = '{}') => ({ status, headers: new Map(Object.entries(headers)), text: async () => body });
  const calls = [];
  const ok = await limits.probeApiKey(API_KEY(0), { model: 'claude-opus-5-5', fetchImpl: async (url, init) => { calls.push([url, init]); return res(200, API_HEADERS); } });
  assert.strictEqual(ok.ok, true);
  const [url, init] = calls[0];
  const body = JSON.parse(init.body);
  assert.strictEqual(url, 'https://api.anthropic.com/v1/messages');
  assert.deepStrictEqual([body.model, body.max_tokens, body.system], ['claude-opus-5-5', 1, undefined]);
  assert.strictEqual(init.headers['x-api-key'], API_KEY(0));
  assert.strictEqual(init.headers.authorization, undefined);
  assert.doesNotMatch(JSON.stringify(init.headers), /claude/i, 'a Claude Code identity is billed against paid credit only');

  const models = [];
  await limits.probeApiKey(API_KEY(0), { model: 'opus', fetchImpl: async (u, i) => { models.push(JSON.parse(i.body).model); return res(404, {}, '{"error":{"message":"model not found"}}'); } });
  assert.deepStrictEqual(models, limits.API_PROBE_MODELS, 'an alias is not a model id: only the cheap ones are tried, in order');

  let tries = 0;
  const broke = await limits.probeApiKey(API_KEY(0), { fetchImpl: async () => { tries++; return res(400, {}, '{"error":{"message":"Your credit balance is too low to access the Anthropic API."}}'); } });
  assert.deepStrictEqual([broke.ok, broke.error, tries], [false, 'out of credit', 1]);
  const bad = await limits.probeApiKey(API_KEY(0), { fetchImpl: async () => res(401, {}, '{"error":{"message":"invalid x-api-key"}}') });
  assert.match(bad.error, /^token invalid or expired/);
  assert.doesNotMatch(JSON.stringify([broke, bad]), /sk-ant/);
  const busy = await limits.probeApiKey(API_KEY(0), { fetchImpl: async () => res(429, API_HEADERS) });
  assert.strictEqual(busy.ok, true, 'rate limited still means the key works');
});

// What the Admin API really returned for an organization (shapes from actual responses).
const ADMIN_KEY = 'sk-ant-admin01-' + 'a'.repeat(20);
const usageRow = (model, o = {}) => ({
  uncached_input_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  cache_read_input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 0 }, model, ...o,
});
const bucket = (startIso, results) => ({ starting_at: startIso, ending_at: startIso, results });
const priceOf = (m) => usage.resolvePrice(m, {}, null);

test('API spend: the Admin key from settings, then the environment, then any sk-ant-admin value', () => {
  assert.deepStrictEqual(apiSpend.findAdminKey({ settings: { env: { ANTHROPIC_ADMIN_KEY: ADMIN_KEY } }, env: { ANTHROPIC_ADMIN_KEY: ADMIN_KEY + 'x' } }), { name: 'ANTHROPIC_ADMIN_KEY', token: ADMIN_KEY });
  assert.strictEqual(apiSpend.findAdminKey({ env: { ANTHROPIC_ADMIN_KEY: ADMIN_KEY } }).token, ADMIN_KEY);
  assert.strictEqual(apiSpend.findAdminKey({ settings: { env: { MY_ADMIN: ADMIN_KEY, ANTHROPIC_API_KEY: API_KEY(0) } } }).name, 'MY_ADMIN');
  assert.strictEqual(apiSpend.findAdminKey({ settings: { env: { ANTHROPIC_ADMIN_KEY: API_KEY(0) } } }), null, 'a normal key is not an Admin key');
});

test('API spend: cost_report amounts are cents; usage is priced per model like Claude Code transcripts', () => {
  const day = Date.parse('2026-12-02T00:00:00Z');
  const cost = apiSpend.costByDay([bucket('2026-12-02T00:00:00Z', [{ amount: '123.45', currency: 'USD' }, { amount: '100', currency: 'USD' }]), bucket('2026-12-03T00:00:00Z', [])]);
  close(cost.get(day), 2.2345);
  assert.strictEqual(cost.has(day + 864e5), false, 'a day without rows is unknown, not $0');
  const u = apiSpend.usageCostByDay([bucket('2026-12-02T05:00:00Z', [
    usageRow('claude-sonnet-4-5', { uncached_input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 1e6 }, server_tool_use: { web_search_requests: 10 } }),
    usageRow('some-other-model', { output_tokens: 500 }),
  ])], priceOf);
  close(u.byDay.get(day), 3 + 15 + 0.3 + 3.75 + 6 + 0.1);
  assert.strictEqual(u.unpricedByDay.get(day), 500);
});

test('API spend: Anthropic dollars for finished days, list prices for today and days not billed yet', async () => {
  const now = Date.parse('2026-12-04T15:00:00Z');
  const urls = [];
  const reply = (json) => ({ status: 200, text: async () => JSON.stringify(json) });
  const fetchImpl = async (url, init) => {
    urls.push(url);
    assert.strictEqual(init.headers['x-api-key'], ADMIN_KEY);
    const q = new URL(url).searchParams;
    if (url.includes('/cost_report')) {
      // two pages: Dec 1 billed, Dec 2 billed, Dec 3 not billed yet
      return q.get('page') ? reply({ data: [bucket('2026-12-02T00:00:00Z', [{ amount: '250', currency: 'USD' }]), bucket('2026-12-03T00:00:00Z', [])], has_more: false })
        : reply({ data: [bucket('2026-12-01T00:00:00Z', [{ amount: '1000', currency: 'USD' }])], has_more: true, next_page: 'p2' });
    }
    if (q.get('bucket_width') === '1d') return reply({ data: [bucket('2026-12-03T00:00:00Z', [usageRow('claude-haiku-4-5', { output_tokens: 1e6 })])], has_more: false });
    return reply({ data: [bucket('2026-12-04T14:00:00Z', [usageRow('claude-haiku-4-5', { uncached_input_tokens: 1e6 })])], has_more: false });
  };
  const s = await apiSpend.fetchSpend(ADMIN_KEY, { priceOf, now: () => now, fetchImpl });
  assert.strictEqual(s.ok, true);
  close(s.spent, 10 + 2.5 + 5 + 1);
  close(s.today, 1);
  assert.strictEqual(s.estimated, true);
  assert.strictEqual(s.resetsAt, Date.parse('2027-01-01T00:00:00Z'));
  const cost = new URL(urls.find((u) => u.includes('/cost_report'))).searchParams;
  assert.deepStrictEqual([cost.get('starting_at'), cost.get('ending_at'), cost.get('bucket_width')], ['2026-12-01T00:00:00Z', '2026-12-04T00:00:00Z', '1d']);
  assert.ok(urls.every((u) => u.startsWith('https://api.anthropic.com/v1/organizations/')));

  const first = await apiSpend.fetchSpend(ADMIN_KEY, { priceOf, now: () => Date.parse('2026-12-01T08:00:00Z'), fetchImpl: async (url) => {
    assert.ok(!url.includes('/cost_report'), 'nothing is billed yet on the 1st');
    return reply({ data: [], has_more: false });
  } });
  assert.deepStrictEqual([first.ok, first.spent, first.estimated], [true, 0, false]);

  // A promotional credit counts from its grant day, across months, and never starts over.
  const asked = [];
  const gift = await apiSpend.fetchSpend(ADMIN_KEY, { priceOf, since: Date.parse('2026-11-20T00:00:00Z'), now: () => now, fetchImpl: async (url) => { asked.push(new URL(url).searchParams.get('starting_at')); return reply({ data: [bucket('2026-11-25T00:00:00Z', [{ amount: '300', currency: 'USD' }])], has_more: false }); } });
  assert.deepStrictEqual([gift.ok, gift.resetsAt, gift.start], [true, null, Date.parse('2026-11-20T00:00:00Z')]);
  assert.ok(asked.includes('2026-11-20T00:00:00Z'));
  assert.ok(gift.spent >= 3, 'November is counted');

  const denied = await apiSpend.fetchSpend(ADMIN_KEY, { priceOf, fetchImpl: async () => ({ status: 401, text: async () => '{"error":{"message":"invalid x-api-key ' + ADMIN_KEY + '"}}' }) });
  assert.strictEqual(denied.ok, false);
  assert.match(denied.error, /^Admin key invalid/);
  assert.doesNotMatch(denied.error, /sk-ant/);
});

test('usage cost is split by token kind and adds up', () => {
  const u = { input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 3000, cache_creation: { ephemeral_1h_input_tokens: 1000 } };
  const t = usage.usageFromText(usageLine('a', '2026-01-01T01:00:00Z', 'claude-sonnet-4-5', u), 0);
  close(t.costBy.input, 1000 * 3 / 1e6);
  close(t.costBy.output, 2000 * 15 / 1e6);
  close(t.costBy.cacheRead, 1e6 * 0.3 / 1e6);
  close(t.costBy.cacheWrite, (2000 * 3.75 + 1000 * 6) / 1e6);
  close(t.costBy.input + t.costBy.output + t.costBy.cacheRead + t.costBy.cacheWrite, t.cost);
});

// ── keep awake ──

const keepAwake = require('../src/core/keepAwake');
const { KeepAwake } = require('../src/host/keepAwake');

test('keep awake: per-platform inhibitor blocks idle sleep only', () => {
  const win = keepAwake.inhibitorCommand('win32', 42);
  assert.strictEqual(win.cmd, 'powershell.exe');
  const script = Buffer.from(win.args[win.args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  assert.strictEqual(script, keepAwake.WIN_SCRIPT);
  assert.match(script, /SetThreadExecutionState\(\[uint32\]2147483649\)/); // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, no display
  assert.match(script, /\[Console\]::In\.ReadToEnd\(\)/); // released when our stdin closes
  assert.deepStrictEqual(keepAwake.inhibitorCommand('darwin', 42), { cmd: 'caffeinate', args: ['-i', '-w', '42'] });
  const lin = keepAwake.inhibitorCommand('linux', 42);
  assert.strictEqual(lin.cmd, 'systemd-inhibit');
  assert.ok(lin.args.includes('--what=idle') && lin.args.at(-1) === 'cat');
  assert.strictEqual(keepAwake.inhibitorCommand('aix', 42), null);
});

test('keep awake: only live, running sessions count', () => {
  const now = 10 * 3600 * 1000;
  const min = 60 * 1000;
  const list = [
    { id: 'run', status: 'running', updatedAt: now - min },
    { id: 'done', status: 'done', updatedAt: now },
    { id: 'attn', status: 'attention', updatedAt: now },
    { id: 'approved', status: 'attention', updatedAt: now, turn: { turnOpen: true } }, // permission approved, still working
    { id: 'closed', status: 'running', updatedAt: now, terminalId: 'gone' },
    { id: 'mine', status: 'running', updatedAt: now, terminalId: 'alive' },
    { id: 'stale', status: 'running', updatedAt: now - 31 * min },
    { id: 'busy', status: 'running', updatedAt: now - 120 * min, file: 'recent.jsonl' }, // long turn, transcript still growing
  ];
  const ids = keepAwake.workingSessions(list, {
    now, terminalAlive: (t) => t === 'alive', mtimeOf: (f) => (f === 'recent.jsonl' ? now - 2 * min : 0),
  });
  assert.deepStrictEqual(ids, ['run', 'approved', 'mine', 'busy']);

  // Between turns, background tasks keep it working — even after a "done" alert — for up to 4 hours of silence.
  const bg = [
    { id: 'agent', status: 'done', updatedAt: now - 40 * min, turn: { bgRunning: 1, bgSince: now - 40 * min } },
    { id: 'quietShell', status: 'done', updatedAt: now - 3 * 60 * min, turn: { bgRunning: 1, bgSince: now - 3 * 60 * min } },
    { id: 'subagentWriting', status: 'done', updatedAt: now - 5 * 60 * min, file: 'sub.jsonl', turn: { bgRunning: 1, bgSince: now - 5 * 60 * min } },
    { id: 'gone', status: 'done', updatedAt: now - 5 * 60 * min, turn: { bgRunning: 1, bgSince: now - 5 * 60 * min } },
    { id: 'closedTerm', status: 'done', updatedAt: now, terminalId: 'gone', turn: { bgRunning: 2, bgSince: now } },
    { id: 'finished', status: 'done', updatedAt: now, turn: {} },
  ];
  const bgIds = keepAwake.workingSessions(bg, {
    now, terminalAlive: (t) => t === 'alive', mtimeOf: (f) => (f === 'sub.jsonl' ? now - 5 * min : 0),
  });
  assert.deepStrictEqual(bgIds, ['agent', 'quietShell', 'subagentWriting']);
});

test('keep awake: one helper while wanted, released after a delay, gives up when unavailable', () => {
  const logs = [];
  const log = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const { EventEmitter } = require('events');
  const spawned = [];
  const spawnImpl = (cmd, args, opts) => {
    const c = new EventEmitter();
    c.stdin = Object.assign(new EventEmitter(), { end: () => { c.stdinEnded = true; } });
    c.kill = () => { c.killed = true; };
    c.cmd = cmd; c.opts = opts;
    spawned.push(c);
    return c;
  };
  const ka = new KeepAwake({ log, platform: 'darwin', spawnImpl });
  ka.set(true, 1); ka.set(true, 2);
  assert.strictEqual(spawned.length, 1);
  assert.strictEqual(spawned[0].cmd, 'caffeinate');
  assert.deepStrictEqual(spawned[0].opts.stdio, ['pipe', 'ignore', 'ignore']);
  assert.ok(ka.active);
  ka.set(false); // grace period: still held
  assert.ok(ka.active && !spawned[0].killed && ka.releaseTimer);
  ka.set(true, 1); // next turn starts: keep the same helper
  assert.ok(!ka.releaseTimer && spawned.length === 1);
  ka.dispose();
  assert.ok(!ka.active && spawned[0].killed && spawned[0].stdinEnded);
  spawned[0].emit('exit', null); // our own kill is not a failure
  assert.strictEqual(ka.failures, 0);

  // the helper dies on its own: retried, but not forever
  for (let i = 0; i < 3; i++) { ka.set(true, 1); spawned.at(-1).emit('exit', 1); }
  assert.ok(ka.unsupported);
  ka.set(true, 1);
  assert.strictEqual(spawned.length, 4);

  // tool missing: one warning, no respawn
  const ka2 = new KeepAwake({ log, platform: 'linux', spawnImpl });
  ka2.set(true, 1);
  spawned.at(-1).emit('error', new Error('spawn systemd-inhibit ENOENT'));
  ka2.set(true, 1);
  assert.strictEqual(spawned.length, 5);
  assert.ok(!ka2.active && logs.some((m) => /ENOENT/.test(m)));

  const ka3 = new KeepAwake({ log, platform: 'aix', spawnImpl });
  ka3.set(true, 1);
  assert.strictEqual(spawned.length, 5);
});

const winHelper = require('../src/core/winHelper');
const { WinHelper } = require('../src/host/winHelper');

/** A fake helper process: records decoded requests, answers when told to. */
function fakeHelperSpawn() {
  const { EventEmitter } = require('events');
  const spawned = [];
  const spawnImpl = (cmd, args) => {
    const c = new EventEmitter();
    c.cmd = cmd; c.args = args; c.requests = [];
    c.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    c.stdin = Object.assign(new EventEmitter(), {
      write: (line) => { const [id, b64] = line.trim().split(' '); c.requests.push({ id: Number(id), ...JSON.parse(Buffer.from(b64, 'base64').toString('utf-8')) }); },
      end: () => { c.stdinEnded = true; },
    });
    c.kill = () => { c.killed = true; };
    c.say = (s) => c.stdout.emit('data', s + '\n');
    spawned.push(c);
    return c;
  };
  return { spawned, spawnImpl };
}

test('alert helper protocol: ASCII lines in, ok/err replies out; one Windows PowerShell for everything', () => {
  const line = winHelper.encode(7, { op: 'speak', text: 'Claude 完成了 "x"' });
  assert.match(line, /^7 [A-Za-z0-9+/=]+\n$/, 'ASCII only: no console code page can garble it');
  assert.deepStrictEqual(JSON.parse(Buffer.from(line.split(' ')[1], 'base64').toString('utf-8')), { op: 'speak', text: 'Claude 完成了 "x"' });
  assert.deepStrictEqual(winHelper.parseReply('ready 280\r'), { ready: 280 });
  assert.deepStrictEqual(winHelper.parseReply('7 ok 3'), { id: 7, ok: true, ms: 3 });
  assert.deepStrictEqual(winHelper.parseReply('8 err Invalid URI'), { id: 8, ok: false, error: 'Invalid URI' });
  assert.strictEqual(winHelper.parseReply('#< CLIXML'), null);
  const c = winHelper.command();
  assert.strictEqual(c.cmd, 'powershell.exe', 'PowerShell 7 cannot load the WinRT toast API');
  assert.strictEqual(Buffer.from(c.args.at(-1), 'base64').toString('utf16le'), winHelper.SCRIPT);
  for (const op of ['play', 'notify', 'remove', 'speak', 'awake']) assert.ok(winHelper.SCRIPT.includes(`'${op}'`), op);
  assert.match(winHelper.SCRIPT, /SetThreadExecutionState\(\[uint32\]2147483649\)/, 'idle sleep only, the display may turn off');
  assert.match(winHelper.SCRIPT, /\[Console\]::In\.ReadLine\(\)/, 'exits (and lets go of sleep) when our stdin closes');
  // the same toast as the one-off command, as a request
  const n = { title: 'T', body: 'B', tag: 'sess:1', aumid: 'App', silent: true };
  assert.deepStrictEqual(desktopNotify.toastRequest(n), { op: 'notify', xml: desktopNotify.toastXml(n), tag: 'sess1', group: desktopNotify.GROUP, aumid: 'App' });
  assert.deepStrictEqual(desktopNotify.removeRequest({ tag: 'sess:1' }), { op: 'remove', tag: 'sess1', group: desktopNotify.GROUP, aumid: desktopNotify.POWERSHELL_AUMID });
  assert.strictEqual(sound.winSoundFile('attention'), 'C:\\Windows\\Media\\Windows Exclamation.wav');
  assert.strictEqual(sound.winSoundFile('done', 'D:\\a.wav'), 'D:\\a.wav');
  assert.ok(sound.buildPlayCommand({ platform: 'win32', kind: 'done', volume: 1, ps: 'pwsh' }).startsWith('pwsh -NoProfile'));
  assert.ok(sound.buildSpeakCommand('win32', 'hi').startsWith('powershell -NoProfile'));
});

test('alert helper: started once, reused, idles out, falls back to one-off processes when it fails', () => {
  const logs = [];
  const log = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const { spawned, spawnImpl } = fakeHelperSpawn();
  const h = new WinHelper({ log, spawnImpl, idleMs: 60000 });
  const fell = [];
  const fb = (name) => () => fell.push(name);
  assert.strictEqual(spawned.length, 0, 'nothing runs until it is needed');
  h.warm();
  h.request({ op: 'play', file: 'a.wav', volume: 0.5 }, 'Sound', fb('a'));
  h.request({ op: 'speak', text: 'x' }, 'Speech', fb('b'));
  assert.strictEqual(spawned.length, 1, 'one process for every request');
  assert.deepStrictEqual(spawned[0].requests.map((r) => r.op), ['play', 'speak'], 'requests before "ready" are queued in its stdin');
  spawned[0].say('ready 300');
  spawned[0].say(`${spawned[0].requests[0].id} ok 2`);
  spawned[0].say(`${spawned[0].requests[1].id} err no voice`);
  assert.ok(logs.some((m) => /Speech failed: no voice/.test(m)));
  assert.strictEqual(h.inflight.size, 0);

  // idle: closes its stdin, and the next request starts a new one
  h.idle();
  assert.ok(spawned[0].stdinEnded && !h.child);
  spawned[0].emit('exit', 0); // expected: not a failure
  assert.strictEqual(h.failures, 0);
  h.request({ op: 'play', file: 'b.wav', volume: 1 }, 'Sound', fb('c'));
  assert.strictEqual(spawned.length, 2);

  // holding off sleep keeps it alive past the idle timeout, and survives a crash
  assert.ok(h.setAwake(true));
  h.idle();
  assert.ok(h.child && !spawned[1].stdinEnded);
  spawned[1].emit('exit', 1); // crashed with the play request unanswered
  assert.deepStrictEqual(fell, ['c'], 'an unanswered job still happens, the slow way');
  assert.strictEqual(spawned.length, 3, 'restarted because it was holding');
  assert.deepStrictEqual(spawned[2].requests.map((r) => [r.op, r.on]), [['awake', true]]);
  assert.ok(h.setAwake(false));
  assert.deepStrictEqual(spawned[2].requests.at(-1).on, false);

  // after repeated crashes it gives up: everything goes to the one-off fallback
  spawned[2].emit('exit', 1);
  h.warm(); spawned[3].emit('exit', 1);
  assert.ok(h.broken && !h.usable);
  h.request({ op: 'play' }, 'Sound', fb('d'));
  assert.deepStrictEqual(fell, ['c', 'd']);
  assert.strictEqual(spawned.length, 4);
  assert.strictEqual(h.setAwake(true), false, 'keep-awake falls back to its own process');

  // powershell.exe missing: gives up at once
  const h2 = new WinHelper({ log, spawnImpl: () => { throw new Error('ENOENT'); } });
  h2.request({ op: 'play' }, 'Sound', fb('e'));
  assert.ok(h2.broken && fell.at(-1) === 'e');

  const h3 = new WinHelper({ log, spawnImpl });
  h3.warm();
  h3.dispose();
  assert.ok(spawned.at(-1).stdinEnded && !h3.usable);
});

test('alert helper: a hung helper is killed and its unanswered jobs still happen', async () => {
  const log = { info() {}, warn() {} };
  const { spawned, spawnImpl } = fakeHelperSpawn();
  const h = new WinHelper({ log, spawnImpl, replyTimeoutMs: 30 });
  const fell = [];
  h.request({ op: 'play' }, 'Sound', () => fell.push('answered?'));
  spawned[0].say('ready 1');
  spawned[0].say(`${spawned[0].requests[0].id} ok 1`);
  h.request({ op: 'play' }, 'Sound', () => fell.push('hung'));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepStrictEqual(fell, ['hung'], 'only the unanswered job falls back');
  assert.ok(spawned[0].killed && !h.child && h.failures === 1);
  spawned[0].emit('exit', 1); // the kill's own exit is not counted twice
  assert.strictEqual(h.failures, 1);
  h.request({ op: 'play' }, 'Sound', () => fell.push('x'));
  assert.strictEqual(spawned.length, 2, 'next request starts a fresh helper');
  h.dispose();
});

test('keep awake on Windows: held by the alert helper, its own process only without one', () => {
  const log = { info() {}, warn() {} };
  const { spawned, spawnImpl } = fakeHelperSpawn();
  const helper = new WinHelper({ log, spawnImpl });
  const own = [];
  const ka = new KeepAwake({ log, platform: 'win32', helper, spawnImpl: (...a) => { own.push(a); return spawnImpl(...a); } });
  ka.set(true, 1);
  assert.ok(ka.active && ka.viaHelper && own.length === 0);
  assert.deepStrictEqual(spawned[0].requests.map((r) => [r.op, r.on]), [['awake', true]]);
  ka.dispose();
  assert.deepStrictEqual(spawned[0].requests.at(-1), { id: spawned[0].requests.at(-1).id, op: 'awake', on: false });
  assert.ok(!ka.active);

  helper.broken = true;
  const ka2 = new KeepAwake({ log, platform: 'win32', helper, spawnImpl: (...a) => { own.push(a); return spawnImpl(...a); } });
  ka2.set(true, 1);
  assert.strictEqual(own.length, 1, 'no helper: the stand-alone inhibitor');
  assert.strictEqual(own[0][0], 'powershell.exe');
  ka2.dispose();
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
