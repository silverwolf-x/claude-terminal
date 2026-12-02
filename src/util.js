const fs = require('fs');
const path = require('path');
const l10n = require('./l10n');

const realCache = new Map();

/**
 * Resolve symlinks (e.g. macOS /var → /private/var; Claude records the real cwd). For paths that
 * don't exist yet (a file Claude is about to create) the nearest existing ancestor is resolved.
 */
function realPath(p) {
  const abs = path.resolve(p);
  let r = realCache.get(abs);
  if (r !== undefined) return r;
  try {
    r = fs.realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    r = parent === abs ? abs : path.join(realPath(parent), path.basename(abs));
  }
  if (realCache.size > 2000) realCache.clear();
  realCache.set(abs, r);
  return r;
}

function summarize(s, max = 90) {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return l10n.t('{0}s', s);
  const m = Math.floor(s / 60);
  if (m < 60) return l10n.t('{0}m {1}s', m, s % 60);
  return l10n.t('{0}h {1}m', Math.floor(m / 60), m % 60);
}

function formatTokens(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}

function formatRelative(ts, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return l10n.t('just now');
  if (s < 3600) return l10n.t('{0}m ago', Math.floor(s / 60));
  if (s < 86400) return l10n.t('{0}h ago', Math.floor(s / 3600));
  return l10n.t('{0}d ago', Math.floor(s / 86400));
}

/** "22:00-08:00" -> {start, end} in minutes, or null */
function parseQuietHours(spec) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(spec || '');
  if (!m) return null;
  const start = +m[1] * 60 + +m[2];
  const end = +m[3] * 60 + +m[4];
  if (start > 1439 || end > 1439 || start === end) return null;
  return { start, end };
}

function inQuietHours(spec, date = new Date()) {
  const q = parseQuietHours(spec);
  if (!q) return false;
  const cur = date.getHours() * 60 + date.getMinutes();
  return q.start < q.end ? cur >= q.start && cur < q.end : cur >= q.start || cur < q.end;
}

