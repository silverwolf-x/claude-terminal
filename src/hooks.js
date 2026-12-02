// Claude Code hooks — the only source of alerts.
// Each hook invocation writes ONE file into an events directory (temp file + rename, so
// concurrent hooks never interleave). Every VS Code window reads new files; old files are
// garbage-collected after a while. `tid` identifies the VS Code terminal (CLAUDE_TERMINAL_ID).
const { psEncoded } = require('./sound');
const { ASK_MATCHER } = require('./core/hookEvents');

const HOOK_MARKER = 'claude-terminal-events';
/**
 * Hooks we install. Tool hooks are scoped by `matcher` to the two tools that wait for the user, so
 * ordinary tool calls never pay for a hook process.
 * @type {{event: string, matcher?: string}[]}
 */
const HOOK_SPECS = [
  { event: 'SessionStart' },
  { event: 'UserPromptSubmit' },
  { event: 'Notification' },
  { event: 'Stop' },
  { event: 'SessionEnd' },
  { event: 'PreToolUse', matcher: ASK_MATCHER },
  { event: 'PostToolUse', matcher: ASK_MATCHER },
];
const HOOK_EVENTS = HOOK_SPECS.map((s) => s.event);

/**
 * @typedef {{gitBash?: boolean}} HookOptions
 *   gitBash: Windows only — Claude Code will run hook commands through Git Bash (see findGitBash).
 */

/**
 * The Git Bash Claude Code would most likely use on Windows (our reading of how it looks for one, not
 * its code): CLAUDE_CODE_GIT_BASH_PATH (process or Claude settings env), else bash.exe next to the
 * `git` on PATH. Errs towards "none": a
 * wrong "found" would leave every alert to a hook that never runs, a wrong "none" only costs speed.
 * @param {{env?: Record<string, string|undefined>, settingsEnv?: Record<string, any>, exists: (p: string) => boolean}} o
 * @returns {string} the bash.exe path, or ''
 */
function findGitBash({ env = process.env, settingsEnv = {}, exists }) {
  const explicit = settingsEnv?.CLAUDE_CODE_GIT_BASH_PATH || env.CLAUDE_CODE_GIT_BASH_PATH;
  if (typeof explicit === 'string' && explicit) return exists(explicit) ? explicit : '';
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  for (const dir of String((pathKey && env[pathKey]) || '').split(';')) {
    const d = dir.trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
    if (!d || !exists(`${d}\\git.exe`)) continue;
    // Git for Windows puts git.exe in <root>\cmd (or <root>\bin, <root>\mingw64\bin); bash is <root>\bin\bash.exe.
    const root = d.replace(/[\\/](cmd|bin|mingw64[\\/]bin)$/i, '');
    if (root !== d && exists(`${root}\\bin\\bash.exe`)) return `${root}\\bin\\bash.exe`;
  }
  return '';
}

/**
 * The command is home-relative ($HOME / %USERPROFILE%) so a settings.json synced between machines
 * stays valid, and it deletes event files older than an hour itself, so nothing piles up even
 * if the extension is disabled or uninstalled.
 *
 * Windows with Git Bash (`opts.gitBash`): Claude Code runs hook commands through Git Bash, so a shell
 * command (~0.06 s, see below) replaces PowerShell (~1.3 s, nearly all of it powershell.exe starting). It is rooted
 * at %USERPROFILE%, which is what the extension watches (os.homedir()): Git Bash's $HOME may be
 * elsewhere (a HOME variable, or HOMEDRIVE/HOMEPATH on a network share). $HOME is only the fallback
 * for a settings.json synced to a machine without USERPROFILE.
 *
 * In Git Bash every external program is a slow MSYS fork (~15 ms), so that form uses bash builtins
 * where it can: `$RANDOM` / `$EPOCHREALTIME` instead of `date` + `od | tr`, the `mkdir` only when the
 * directory is missing, and the hour-old cleanup (`find`) on about one run in 32 — so a disabled
 * extension still leaves no pile of event files, at a cost too small to measure. Measured: ~58 ms per
 * event instead of ~170 ms. `tr` stays: the `read` builtin reads a pipe byte by byte (131 ms for a
 * 72 KB Stop payload). Microsecond file names also keep same-second events apart. macOS/Linux keep
 * the POSIX form: their /bin/sh may have neither `$RANDOM` nor `$EPOCHREALTIME`.
 * @param {string} platform
 * @param {HookOptions} [opts]
 */
