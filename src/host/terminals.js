// Claude terminals of this window: creation, re-adoption after reload, and session <-> terminal
// bindings. Bindings are always proven — a hook reported the terminal id (CLAUDE_TERMINAL_ID), or we
// launched `claude --resume <id>` ourselves — so they can be trusted for suppressing alerts.
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const util = require('../util');
const l10n = require('../l10n');

/** Never translated: adoptExisting() recognises Claude terminals by this name after a reload. */
const TERMINAL_NAME = 'Claude';
const ENV_TID = 'CLAUDE_TERMINAL_ID';
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;
const STORE_KEY = 'sessionTerminals';
const PID_KEY = 'terminalPids';
const PID_TTL_MS = 7 * 24 * 3600 * 1000; // a shell pid can be reused by an unrelated terminal later

function newTerminalId() {
  return `ct-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

class Terminals {
  /**
   * @param {{ctx: vscode.ExtensionContext, cfg: (k: string) => any, sessions: import('./sessions').SessionStore, platform?: string}} deps
   */
  constructor({ ctx, cfg, sessions, platform = process.platform }) {
    this.platform = platform;
    this.ctx = ctx;
    this.cfg = cfg;
    this.sessions = sessions;
    /** @type {Map<string, vscode.Terminal>} */ this.byId = new Map();
    /** @type {Map<vscode.Terminal, {id: string, cwd: string, sessionId?: string}>} */ this.info = new Map();
    this.lastActive = null;
  }

  /** Re-adopt our terminals after a window reload (also call for terminals that open later). */
  async adoptExisting() {
    await Promise.all(vscode.window.terminals.map((t) => this.readopt(t)));
  }

  /**
   * A terminal created in this session still carries its id in `creationOptions.env`. One that VS Code
   * revived after a reload does not (empty creationOptions), but its shell keeps running, so the
   * process id we remembered at creation identifies it.
   * @returns {Promise<boolean>} adopted
   */
  async readopt(t) {
    if (this.info.has(t)) return false;
    const id = t.creationOptions?.env?.[ENV_TID];
    if (id) {
      this.adopt(t, id, t.creationOptions.cwd?.fsPath || t.creationOptions.cwd);
      return true;
    }
    let pid;
    try { pid = await t.processId; } catch {}
    const known = pid && this.ctx.workspaceState.get(PID_KEY, {})[pid];
    if (!known?.tid || this.byId.has(known.tid) || this.info.has(t)) return false;
    this.adopt(t, known.tid, known.cwd, false);
    return true;
  }

  /** Open terminals named like ours ("Claude", "Claude (2)", or renamed "Claude …") we can't identify. */
  orphans() {
    return vscode.window.terminals.filter((t) => !this.info.has(t) && /^Claude\b/.test(t.name));
  }

  /**
   * Last resort for a revived terminal we have no pid for (created by an older version, or the pid
   * record expired): a hook from an unknown terminal id, for this window's workspace, while exactly
   * one unrecognised Claude terminal is open here, can only come from that terminal.
   * @returns {boolean} adopted
   */
  adoptOrphan(tid, cwd) {
    if (!tid || this.byId.has(tid)) return false;
    const orphans = this.orphans();
    if (orphans.length !== 1) return false;
    this.adopt(orphans[0], tid, cwd);
    return true;
  }

  adopt(t, id, cwd, remember = true) {
    this.byId.set(id, t);
    this.info.set(t, { id, cwd });
    if (remember) this.rememberPid(t, id, cwd);
  }

  /** Remember shell pid -> terminal id, so the terminal is recognised again after a reload. */
  async rememberPid(t, id, cwd) {
    let pid;
    try { pid = await t.processId; } catch {}
    if (!pid) return;
    const now = Date.now();
    const map = {};
    for (const [k, v] of Object.entries(this.ctx.workspaceState.get(PID_KEY, {}))) if (now - (v?.at || 0) < PID_TTL_MS && v?.tid !== id) map[k] = v;
    map[pid] = { tid: id, cwd, at: now };
    await this.ctx.workspaceState.update(PID_KEY, map);
  }

  has(tid) { return this.byId.has(tid); }
  get(tid) { return this.byId.get(tid); }
  infoOf(t) { return this.info.get(t); }
  cwds() { return [...this.info.values()].map((i) => i.cwd).filter(Boolean); }
  live() { return vscode.window.terminals.filter((t) => this.info.has(t)); }

  forSession(sid) {
    const tid = this.sessions.get(sid)?.terminalId;
    return tid ? this.byId.get(tid) : undefined;
  }

  bind(sid, tid) {
    const t = this.byId.get(tid);
    if (!t) return;
    const s = this.sessions.ensure(sid);
    s.cwd ||= this.info.get(t).cwd;
    for (const i of this.info.values()) if (i.sessionId === sid && i.id !== tid) i.sessionId = undefined;
    for (const o of this.sessions.values()) if (o.terminalId === tid && o.id !== sid) o.terminalId = undefined;
    this.info.get(t).sessionId = sid;
    s.terminalId = tid;
    const map = { ...this.ctx.workspaceState.get(STORE_KEY, {}) };
    for (const [k, v] of Object.entries(map)) if (v?.tid === tid || !this.byId.has(v?.tid)) delete map[k];
    map[sid] = { tid };
    this.ctx.workspaceState.update(STORE_KEY, map);
  }

  /** Claude exited in the session's terminal: the terminal (a plain shell now) no longer runs it. */
  unbind(sid) {
    const s = this.sessions.get(sid);
    if (!s?.terminalId) return;
    const t = this.byId.get(s.terminalId);
    if (t && this.info.get(t)?.sessionId === sid) this.info.get(t).sessionId = undefined;
    s.terminalId = undefined;
    const map = { ...this.ctx.workspaceState.get(STORE_KEY, {}) };
    if (map[sid]) { delete map[sid]; this.ctx.workspaceState.update(STORE_KEY, map); }
  }

  /** Re-apply bindings saved before a window reload, for sessions known again. */
  restoreBindings() {
    for (const [sid, b] of Object.entries(this.ctx.workspaceState.get(STORE_KEY, {}))) {
      if (b?.tid && this.byId.has(b.tid) && this.sessions.get(sid)) this.bind(sid, b.tid);
    }
  }

  location() {
    if (this.cfg('terminal.location') === 'panel') return vscode.TerminalLocation.Panel;
    const hasEditors = vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => !(t.input instanceof vscode.TabInputTerminal)));
    return hasEditors && this.cfg('terminal.openToSide') ? { viewColumn: vscode.ViewColumn.Beside } : vscode.TerminalLocation.Editor;
  }

  defaultCwd() {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const folder = (uri && vscode.workspace.getWorkspaceFolder(uri)) || vscode.workspace.workspaceFolders?.[0];
    return folder?.uri.fsPath || os.homedir();
  }

  uniqueName() {
    const used = new Set(vscode.window.terminals.map((t) => t.name));
    if (!used.has(TERMINAL_NAME)) return TERMINAL_NAME;
    for (let i = 2; ; i++) if (!used.has(`${TERMINAL_NAME} (${i})`)) return `${TERMINAL_NAME} (${i})`;
  }

  /** @param {{args?: string[], cwd?: string, resumeId?: string}} [o] */
  create({ args = [], cwd, resumeId } = {}) {
    if (resumeId && !SESSION_ID_RE.test(resumeId)) {
      vscode.window.showErrorMessage(l10n.t('Invalid Claude session id.'));
      return undefined;
    }
    const id = newTerminalId();
    const dir = cwd || this.defaultCwd();
    const base = (this.cfg('terminal.command') || 'claude').trim();
    const extra = (this.cfg('terminal.args') || '').trim();
    const line = [base, extra, ...args].filter(Boolean).join(' ');
    const fast = this.platform === 'win32' && this.cfg('terminal.fastLaunch')
      ? util.fastLaunchSpec({ line, cwd: dir, shell: vscode.env.shell, comspec: process.env.ComSpec, env: process.env, exists: (p) => fs.existsSync(p) })
      : null;
    const bash = !fast && this.platform === 'win32' ? util.gitBashSpec({ shell: vscode.env.shell, env: process.env, exists: (p) => fs.existsSync(p) }) : null;
    const t = vscode.window.createTerminal({
      name: this.uniqueName(),
      location: this.location(),
      iconPath: vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'terminal.svg'),
      cwd: dir,
      ...(fast || {}),
      ...(bash ? { shellPath: bash.shellPath, shellArgs: bash.shellArgs } : {}),
      env: { ...bash?.env, [ENV_TID]: id },
      // The Python extension types `& .venv\Scripts\Activate.ps1` into every new terminal it sees,
      // late on first launch, so it lands in Claude's prompt. It skips hideFromUser terminals; the
      // show() below surfaces this one at its location as usual.
      hideFromUser: true,
    });
    this.adopt(t, id, dir);
    this.lastActive = t;
    if (resumeId) this.bind(resumeId, id);
    if (!fast) t.sendText(line);
    t.show(false);
    return t;
  }

  show(t) {
    t.show(false);
    this.lastActive = t;
  }

  preferred() {
    const list = this.live();
    return this.lastActive && list.includes(this.lastActive) ? this.lastActive : list[list.length - 1];
  }

  /**
   * True only if we *know* the user is looking at this session's terminal. The panel never counts:
   * VS Code keeps activeTerminal set even when the panel is hidden.
   */
  isLookingAt(sid) {
    if (!vscode.window.state.focused || this.cfg('terminal.location') === 'panel') return false;
    const bound = this.forSession(sid);
    if (!bound || vscode.window.activeTerminal !== bound) return false;
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    return !!tab && tab.input instanceof vscode.TabInputTerminal;
  }

  /** @returns {{id: string, sessionId?: string} | undefined} what the closed terminal was */
  closed(t) {
    const info = this.info.get(t);
    if (info) {
      this.byId.delete(info.id);
      this.info.delete(t);
      const s = info.sessionId && this.sessions.get(info.sessionId);
      if (s) {
        s.terminalId = undefined;
        if (s.status === 'running' || s.status === 'attention') s.status = 'idle';
        s.turn = {}; // nothing runs it any more: no open turn, no wait
      }
    }
    if (this.lastActive === t) this.lastActive = null;
    return info;
  }
}

module.exports = { Terminals, ENV_TID, TERMINAL_NAME };
