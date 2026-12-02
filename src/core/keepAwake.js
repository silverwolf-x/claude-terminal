// Keep-awake policy (pure). Which sessions justify holding off idle sleep, and the per-platform
// command that does it. The host module spawns that command while the answer is "yes".

/** A running turn with no hook event and no transcript write for this long is treated as dead. */
const STALE_MS = 30 * 60 * 1000;
/**
 * The same, between turns while background tasks run: a background shell (a download, a build) or
 * a Monitor writes no transcript while it runs, and its finish arrives only as the next turn.
 */
const BACKGROUND_STALE_MS = 4 * 3600 * 1000;

/** ES_CONTINUOUS | ES_SYSTEM_REQUIRED — no ES_DISPLAY_REQUIRED, so the screen may still turn off. */
const WIN_SCRIPT = [
  "$k = Add-Type -Name P -Namespace ClaudeTerminal -PassThru -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
  '[void]$k::SetThreadExecutionState([uint32]2147483649)',
  // Hold until our stdin closes: on stop, or when the extension host dies for any reason.
  '[void][Console]::In.ReadToEnd()',
].join('; ');

/**
 * Command that blocks idle (not manual / lid) sleep until it is killed or its stdin closes.
 * @param {string} platform process.platform
 * @param {number} pid the extension host, so macOS releases even if we crash
 * @returns {{cmd: string, args: string[]} | null}
 */
function inhibitorCommand(platform, pid) {
  switch (platform) {
    case 'win32':
      return {
        cmd: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64')],
      };
    case 'darwin':
      return { cmd: 'caffeinate', args: ['-i', '-w', String(pid)] };
    case 'linux':
      return { cmd: 'systemd-inhibit', args: ['--what=idle', '--who=Claude Terminal', '--why=A Claude session is working', '--mode=block', 'cat'] };
    default:
      return null;
  }
}

/**
 * Sessions that are working right now: a turn in progress, or background tasks (subagents,
 * background shells, Monitors) still running after the turn stopped. The alert status is not the
 * test: a turn that ended with work still running in the background may well have alerted "done".
 * @param {Iterable<{id: string, status: string, updatedAt: number, terminalId?: string, file?: string, turn?: {turnOpen?: boolean, bgRunning?: number, bgSince?: number}}>} sessions
 * @param {{now: number, terminalAlive: (tid: string) => boolean, mtimeOf: (file: string) => number, staleMs?: number, backgroundStaleMs?: number}} o
 *   mtimeOf: last write to the session's transcript or its subagents' transcripts
 * @returns {string[]} ids
 */
function workingSessions(sessions, { now, terminalAlive, mtimeOf, staleMs = STALE_MS, backgroundStaleMs = BACKGROUND_STALE_MS }) {
  const ids = [];
  for (const s of sessions) {
    const inTurn = s.status === 'running' || !!s.turn?.turnOpen; // open turn: e.g. a permission was approved
    const background = (s.turn?.bgRunning || 0) > 0;
    if (!inTurn && !background) continue;
    if (s.terminalId && !terminalAlive(s.terminalId)) continue; // its terminal was closed: Claude is gone
    const last = Math.max(s.updatedAt || 0, s.turn?.bgSince || 0, s.file ? mtimeOf(s.file) || 0 : 0);
    if (now - last > (background ? Math.max(staleMs, backgroundStaleMs) : staleMs)) continue; // crashed or killed without a hook
    ids.push(s.id);
  }
  return ids;
}

module.exports = { STALE_MS, BACKGROUND_STALE_MS, WIN_SCRIPT, inhibitorCommand, workingSessions };
