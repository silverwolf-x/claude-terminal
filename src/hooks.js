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
 * The command is home-relative ($HOME / %USERPROFILE%) so a settings.json synced between machines
 * stays valid, and it deletes event files older than an hour itself, so nothing piles up even
 * if the extension is disabled or uninstalled.
 */
function hookCommand(platform) {
  if (platform === 'win32') {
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
  return [
    `d="$HOME/.claude/${HOOK_MARKER}"`,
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
 * Our hook entry. On Windows each run starts PowerShell (about a second, sometimes far longer under
 * load or antivirus scans), so it runs `async`: Claude Code never waits for it. The events only
 * feed alerts, so a moment's delay costs nothing. Elsewhere the shell command takes milliseconds.
 */
function hookEntry(platform) {
  const h = { type: 'command', command: hookCommand(platform) };
  if (platform === 'win32') h.async = true;
  return h;
}

/** @returns {'none'|'current'|'outdated'} */
function hooksStatus(settings, platform) {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return 'none';
  const groups = (arr) => (Array.isArray(arr) ? arr : []).filter((g) => g && typeof g === 'object');
  const oursIn = (g) => (Array.isArray(g.hooks) ? g.hooks : []).filter((h) => isOurs(h?.command));
  const anyOurs = Object.values(hooks).some((arr) => groups(arr).some((g) => oursIn(g).length));
  if (!anyOurs) return 'none';
  const want = hookEntry(platform);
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

function addHooks(settings, platform) {
  const s = removeHooks(settings);
  s.hooks = s.hooks || {};
  for (const { event, matcher } of HOOK_SPECS) {
    const group = { ...(matcher ? { matcher } : {}), hooks: [hookEntry(platform)] };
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

module.exports = { HOOK_MARKER, HOOK_SPECS, HOOK_EVENTS, hookCommand, hooksStatus, addHooks, removeHooks, parseHookLine, isOurs };
