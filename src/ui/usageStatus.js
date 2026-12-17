// Status bar item: today's token usage (all sessions) with a cost estimate, the plan limits
// (5-hour / weekly windows) of the Claude subscription tokens configured in ~/.claude, and the
// rate limits left on its Claude Platform API keys (ANTHROPIC_API_KEY).
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const util = require('../util');
const l10n = require('../l10n');
const limits = require('../core/limits');
const { UsageTracker, dayStart } = require('../usage');
const { PriceBook } = require('../pricing');

const REFRESH_COMMAND = 'claude-terminal.refreshUsage';
/** A click can force a limit check, but not more often than this. */
const MIN_FORCED_GAP_MS = 10 * 1000;
/** Each check is one tiny request per token; beyond this many the footer says how many were left out. */
const MAX_TOKENS = 20;
const kinds = () => [
  ['input', l10n.t({ message: 'Input', comment: 'Token kind' })],
  ['output', l10n.t({ message: 'Output', comment: 'Token kind' })],
  ['cacheRead', l10n.t({ message: 'Cache read', comment: 'Token kind' })],
  ['cacheWrite', l10n.t({ message: 'Cache write', comment: 'Token kind' })],
];

const money = (x) => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** At most n characters (escaped for a table cell): long names and messages must not widen a column. */
const clip = (s, n) => cell(String(s).length > n ? `${String(s).slice(0, n - 1)}…` : s);
const pct = (u) => `${Math.min(100, Math.max(0, Math.round(u * 100)))}%`;
/** Escape text placed inside a markdown table cell. */
const cell = (s) => String(s).replace(/([\\|*_`[\]<>])/g, '\\$1');
/** A limit window's state, by the same thresholds that tint the status bar item. */
const levelOf = (w) => (w.status === 'rejected' || w.utilization >= 0.98 ? 'error'
  : w.status === 'allowed_warning' || w.utilization >= 0.9 ? 'warning' : 'ok');
/** Share used, never by color alone: a warning or a reached limit gets its icon in front. */
const pctCell = (w) => `${({ error: '$(error) ', warning: '$(warning) ', ok: '' })[levelOf(w)]}${pct(w.utilization)}`;
const FILL = { ok: 'charts-blue', warning: 'charts-yellow', error: 'charts-red' };
const METER_CELLS = 6;
/**
 * A meter: solid cells in the theme's chart color (yellow / red once a limit is near / reached), the
 * empty part in the border color, so it follows light and dark themes. Hovers only allow inline
 * `color:` with a hex or a `--vscode-*` variable on a span.
 */
const meter = (fraction, level = 'ok', cells = METER_CELLS) => {
  const full = limits.filledCells(fraction, cells);
  const run = (n, color) => (n ? `<span style="color:var(--vscode-${color});">${'█'.repeat(n)}</span>` : '');
  return run(full, FILL[level]) + run(cells - full, 'editorHoverWidget-border');
};
/** A short model name: no gateway prefix, no `claude-`, no date suffix (`sonnet-4-5`), at most 20 characters. */
const modelName = (m) => clip(String(m).replace(/^.*\//, '').replace(/^claude-/, '').replace(/-\d{8}$/, ''), 20);
/** The window closest to its limit. */
const fullest = (ws) => ws.reduce((a, b) => (!a || b.utilization > a.utilization ? b : a), null);
/** The API-key window with the least left. */
const tightest = (ws) => fullest(ws);
/** `five_hour` / `seven_day` (representative claim) → window id `5h` / `7d`. */
const claimToWindow = (c) => String(c || '').replace(/^five_hour/, '5h').replace(/^seven_day/, '7d');

class UsageStatus {
  /**
   * @param {string} projectsDir ~/.claude/projects
   * @param {(key: string) => any} cfg
   * @param {vscode.LogOutputChannel} log
   * @param {string} priceCacheFile where the downloaded price table is cached
   */
  constructor(projectsDir, cfg, log, priceCacheFile) {
    this.cfg = cfg;
    this.log = log;
    this.claudeDir = path.dirname(projectsDir);
    this.tracker = new UsageTracker(projectsDir);
    this.prices = new PriceBook(priceCacheFile);
    this.item = vscode.window.createStatusBarItem('claudeTerminal.usage', vscode.StatusBarAlignment.Right, 998);
    this.item.name = l10n.t('Claude Usage');
    this.item.command = REFRESH_COMMAND;
    this.dirty = true;
    this.day = 0;
    this.busy = false;
    this.rerun = false;
    this.totals = null;
    /** @type {{name: string, active: boolean, ok: boolean, windows?: object[], representative?: string, error?: string, checkedAt: number}[]} */
    this.limits = [];
    /** Claude Platform keys: per-minute allowance left (requests, tokens) and when it refills. */
    this.apiLimits = [];
    this.limitsAt = 0;
    this.limitsBusy = false;
    this.limitsTimer = null;
    this.limitsEvery = 0;
    this.limitsSkipped = 0;
  }

  markDirty() {
    this.dirty = true;
  }

  async update(force = false) {
    this.syncLimitsTimer();
    if (!this.cfg('usage.showInStatusBar')) { this.item.hide(); return; }
    const today = dayStart();
    if (today !== this.day) force = true; // rolled over midnight
    if (!this.dirty && !force) return;
    if (this.busy) { this.rerun = true; return; }
    this.busy = true;
    this.dirty = false;
    this.refreshPrices();
    if (!this.limitsAt) this.refreshLimits();
    try {
      const t = await this.tracker.compute(new Date(), this.cfg('usage.customPricing') || {}, this.priceTable());
      this.day = today;
      this.render(t);
    } catch (e) {
      this.dirty = true;
      this.log.warn(`Usage calc failed: ${e.message}`);
    } finally {
      this.busy = false;
      if (this.rerun) { this.rerun = false; this.dirty = true; this.update(true); }
    }
  }

  // ── prices ──

  /** The live snapshot table, unless the user turned live prices off (empty pricingUrl). */
  priceTable() {
    return this.cfg('usage.pricingUrl') ? this.prices.table : null;
  }

  /** Background refresh (at most daily, retried hourly on failure); re-renders when new prices arrive. */
  refreshPrices() {
    const url = String(this.cfg('usage.pricingUrl') || '').trim();
    if (!url || !this.cfg('usage.showCost')) return;
    this.prices.refresh(url).then((changed) => {
      if (changed) { this.log.info(`Prices updated: ${Object.keys(this.prices.table).length} models (official vendor prices)`); this.dirty = true; this.update(true); }
      else if (this.prices.lastError) this.log.warn(`Price snapshot download failed (${this.prices.lastError}); using ${this.prices.table ? 'cached' : 'built-in'} prices`);
    });
  }

  // ── plan limits ──

  /** (Re)arm the periodic limit check when the settings changed. */
  syncLimitsTimer() {
    const mins = this.cfg('usage.showLimits') ? Math.max(0, Number(this.cfg('usage.limitsRefreshMinutes')) || 0) : 0;
    if (mins === this.limitsEvery) return;
    clearInterval(this.limitsTimer);
    this.limitsTimer = null;
    this.limitsEvery = mins;
    if (mins > 0) {
      this.limitsTimer = setInterval(() => this.refreshLimits(), Math.max(1, mins) * 60 * 1000);
      this.limitsTimer.unref?.();
    }
    if (!this.cfg('usage.showLimits') && (this.limits.length || this.apiLimits.length)) { this.limits = []; this.apiLimits = []; if (this.totals) this.render(this.totals); }
  }

  async readTokens() {
    const read = async (f) => { try { return JSON.parse(await fs.promises.readFile(path.join(this.claudeDir, f), 'utf-8')); } catch { return null; } };
    const settings = await read('settings.json');
    const env = process.env;
    return {
      tokens: limits.findTokens({ settings, credentials: await read('.credentials.json'), env }),
      apiKeys: limits.findApiKeys({ settings, env }),
      // a model the user works with: limits are per model class
      model: settings?.env?.ANTHROPIC_MODEL || env.ANTHROPIC_MODEL || settings?.model,
    };
  }

  /** Check every configured subscription token (in parallel). `force`: an explicit click. */
  async refreshLimits(force = false) {
    if (!this.cfg('usage.showLimits') || this.limitsBusy) return;
    if (force && Date.now() - this.limitsAt < MIN_FORCED_GAP_MS) return;
    this.limitsBusy = true;
    try {
      const { tokens: all, apiKeys: allKeys, model } = await this.readTokens();
      this.limitsSkipped = Math.max(0, all.length - MAX_TOKENS) + Math.max(0, allKeys.length - MAX_TOKENS);
      [this.limits, this.apiLimits] = await Promise.all([
        Promise.all(all.slice(0, MAX_TOKENS).map(async (t) => ({ name: t.name, active: !!t.active, ...(await limits.probeLimits(t.token)) }))),
        Promise.all(allKeys.slice(0, MAX_TOKENS).map(async (t) => ({ name: t.name, active: !!t.active, ...(await limits.probeApiKey(t.token, { model })) }))),
      ]);
      for (const r of [...this.limits, ...this.apiLimits]) if (!r.ok) this.log.warn(`Plan limits for ${r.name}: ${r.error}`);
    } catch (e) {
      this.log.warn(`Plan limits check failed: ${e.message}`);
    } finally {
      this.limitsAt = Date.now();
      this.limitsBusy = false;
    }
    if (this.totals) this.render(this.totals);
  }

  /**
   * What the status bar shows: the in-use API key's tightest allowance (Claude Code prefers an API
   * key over a subscription), else the window that limits the in-use subscription token
   * (Anthropic's "representative claim").
   * @returns {{id: string, utilization: number, status?: string, api?: boolean} | null}
   */
  bindingWindow() {
    const k = this.apiLimits.find((x) => x.active && x.ok);
    if (k) return { ...tightest(k.windows), api: true };
    const r = this.limits.find((x) => x.active && x.ok);
    if (!r) return null;
    return r.windows.find((w) => w.id === claimToWindow(r.representative)) || r.windows[0];
  }

  // ── rendering ──

  render(t) {
    this.totals = t;
    const fmt = util.formatTokens;
    const tokens = t.input + t.output + t.cacheRead + t.cacheWrite;
    const showCost = this.cfg('usage.showCost') && t.cost > 0;
    const w = this.bindingWindow();

    this.item.text = `$(pulse) ${fmt(tokens)}${showCost ? ` · ${money(t.cost)}` : ''}${w ? ` · ${w.api ? l10n.t('API {0} left', pct(1 - w.utilization)) : `${w.id} ${pct(w.utilization)}`}` : ''}`;
    this.item.backgroundColor = w && (w.status === 'rejected' || w.utilization >= 0.98)
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : w && (w.status === 'allowed_warning' || w.utilization >= 0.9) ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;

    const md = new vscode.MarkdownString('', true);
    md.supportHtml = true; // meters' colored spans, two-line cells
    md.isTrusted = { enabledCommands: [REFRESH_COMMAND] };
    this.renderHeadline(md, t, tokens, showCost);
    this.renderKinds(md, t, showCost);
    if (this.cfg('usage.showLimits')) this.renderLimits(md);
    this.renderFooter(md, t, showCost);
    this.item.tooltip = md;
    this.item.show();
  }

  /** Today's total, then tokens and the two biggest models' costs on one line; the rest summed up. */
  renderHeadline(md, t, tokens, showCost) {
    const fmt = util.formatTokens;
    const size = (v) => (showCost ? v.cost : v.tokens);
    const models = Object.entries(t.byModel).filter(([, v]) => v.tokens > 0).sort((a, b) => size(b[1]) - size(a[1]) || b[1].tokens - a[1].tokens);
    const amount = (v) => (showCost ? (v.priced ? money(v.cost) : '—') : fmt(v.tokens));
    const shown = models.length > 3 ? models.slice(0, 2) : models;
    const rest = models.slice(shown.length);
    const parts = shown.map(([m, v]) => `${modelName(m)} ${amount(v)}`);
    if (rest.length) {
      const sum = rest.reduce((a, [, v]) => ({ cost: a.cost + (v.priced ? v.cost : 0), tokens: a.tokens + v.tokens, priced: true }), { cost: 0, tokens: 0 });
      parts.push(l10n.t('{0} more {1}', rest.length, amount(sum)));
    }
    const tokensText = l10n.t('{0} tokens', fmt(tokens));
    const sub = [showCost ? tokensText : null, ...parts].filter(Boolean).join(' · ');
    md.appendMarkdown(`#### ${l10n.t('{0} today', showCost ? money(t.cost) : tokensText)}\n\n${sub}\n\n`);
  }


  /** The four kinds as columns, cost and tokens as rows: three rows instead of five. */
  renderKinds(md, t, showCost) {
    const fmt = util.formatTokens;
    const ks = kinds();
    md.appendMarkdown([
      `| | ${ks.map(([, label]) => label).join(' | ')} |`,
      `|:--|${ks.map(() => '--:|').join('')}`,
      ...(showCost ? [`| ${l10n.t('Cost')} | ${ks.map(([k]) => money(t.costBy[k])).join(' | ')} |`] : []),
      `| ${l10n.t('Tokens')} | ${ks.map(([k]) => fmt(t[k])).join(' | ')} |`,
    ].join('\n') + '\n\n');
  }

  /**
   * One row per subscription token (the one in use first, marked ✓), one column per limit window.
   * A cell: meter and share used, then when the window resets (in N within a day, else the time).
   */
  renderLimits(md) {
    const heading = l10n.t('Plan limits');
    if (!this.limitsAt) { md.appendMarkdown(`**${heading}** $(sync~spin) ${l10n.t('checking…')}\n\n`); return; }
    if (!this.limits.length && !this.apiLimits.length) {
      md.appendMarkdown(`**${heading}** — _${l10n.t('no Claude subscription token ({0}) or API key ({1}) in {2} or {3}.', '`sk-ant-oat…`', '`sk-ant-api…`', '`~/.claude/settings.json`', '`~/.claude/.credentials.json`')}_\n\n`);
      return;
    }
    if (this.limits.length) this.renderPlanLimits(md, heading);
    if (this.apiLimits.length) this.renderApiLimits(md);
  }

  renderPlanLimits(md, heading) {
    // Every token failed the same way (e.g. offline): one line, not one row per token.
    const errors = new Set(this.limits.map((r) => (r.ok ? null : r.error)));
    if (errors.size === 1 && !errors.has(null)) {
      const n = this.limits.length;
      md.appendMarkdown(`**${heading}** $(error) ${cell([...errors][0])}${n > 1 ? ` _${l10n.t('(all {0} tokens)', n)}_` : ''}\n\n`);
      return;
    }
    const now = Date.now();
    // 5 hours, weekly and Fable's weekly, the one model with a weekly limit of its own. A column no
    // token reports (no Fable on the plan) is left out.
    const columns = [
      { head: l10n.t('5 hours'), pick: (ws) => ws.find((w) => w.id === '5h') },
      { head: l10n.t('Weekly'), pick: (ws) => ws.find((w) => w.id === '7d') },
      { head: l10n.t('Weekly · {0}', 'Fable'), pick: (ws) => ws.find((w) => w.id === '7d_oi') },
    ].filter((c) => this.limits.some((r) => r.ok && c.pick(r.windows)));
    // Within the hour: in N minutes. Otherwise the clock time, with the weekday whenever it is not today, so a
    // 5-hour window that resets after midnight reads "Thu 01:15", never as a time earlier today.
    const resets = (w) => (!w.resetAt ? '' : w.resetAt - now < 3600 * 1000 ? limits.formatIn(w.resetAt, now) : limits.formatAt(w.resetAt, now));
    const windowCell = (w) => (w ? `${meter(w.utilization, levelOf(w))} ${pctCell(w)}<br>${w.resetAt ? resets(w) : '&nbsp;'}` : '—<br>&nbsp;');
    // Many tokens: spare ones get one line each (small meter, share, when it resets), or 20 tokens
    // outgrow the window and the footer is cut off.
    const compact = this.limits.length > 4;
    const lineCell = (w) => (w ? `${meter(w.utilization, levelOf(w), 4)} ${pctCell(w)}${w.resetAt ? ` · ${resets(w)}` : ''}` : '—');
    // The token in use, then the others by headroom (the best one to switch to first), failed ones last.
    const headroom = (r) => (r.active ? -2 : !r.ok ? 2 : (fullest(r.windows)?.utilization ?? 0));
    const ordered = [...this.limits].sort((a, b) => headroom(a) - headroom(b));
    const rows = ordered.map((r) => {
      const name = `${r.active ? '$(check) ' : ''}${clip(r.name.replace(/^CLAUDE_CODE_OAUTH_/, ''), 14)}`;
      // Only the reason ("token invalid or expired"), not the server's whole sentence: it wrapped word by word.
      if (!r.ok) return `| ${name} | $(error) ${clip(String(r.error).split(/[:：]/)[0], 20)} |${' |'.repeat(Math.max(0, columns.length - 1))}`;
      const twoLines = !(compact && !r.active);
      // Table cells are centred vertically and a hover allows no styling: an empty second line puts
      // the name level with the meters instead of between the meters and the reset times.
      return `| ${name}${twoLines ? '<br>&nbsp;' : ''} | ${columns.map((c) => (twoLines ? windowCell : lineCell)(c.pick(r.windows))).join(' | ')} |`;
    });
    md.appendMarkdown([
      `| ${heading} | ${columns.map((c) => c.head).join(' | ')} |`,
      `|:--|${columns.map(() => ':--|').join('')}`,
      ...rows,
      ...(this.limitsSkipped ? [`| _${l10n.t('+{0} not checked', this.limitsSkipped)}_ |${' |'.repeat(columns.length)}`] : []),
    ].join('\n') + '\n\n');
  }

  /**
   * One row per Claude Platform key (the one in use first, marked ✓): what is left of the per-minute
   * requests and tokens allowance, and when it is full again. Anthropic reports no prepaid balance for
   * such a key, so a key without credit shows up as a failed check instead.
   */
  renderApiLimits(md) {
    const heading = l10n.t('API limits');
    const columns = [
      { head: l10n.t('Requests'), id: 'requests' },
      { head: l10n.t('Input tokens'), id: 'input-tokens' },
      { head: l10n.t('Output tokens'), id: 'output-tokens' },
      { head: l10n.t('Tokens'), id: 'tokens' },
    ].filter((c) => this.apiLimits.some((r) => r.ok && r.windows.some((w) => w.id === c.id)));
    const left = (r) => (r.ok ? 1 - (tightest(r.windows)?.utilization ?? 0) : -1);
    const ordered = [...this.apiLimits].sort((a, b) => Number(b.active) - Number(a.active) || left(b) - left(a));
    const fmt = util.formatTokens;
    const cellOf = (w) => (w
      ? `${meter(1 - w.utilization, levelOf(w))} ${fmt(w.remaining)}/${fmt(w.limit)}<br>${w.resetAt ? limits.formatAt(w.resetAt) : '&nbsp;'}`
      : '—<br>&nbsp;');
    const rows = ordered.map((r) => {
      const name = `${r.active ? '$(check) ' : ''}${clip(r.name.replace(/^ANTHROPIC_/, ''), 14)}`;
      if (!r.ok) return `| ${name} | $(error) ${clip(String(r.error).split(/[:：]/)[0], 20)} |${' |'.repeat(Math.max(0, columns.length - 1))}`;
      return `| ${name}<br>&nbsp; | ${columns.map((c) => cellOf(r.windows.find((w) => w.id === c.id))).join(' | ')} |`;
    });
    // Every key failed (offline, no credit): the columns would be empty, so one line says why.
    if (!columns.length) {
      md.appendMarkdown(`**${heading}**\n\n${ordered.map((r) => `${r.active ? '$(check) ' : ''}${clip(r.name.replace(/^ANTHROPIC_/, ''), 14)} $(error) ${cell(r.error)}`).join('<br>')}\n\n`);
      return;
    }
    md.appendMarkdown([
      `| ${heading} | ${columns.map((c) => c.head).join(' | ')} |`,
      `|:--|${columns.map(() => ':--|').join('')}`,
      ...rows,
    ].join('\n') + '\n\n');
  }

  /**
   * Exactly one short line: refresh, where the prices come from, when limits were checked. Anything
   * longer wrapped; unpriced models show "—" in the headline and unchecked tokens get a row of their own.
   */
  renderFooter(md, t, showCost) {
    const loc = l10n.locale();
    const parts = [];
    if (showCost) {
      parts.push(this.priceTable()
        ? l10n.t('{0} API list prices', new Date(this.prices.fetchedAt).toLocaleDateString(loc, { month: 'numeric', day: 'numeric' }))
        : l10n.t('built-in API list prices'));
    }
    if (this.cfg('usage.showLimits') && this.limitsAt) {
      parts.push(l10n.t('limits checked {0}', new Date(this.limitsAt).toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' })));
    }
    // Refresh first: at the end of a line it was the part that wrapped.
    md.appendMarkdown(`[${l10n.t('$(refresh) Refresh')}](command:${REFRESH_COMMAND})${parts.length ? ` · _${parts.join(' · ')}_` : ''}`);
  }


  dispose() {
    clearInterval(this.limitsTimer);
    this.item.dispose();
  }
}

module.exports = { UsageStatus };
