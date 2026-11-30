// Watches the hook events directory and hands every new event file, in order, to `onEvent`.
// All file-system access is asynchronous (the extension host is shared by every extension), scans
// never overlap, and files written before this window started are not replayed.
const fs = require('fs');
const path = require('path');
const hooks = require('../hooks');

const POLL_MS = 3000; // fs.watch misses events on some file systems (network drives, WSL, Docker)
const DEBOUNCE_MS = 50;
const GC_MS = 5 * 60 * 1000;
const EVENT_TTL_MS = 10 * 60 * 1000;
const MAX_READ_ATTEMPTS = 5;

class EventsWatcher {
  /**
   * @param {string} dir
   * @param {(tid: string, ev: object, key: string) => void} onEvent key = file name, identical in every window
   * @param {{error: (m: string) => void}} log
   */
  constructor(dir, onEvent, log) {
    this.dir = dir;
    this.onEvent = onEvent;
    this.log = log;
    this.seen = new Set();
    /** name -> failed reads (e.g. a file locked by antivirus on Windows); retried a few times */
    this.failures = new Map();
    this.running = false;
    this.gen = 0; // bumped by start/stop: an outdated start() never installs watchers
    this.scanning = false;
    this.again = false;
    this.watcher = null;
    this.timers = [];
    this.debounce = null;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    const gen = ++this.gen;
    try { await fs.promises.mkdir(this.dir, { recursive: true }); } catch {}
    let existing = [];
    try { existing = await fs.promises.readdir(this.dir); } catch {}
    if (!this.running || gen !== this.gen) return; // stopped (or restarted) while starting
    for (const n of existing) this.seen.add(n);
    try {
      this.watcher = fs.watch(this.dir, () => this.schedule());
      this.watcher.on('error', () => {});
    } catch {}
    this.timers.push(setInterval(() => this.scan(), POLL_MS), setInterval(() => this.gc(), GC_MS));
  }

  stop() {
    this.running = false;
    this.gen++;
    try { this.watcher?.close(); } catch {}
    this.watcher = null;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    clearTimeout(this.debounce);
  }

  schedule() {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.scan(), DEBOUNCE_MS);
  }

  async scan() {
    if (!this.running) return;
    if (this.scanning) { this.again = true; return; }
    this.scanning = true;
    try {
      let names;
      try { names = await fs.promises.readdir(this.dir); } catch { return; }
      const listed = new Set(names);
      for (const n of this.seen) if (!listed.has(n)) this.seen.delete(n);
      for (const n of this.failures.keys()) if (!listed.has(n)) this.failures.delete(n);
      const fresh = (await Promise.all(names
        .filter((n) => n.endsWith('.json') && !this.seen.has(n))
        .map(async (n) => {
          try { return { n, t: (await fs.promises.stat(path.join(this.dir, n))).mtimeMs }; } catch { return null; }
        })))
        .filter(Boolean)
        .sort((a, b) => a.t - b.t || a.n.localeCompare(b.n));
      for (const { n } of fresh) {
        let text;
        try {
          text = await fs.promises.readFile(path.join(this.dir, n), 'utf-8');
        } catch {
          // Retry on the next scan; give up after a few attempts so a broken file can't block forever.
          const tries = (this.failures.get(n) || 0) + 1;
          if (tries < MAX_READ_ATTEMPTS) { this.failures.set(n, tries); continue; }
        }
        this.failures.delete(n);
        this.seen.add(n);
        const parsed = text === undefined ? null : hooks.parseHookLine(text.trim());
        if (!parsed || !this.running) continue;
        try { this.onEvent(parsed.tid, parsed.event, n); } catch (e) { this.log.error(`Hook event failed: ${e.message}`); }
      }
    } finally {
      this.scanning = false;
      if (this.again) { this.again = false; this.scan(); }
    }
  }

  /** The hook command deletes files older than an hour itself; keep the directory small in between. */
  async gc() {
    let names;
    try { names = await fs.promises.readdir(this.dir); } catch { return; }
    const now = Date.now();
    await Promise.all(names.map(async (n) => {
      const f = path.join(this.dir, n);
      try { if (now - (await fs.promises.stat(f)).mtimeMs > EVENT_TTL_MS) await fs.promises.unlink(f); } catch {}
    }));
  }
}

module.exports = { EventsWatcher };
