// Keeps the computer from idle-sleeping while a Claude session is working, by running the OS's own
// inhibitor (see core/keepAwake) as a child process. The display may still turn off; manual sleep
// and closing the lid are not affected. No native modules. On Windows the long-lived alert helper
// (host/winHelper) holds it when there is one, so keeping awake costs no process of its own.
const { spawn } = require('child_process');
const policy = require('../core/keepAwake');

/** Release the lock only after nothing has been working for this long (back-to-back turns). */
const RELEASE_DELAY_MS = 60 * 1000;

class KeepAwake {
  /**
   * @param {{log: {info: Function, warn: Function}, platform?: string, spawnImpl?: typeof spawn,
   *   helper?: import('./winHelper').WinHelper | null}} o
   */
  constructor({ log, platform = process.platform, spawnImpl = spawn, helper = null }) {
    this.helper = helper;
    this.viaHelper = false;
    this.log = log;
    this.platform = platform;
    this.spawn = spawnImpl;
    /** @type {import('child_process').ChildProcess | null} */ this.child = null;
    this.releaseTimer = null;
    this.unsupported = false;
    this.failures = 0;
  }

  get active() { return !!this.child || (this.viaHelper && !!this.helper?.usable); }

  /** @param {boolean} wanted  @param {number} [working] for the log */
  set(wanted, working = 0) {
    if (wanted) {
      if (this.releaseTimer) { clearTimeout(this.releaseTimer); this.releaseTimer = null; }
      if (!this.active) this.start(working);
    } else if (this.active && !this.releaseTimer) {
      this.releaseTimer = setTimeout(() => { this.releaseTimer = null; this.stop('no session is working'); }, RELEASE_DELAY_MS);
      this.releaseTimer.unref?.();
    }
  }

  start(working) {
    this.viaHelper = false;
    if (this.helper?.usable && this.helper.setAwake(true)) {
      this.viaHelper = true;
      this.log.info(`Keeping the computer awake (${working} Claude session(s) working)`);
      return;
    }
    if (this.unsupported) return;
    const c = policy.inhibitorCommand(this.platform, process.pid);
    if (!c) { this.unsupported = true; this.log.info(`Keep awake is not supported on ${this.platform}`); return; }
    let child;
    try {
      child = this.spawn(c.cmd, c.args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    } catch (e) {
      this.unsupported = true;
      this.log.warn(`Keep awake unavailable: ${e.message}`);
      return;
    }
    this.child = child;
    child.on('error', (e) => {
      if (this.child === child) this.child = null;
      this.unsupported = true; // e.g. caffeinate / systemd-inhibit missing; don't retry every tick
      this.log.warn(`Keep awake unavailable (${c.cmd}): ${e.message}`);
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (++this.failures >= 3) this.unsupported = true;
      this.log.warn(`Keep awake helper exited (${code})${this.unsupported ? '; giving up' : '; will retry while sessions are working'}`);
    });
    child.stdin?.on('error', () => {});
    this.log.info(`Keeping the computer awake (${working} Claude session(s) working)`);
  }

  stop(reason) {
    if (this.releaseTimer) { clearTimeout(this.releaseTimer); this.releaseTimer = null; }
    if (this.viaHelper) {
      this.viaHelper = false;
      this.helper.setAwake(false);
      this.log.info(`Computer may sleep again (${reason})`);
    }
    const child = this.child;
    if (!child) return;
    this.child = null;
    try { child.stdin?.end(); } catch {}
    try { child.kill(); } catch {}
    this.log.info(`Computer may sleep again (${reason})`);
  }

  dispose() { this.stop('extension stopped'); }
}

module.exports = { KeepAwake, RELEASE_DELAY_MS };