function hookCommand(platform, opts = {}) {
  if (platform === 'win32' && !opts.gitBash) {
    return psEncoded([
      `$d = Join-Path $env:USERPROFILE '.claude\\${HOOK_MARKER}'`,
      '[Console]::InputEncoding = [Text.Encoding]::UTF8',
      'New-Item -ItemType Directory -Force -Path $d | Out-Null',
      'Get-ChildItem -Path $d -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-1) } | Remove-Item -Force -ErrorAction SilentlyContinue',
      "$i = [Console]::In.ReadToEnd() -replace '\\r?\\n', ' '",
      "$f = Join-Path $d ('{0}-{1}-{2}' -f [DateTimeOffset]::Now.ToUnixTimeMilliseconds(), $PID, (Get-Random))",
      "[IO.File]::WriteAllText(\"$f.tmp\", ('{\"tid\":\"' + $env:CLAUDE_TERMINAL_ID + '\",\"event\":' + $i + '}'), (New-Object Text.UTF8Encoding $false))",
      'Move-Item -Force "$f.tmp" "$f.json"',
    ].join('\n'));
  }
  if (platform === 'win32') {
    return [
      `d="\${USERPROFILE:-$HOME}/.claude/${HOOK_MARKER}"`,
      '{ [ -d "$d" ] || mkdir -p "$d"; }',
      '{ (( RANDOM % 32 )) || find "$d" -type f -mmin +60 -delete 2>/dev/null || true; }',
      'f="$d/${EPOCHREALTIME/[.,]/}-$$-$RANDOM$RANDOM"',
      '{ printf \'{"tid":"%s","event":\' "${CLAUDE_TERMINAL_ID:-}"; tr -d \'\\n\\r\'; echo \'}\'; } > "$f.tmp"',
      'mv -f "$f.tmp" "$f.json"',
    ].join(' && ');
  }
  const home = '$HOME';
  return [
    `d="${home}/.claude/${HOOK_MARKER}"`,
    'mkdir -p "$d"',
    '{ find "$d" -type f -mmin +60 -delete 2>/dev/null || true; }',
    'f="$d/$(date +%s)-$$-$(od -An -N4 -tu4 /dev/urandom | tr -d \' \')"',
    '{ printf \'{"tid":"%s","event":\' "${CLAUDE_TERMINAL_ID:-}"; tr -d \'\\n\\r\'; echo \'}\'; } > "$f.tmp"',
    'mv -f "$f.tmp" "$f.json"',
  ].join(' && ');
}

function decodedCommand(cmd) {
  const s = String(cmd || '');
  const m = /-EncodedCommand\s+(\S+)/.exec(s);
  if (!m) return s;
  try { return Buffer.from(m[1], 'base64').toString('utf16le'); } catch { return s; }
}

/** Matches hook commands written by this extension (any version). */
function isOurs(cmd) {
  return decodedCommand(cmd).includes(HOOK_MARKER);
}

/**
 * Our hook entry. On Windows each run starts a process through Git Bash or PowerShell (PowerShell
 * takes about a second, sometimes far longer under load or antivirus scans), so it runs `async`:
 * Claude Code never waits for it. The events only feed alerts, so a moment's delay costs nothing.
 * Elsewhere the shell command takes milliseconds.
 * @param {string} platform
 * @param {HookOptions} [opts]
 */
function hookEntry(platform, opts = {}) {
  const h = { type: 'command', command: hookCommand(platform, opts) };
  if (platform === 'win32') h.async = true;
  return h;
}

/**
 * 'current' only for the form this machine should run: on Windows that depends on Git Bash, so a
 * PowerShell install is offered the faster form once Git Bash is found, and a bash form synced to a
 * machine without Git Bash (where it could not run) is offered the PowerShell one.
 * @param {HookOptions} [opts]
 * @returns {'none'|'current'|'outdated'}
 */
function hooksStatus(settings, platform, opts = {}) {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return 'none';
  const groups = (arr) => (Array.isArray(arr) ? arr : []).filter((g) => g && typeof g === 'object');
  const oursIn = (g) => (Array.isArray(g.hooks) ? g.hooks : []).filter((h) => isOurs(h?.command));
  const anyOurs = Object.values(hooks).some((arr) => groups(arr).some((g) => oursIn(g).length));
  if (!anyOurs) return 'none';
  const want = hookEntry(platform, opts);
  const complete = HOOK_SPECS.every(({ event, matcher }) => {
    const mine = groups(hooks[event]).filter((g) => oursIn(g).length);
    const h = mine.length === 1 && oursIn(mine[0]).length === 1 && oursIn(mine[0])[0];
    return !!h && h.command === want.command && !!h.async === !!want.async && (mine[0].matcher || '') === (matcher || '');
  });
  const stray = Object.keys(hooks).some((ev) => !HOOK_EVENTS.includes(ev) && groups(hooks[ev]).some((g) => oursIn(g).length));
  return complete && !stray ? 'current' : 'outdated';
}

function removeHooks(settings) {
  const s = JSON.parse(JSON.stringify(settings || {}));
  if (!s.hooks || typeof s.hooks !== 'object') return s;
  for (const ev of Object.keys(s.hooks)) {
    if (!Array.isArray(s.hooks[ev])) continue;
    s.hooks[ev] = s.hooks[ev]
      .map((m) => ({ ...m, hooks: (m?.hooks || []).filter((h) => !isOurs(h?.command)) }))
      .filter((m) => m.hooks.length > 0);
    if (s.hooks[ev].length === 0) delete s.hooks[ev];
  }
  if (Object.keys(s.hooks).length === 0) delete s.hooks;
  return s;
}

/** @param {HookOptions} [opts] */
function addHooks(settings, platform, opts = {}) {
  const s = removeHooks(settings);
  s.hooks = s.hooks || {};
  for (const { event, matcher } of HOOK_SPECS) {
    const group = { ...(matcher ? { matcher } : {}), hooks: [hookEntry(platform, opts)] };
    s.hooks[event] = [...(Array.isArray(s.hooks[event]) ? s.hooks[event] : []), group];
  }
  return s;
}

/** Parses an event file: `{tid, event}`. */
function parseHookLine(line) {
  try {
    const o = JSON.parse(String(line).replace(/^\uFEFF/, ''));
    if (o && o.event && typeof o.event === 'object') return { tid: typeof o.tid === 'string' ? o.tid : '', event: o.event };
  } catch {}
  return null;
}

module.exports = { HOOK_MARKER, HOOK_SPECS, HOOK_EVENTS, findGitBash, hookCommand, hooksStatus, addHooks, removeHooks, parseHookLine, isOurs };
