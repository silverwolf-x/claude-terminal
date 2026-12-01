// Known Claude sessions. Live state comes from hook events; the list of recent sessions (title,
// cwd, branch) is filled in by an async scan of transcript *heads* — never their full contents.
const fs = require('fs');
const path = require('path');
const util = require('../util');
const head = require('../core/transcriptHead');

const MAX_LISTED = 50;
const HEAD_READ_CONCURRENCY = 8;

/**
 * @typedef {{
 *   id: string, file?: string, cwd?: string, title?: string, branch?: string,
 *   status: 'idle'|'running'|'done'|'attention', message?: string, updatedAt: number,
 *   terminalId?: string, turn: import('../core/hookEvents').Turn,
 *   elsewhereAt?: number, elsewhere?: 'window'|'outside'|'unknown',
 * }} Session
 *   elsewhere(At): the last hook event came from outside this window — another window's Claude
 *   terminal, a terminal Claude Terminal did not start, or an unidentified (probably revived) one here.
 */

class SessionStore {
  constructor() {
    /** @type {Map<string, Session>} */ this.map = new Map();
  }

  get(id) { return this.map.get(id); }
  values() { return this.map.values(); }
  delete(id) { this.map.delete(id); }

  /** @returns {Session} */
  ensure(id, { cwd, file } = {}) {
    let s = this.map.get(id);
    if (!s) {
      s = { id, status: 'idle', updatedAt: Date.now(), turn: {} };
      this.map.set(id, s);
    }
    if (cwd) s.cwd = cwd;
    if (file) s.file = file;
    return s;
  }

  /**
   * Add recently active sessions from disk (no alerts, never overrides live state).
   * @param {{projectsDir: string, since: number, folders: string[] | null, inScope: (cwd: string) => boolean}} o
   *   folders: workspace folders for a cheap directory-name pre-filter (null = no filter)
   */
  async loadRecent({ projectsDir, since, folders, inScope }) {
    let dirs;
    try { dirs = (await fs.promises.readdir(projectsDir, { withFileTypes: true })).filter((d) => d.isDirectory()); } catch { return 0; }
    const files = [];
    await Promise.all(dirs.map(async (d) => {
      const dir = path.join(projectsDir, d.name);
      // Claude names the directory after the cwd; when that clearly names one of our folders we can
      // trust it. Otherwise (other projects, or long paths that Claude shortened) the head decides.
      const named = !folders || folders.some((f) => util.projectDirMatches(d.name, f));
      let names;
      try { names = await fs.promises.readdir(dir); } catch { return; }
      await Promise.all(names.filter((n) => n.endsWith('.jsonl')).map(async (n) => {
        const file = path.join(dir, n);
        try {
          const st = await fs.promises.stat(file);
          if (st.mtimeMs >= since && st.size > 0) files.push({ file, mtime: st.mtimeMs, named });
        } catch {}
      }));
    }));
    files.sort((a, b) => b.mtime - a.mtime);

    let added = 0;
    const queue = files.slice(0, MAX_LISTED * 2);
    const worker = async () => {
      for (let f = queue.shift(); f && added < MAX_LISTED; f = queue.shift()) {
        const d = head.describe(await head.readHead(f.file));
        if (d.nonInteractive || (!f.named && !(d.cwd && inScope(d.cwd)))) continue;
        if (f.named && d.cwd && !inScope(d.cwd)) continue;
        const id = path.basename(f.file, '.jsonl');
        const known = this.map.has(id);
        const s = this.ensure(id, { cwd: d.cwd || undefined, file: f.file });
        if (d.branch) s.branch = d.branch;
        if (d.title && !s.title) s.title = d.title;
        if (!known) s.updatedAt = f.mtime;
        added++;
      }
    };
    await Promise.all(Array.from({ length: HEAD_READ_CONCURRENCY }, worker));
    return added;
  }

  /** Forget sessions that are old and nobody needs (bounded memory in long-running windows). */
  prune(since, keep) {
    for (const [id, s] of [...this.map]) if (s.updatedAt < since && !keep(id)) this.map.delete(id);
  }
}

module.exports = { SessionStore };