/** Claude Code stores transcripts in ~/.claude/projects/<cwd with non-alphanumerics replaced by '-'> */
function encodeProjectDir(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Does a ~/.claude/projects directory name belong to `cwd` (or a folder below it)?
 * Case-insensitive where the file system is (VS Code lower-cases Windows drive letters, Claude doesn't).
 */
function projectDirMatches(dirName, cwd, platform = process.platform) {
  const fold = (s) => (platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s);
  const d = fold(dirName);
  const p = fold(encodeProjectDir(path.isAbsolute(cwd) ? realPath(cwd) : cwd));
  return d === p || d.startsWith(p + '-');
}

function normalizePath(p, platform = process.platform) {
  if (!p) return '';
  let r = realPath(p);
  if (platform === 'win32' || platform === 'darwin') r = r.toLowerCase();
  return r;
}

function isPathInside(child, root, platform = process.platform) {
  if (!child || !root) return false;
  const c = normalizePath(child, platform);
  const r = normalizePath(root, platform);
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/** Is `name` a program cmd.exe can start (an absolute path, or on PATH with a PATHEXT extension)? */
function onWindowsPath(name, env, exists) {
  const key = (k) => Object.keys(env).find((x) => x.toUpperCase() === k);
  const exts = String(env[key('PATHEXT')] || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const candidates = (base) => (path.win32.extname(base) ? [base, ...exts.map((e) => base + e)] : exts.map((e) => base + e));
  if (/[\\/]/.test(name)) return candidates(name).some(exists);
  for (const dir of String(env[key('PATH')] || '').split(';')) {
    const d = dir.trim().replace(/^"|"$/g, '');
    if (d && candidates(path.win32.join(d, name)).some(exists)) return true;
  }
  return false;
}

/** PowerShell's normal start-up profiles, dot-sourced in this order once Claude has exited. */
const PS_PROFILES = 'foreach ($ctProfile in $PROFILE.AllUsersAllHosts, $PROFILE.AllUsersCurrentHost, $PROFILE.CurrentUserAllHosts, $PROFILE.CurrentUserCurrentHost) '
  + '{ if (Test-Path -LiteralPath $ctProfile) { . $ctProfile } }; Remove-Variable ctProfile -ErrorAction Ignore';

/**
 * Windows "fast launch": start Claude before the default shell's profile and VS Code's shell
 * integration load (~0.6–0.9 s measured). When Claude exits, the default shell carries on in the same
 * terminal. The terminal's root process is chosen so that VS Code's "running processes" check (used by
 * `terminal.integrated.confirmOnExit: hasChildProcesses`) sees Claude while it runs and nothing once
 * it has exited:
 * - PowerShell is the root itself (started without its profile, ~0.15 s), runs Claude through cmd
 *   (`claude` would resolve to an npm .ps1 shim that a Restricted execution policy refuses), then
 *   loads the profiles.
 * - cmd is the root itself and stays open (/k).
 * - Anything else (Git Bash, ...) runs under cmd: VS Code ignores a single `bash` child, and Git Bash's
 *   bin\bash.exe is only a launcher, so making it the root would hide a running Claude.
 * Returns null (= type into the default shell as usual) whenever cmd could get it wrong: cmd
 * metacharacters in the command line, a command cmd cannot find (a PowerShell alias or function, or a
 * PATH entry only the profile adds), no known default shell, or a UNC working directory (cmd cannot
 * use one and would start Claude in the Windows folder instead).
 * @param {{line: string, cwd?: string, shell?: string, comspec?: string, env: Record<string, string|undefined>, exists: (p: string) => boolean}} o
 * @returns {{shellPath: string, shellArgs: string} | null}
 */
function fastLaunchSpec({ line, cwd = '', shell, comspec, env, exists }) {
  if (!line || /[&|<>^%"()!]/.test(line) || !shell || /["%]/.test(shell)) return null;
  if (/^[\\/]{2}/.test(cwd)) return null;
  if (!onWindowsPath(line.split(/\s+/)[0], env, exists)) return null;
  const cmd = comspec || 'C:\\Windows\\System32\\cmd.exe';
  const name = path.win32.basename(shell).toLowerCase();
  // One string each: VS Code passes it verbatim on Windows instead of re-quoting each argument.
  if (name === 'pwsh.exe' || name === 'powershell.exe') {
    if (/['`$]/.test(line + cmd)) return null; // they go inside PowerShell single quotes
    return { shellPath: shell, shellArgs: `-NoLogo -NoProfile -NoExit -Command "try { & '${cmd}' /d /s /c '${line}' } finally { ${PS_PROFILES} }"` };
  }
  if (name === 'cmd.exe') return { shellPath: shell, shellArgs: `/s /k "${line}"` };
  // /s: cmd strips only the outermost quotes and runs the rest as written.
  const login = name === 'bash.exe' ? ' --login -i' : '';
  return { shellPath: cmd, shellArgs: `/d /s /c "${line} & "${shell}"${login}"` };
}

/**
 * Git Bash without fast launch: VS Code would start bin\bash.exe, a launcher whose only child is the
 * real bash, and it ignores a single `bash` child, so a running Claude would never count as running.
 * Start the real usr\bin\bash.exe instead, with what the launcher sets up.
 * @param {{shell?: string, env: Record<string, string|undefined>, exists: (p: string) => boolean}} o
 * @returns {{shellPath: string, shellArgs: string[], env: Record<string, string>} | null}
 */
const GIT_SYSTEMS = ['UCRT64', 'MINGW64', 'CLANGARM64', 'MINGW32'];

function gitBashSpec({ shell, env, exists }) {
  if (!shell || !/[\\/]bin[\\/]bash\.exe$/i.test(shell) || /[\\/]usr[\\/]bin[\\/]bash\.exe$/i.test(shell)) return null;
  const root = path.win32.dirname(path.win32.dirname(shell));
  const real = path.win32.join(root, 'usr', 'bin', 'bash.exe');
  if (!exists(real)) return null;
  // The launcher picks the environment its git was built for (newer installs: UCRT64), which decides PATH.
  const sys = env.MSYSTEM || GIT_SYSTEMS.find((s) => exists(path.win32.join(root, s.toLowerCase(), 'bin', 'git.exe')));
  if (!sys) return null;
  return { shellPath: real, shellArgs: ['--login'], env: { MSYSTEM: sys, CHERE_INVOKING: '1' } };
}

module.exports = {
  summarize, formatDuration, formatTokens, formatRelative,
  parseQuietHours, inQuietHours, encodeProjectDir, projectDirMatches, realPath, normalizePath, isPathInside,
  fastLaunchSpec, gitBashSpec, onWindowsPath,
};
