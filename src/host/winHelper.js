// Runs the Windows alert helper (see core/winHelper): started on first use or when a turn starts
// (warm), so the alert at the end of the turn costs milliseconds instead of a powershell.exe cold
// start. Exits after a few idle minutes, unless it is holding off sleep. Whenever it can't do a job
// (not started yet is fine; failed to start, crashed, gave up) the caller's one-shot fallback runs.
const { spawn } = require('child_process');
const proto = require('../core/winHelper');

const IDLE_MS = 5 * 60 * 1000;
/** A helper that leaves a request unanswered this long is hung: killed, its jobs done the slow way. */
const REPLY_TIMEOUT_MS = 10 * 1000;
/** Unexpected exits before we stop trying for this session of VS Code. */
const MAX_FAILURES = 3;

class WinHelper {
  /**
   * @param {{log: {info: Function, warn: Function, debug?: Function}, spawnImpl?: typeof spawn, idleMs?: number, replyTimeoutMs?: number}} o
   */
  constructor({ log, spawnImpl = spawn, idleMs = IDLE_MS, replyTimeoutMs = REPLY_TIMEOUT_MS }) {
    this.log = log;
    this.spawn = spawnImpl;
    this.idleMs = idleMs;
    this.replyTimeoutMs = replyTimeoutMs;
    this.watchdog = null;
    /** @type {import('child_process').ChildProcess | null} */ this.child = null;
    this.ready = false;
    this.broken = false;
    this.failures = 0;
    this.nextId = 0;
    /** id -> {label, at, fallback} until the helper answers */
    this.inflight = new Map();
    this.awake = false;
    this.idleTimer = null;
    this.disposed = false;
  }

  get usable() { return !this.broken && !this.disposed; }

  /** Start now (if not running) so the next request is fast. */
  warm() {
    if (!this.usable) return;
    this.ensure();
    this.touch();
  }

  /**
   * @param {object} req a core/winHelper request ({op: 'play' | 'notify' | 'remove' | 'speak', ...})
   * @param {string} label for the log
   * @param {() => void} fallback runs instead when the helper can't do it
   */
  request(req, label, fallback) {
    if (!this.usable || !this.ensure()) { fallback(); return; }
    const id = ++this.nextId;
    this.inflight.set(id, { label, at: Date.now(), fallback });
    this.write(id, req);
    this.touch();
    this.armWatchdog();
  }

  armWatchdog() {
    if (this.watchdog || !this.inflight.size) return;
    const oldest = Math.min(...[...this.inflight.values()].map((j) => j.at));
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      const child = this.child;
      if (child && this.inflight.size && Date.now() - Math.min(...[...this.inflight.values()].map((j) => j.at)) >= this.replyTimeoutMs) {
        this.onExit(child, `did not answer within ${this.replyTimeoutMs / 1000} s`);
      } else this.armWatchdog();
    }, Math.max(0, oldest + this.replyTimeoutMs - Date.now()));
    this.watchdog.unref?.();
  }

  /** Hold off idle sleep (or let go). The helper stays alive while holding. */
  setAwake(on) {
    this.awake = !!on;
    if (!this.usable) return false;
    if (this.child) this.write(++this.nextId, { op: 'awake', on: this.awake });
    else if (!on) return true;
    else if (!this.ensure()) return false; // a fresh helper is told to hold as it starts
    this.touch();
    return true;
  }

  ensure() {
    if (this.child) return true;
    const c = proto.command();
    let child;
    try {
      child = this.spawn(c.cmd, c.args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch (e) {
      this.giveUp(`could not start: ${e.message}`);
      return false;
    }
    this.child = child;
    this.ready = false;
    const started = Date.now();
    let buf = '';
    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (d) => {
      buf += d;
      for (let k = buf.indexOf('\n'); k >= 0; k = buf.indexOf('\n')) {
        this.onLine(buf.slice(0, k), started);
        buf = buf.slice(k + 1);
      }
    });
    child.stdin?.on('error', () => {});
    child.on('error', (e) => { if (this.child === child) this.onExit(child, `error: ${e.message}`); });
    child.on('exit', (code) => { if (this.child === child) this.onExit(child, `exited (${code})`); });
    if (this.awake) this.write(++this.nextId, { op: 'awake', on: true }); // a restart keeps holding
    return true;
  }

  write(id, req) {
    try { this.child.stdin.write(proto.encode(id, req)); } catch {}
  }

  onLine(line, started) {
    const r = proto.parseReply(line);
    if (!r) return;
    if ('ready' in r) {
      this.ready = true;
      this.log.info(`Alert helper ready in ${Date.now() - started} ms`);
      return;
    }
    const job = this.inflight.get(r.id);
    this.inflight.delete(r.id);
    if (!this.inflight.size) { clearTimeout(this.watchdog); this.watchdog = null; }
    if (!job) return;
    if (r.ok) this.log.debug?.(`${job.label}: ${Date.now() - job.at} ms via the alert helper`);
    else this.log.warn(`${job.label} failed: ${r.error}`);
  }

  onExit(child, why) {
    this.child = null;
    this.ready = false;
    clearTimeout(this.idleTimer);
    clearTimeout(this.watchdog);
    this.watchdog = null;
    try { child.kill(); } catch {}
    const lost = [...this.inflight.values()];
    this.inflight.clear();
    if (this.disposed) return;
    if (++this.failures >= MAX_FAILURES) this.giveUp(why);
    else this.log.warn(`Alert helper ${why}`);
    for (const job of lost) job.fallback(); // jobs it never answered still happen, the slow way
    if (this.awake && this.usable) this.ensure();
  }

  giveUp(why) {
    this.broken = true;
    this.log.warn(`Alert helper ${why}; using one-off processes from now on`);
  }

  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.idle(), this.idleMs);
    this.idleTimer.unref?.();
  }

  idle() {
    if (this.awake || this.inflight.size) { this.touch(); return; }
    this.close();
  }

  close() {
    clearTimeout(this.idleTimer);
    const child = this.child;
    if (!child) return;
    this.child = null; // detached: its exit is expected, and a new request starts a new helper
    this.ready = false;
    try { child.stdin.end(); } catch {} // the helper exits at end of input
    const kill = setTimeout(() => { try { child.kill(); } catch {} }, 5000);
    kill.unref?.();
  }

  dispose() {
    clearTimeout(this.watchdog);
    this.disposed = true;
    this.awake = false;
    this.close();
  }
}

module.exports = { WinHelper, IDLE_MS, REPLY_TIMEOUT_MS };
