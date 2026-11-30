// Claude terminals of this window: creation, re-adoption after reload, and session <-> terminal
// bindings. Bindings are always proven — a hook reported the terminal id (CLAUDE_TERMINAL_ID), or we
// launched `claude --resume <id>` ourselves — so they can be trusted for suppressing alerts.
const vscode = require('vscode');
const os = require('os');

const TERMINAL_NAME = 'Claude';
const ENV_TID = 'CLAUDE_TERMINAL_ID';
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;
const STORE_KEY = 'sessionTerminals';

function newTerminalId() {
  return `ct-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

class Terminals {
  /**
   * @param {{ctx: vscode.ExtensionContext, cfg: (k: string) => any, sessions: import('./sessions').SessionStore}} deps
   */
  constructor({ ctx, cfg, sessions }) {
    this.ctx = ctx;
    this.cfg = cfg;
    this.sessions = sessions;
    /** @type {Map<string, vscode.Terminal>} */ this.byId = new Map();
    /** @type {Map<vscode.Terminal, {id: string, cwd: string, sessionId?: string}>} */ this.info = new Map();
    this.lastActive = null;
  }

  /** Terminals that survived a window reload carry their id in the environment. */
  adoptExisting() {
    for (const t of vscode.window.terminals) {
      const id = t.creationOptions?.env?.[ENV_TID];
      if (id) this.adopt(t, id, t.creationOptions.cwd?.fsPath || t.creationOptions.cwd);
    }
  }

  adopt(t, id, cwd) {
    this.byId.set(id, t);
    this.info.set(t, { id, cwd });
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
      vscode.window.showErrorMessage('Invalid Claude session id.');
      return undefined;
    }
    const id = newTerminalId();
    const dir = cwd || this.defaultCwd();
    const t = vscode.window.createTerminal({
      name: this.uniqueName(),
      location: this.location(),
      iconPath: vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'terminal.svg'),
      cwd: dir,
      env: { [ENV_TID]: id },
    });
    this.adopt(t, id, dir);
    this.lastActive = t;
    if (resumeId) this.bind(resumeId, id);
    const base = (this.cfg('terminal.command') || 'claude').trim();
    const extra = (this.cfg('terminal.args') || '').trim();
    t.sendText([base, extra, ...args].filter(Boolean).join(' '));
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
      if (s) { s.terminalId = undefined; if (s.status === 'running') s.status = 'idle'; }
    }
    if (this.lastActive === t) this.lastActive = null;
    return info;
  }
}

module.exports = { Terminals, ENV_TID, TERMINAL_NAME };
