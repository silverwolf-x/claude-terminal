// Status bar item: today's token usage (all sessions) with a cost estimate, the plan limits
// (5-hour / weekly windows) of the Claude subscription tokens configured in ~/.claude, and this
// API credit: dollars spent (with an Admin key) against the credit set in usage.apiCredit.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const util = require('../util');
const l10n = require('../l10n');
const limits = require('../core/limits');
const apiSpend = require('../core/apiSpend');
const { HISTORY_MS, UsageTracker, dayStart, resolvePrice } = require('../usage');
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
/** An estimate, to two digits: `≈$260`. */
const about = (x) => `≈$${Number(x.toPrecision(2)).toLocaleString('en-US')}`;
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
/** Only the reason ("out of credit"), not the server's whole sentence: in a cell it wrapped word by word. */
const reason = (e) => `$(error) ${clip(String(e).split(/[:：]/)[0], 20)}`;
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
    this.tracker = new UsageTracker(projectsDir, (m) => log.warn(`Usage not counted: ${m}`));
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
    /** Claude Platform keys: whether each still works (out of credit, revoked…). */
    this.apiLimits = [];
    /** This month's API dollars from the Admin key (null: no Admin key configured). */
    this.apiSpend = null;
    /** The credit start day the spend was counted from (usage.apiCredit `since`), to refetch on a change. */
    this.spendSince = '';
    /** What each full limit window is worth in dollars (window id -> USD), as last estimated. */
    this.worth = {};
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
    // The credit's start day changed in the settings: the spend must be counted from the new day.
    if (!this.limitsAt || (this.apiSpend && `${this.apiCredit().since}|${this.apiCredit().resetsAt}` !== this.spendSince)) this.refreshLimits();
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
    // Turned off: drop what was shown, even when the interval itself did not change (it was 0 already).
    if (!this.cfg('usage.showLimits') && (this.limits.length || this.apiLimits.length || this.apiSpend)) { this.limits = []; this.apiLimits = []; this.apiSpend = null; if (this.totals) this.render(this.totals); }
    const mins = this.cfg('usage.showLimits') ? Math.max(0, Number(this.cfg('usage.limitsRefreshMinutes')) || 0) : 0;
    if (mins === this.limitsEvery) return;
    clearInterval(this.limitsTimer);
    this.limitsTimer = null;
    this.limitsEvery = mins;
    if (mins > 0) {
      this.limitsTimer = setInterval(() => this.refreshLimits(), Math.max(1, mins) * 60 * 1000);
      this.limitsTimer.unref?.();
    }
  }

  async readTokens() {
    const read = async (f) => { try { return JSON.parse(await fs.promises.readFile(path.join(this.claudeDir, f), 'utf-8')); } catch { return null; } };
    const settings = await read('settings.json');
    const env = process.env;
    return {
      tokens: limits.findTokens({ settings, credentials: await read('.credentials.json'), env }),
      apiKeys: limits.findApiKeys({ settings, env }),
      adminKey: apiSpend.findAdminKey({ settings, env }),
      // a model the user works with: limits are per model class
      model: settings?.env?.ANTHROPIC_MODEL || env.ANTHROPIC_MODEL || settings?.model,
    };
  }

  /** Check every configured subscription token and API key, and the API spend (in parallel). `force`: an explicit click. */
  async refreshLimits(force = false) {
    if (!this.cfg('usage.showLimits') || this.limitsBusy) return;
    if (force && Date.now() - this.limitsAt < MIN_FORCED_GAP_MS) return;
    this.limitsBusy = true;
    try {
      const { tokens: all, apiKeys: allKeys, model, adminKey } = await this.readTokens();
      this.limitsSkipped = Math.max(0, all.length - MAX_TOKENS) + Math.max(0, allKeys.length - MAX_TOKENS);
      const custom = this.cfg('usage.customPricing') || {};
      const priceOf = (m) => resolvePrice(m, custom, this.priceTable());
      const { since, resetsAt } = this.apiCredit();
      this.spendSince = `${since}|${resetsAt}`;
      [this.limits, this.apiLimits, this.apiSpend] = await Promise.all([
        Promise.all(all.slice(0, MAX_TOKENS).map(async (t) => ({ name: t.name, active: !!t.active, ...(await limits.probeLimits(t.token)) }))),
        Promise.all(allKeys.slice(0, MAX_TOKENS).map(async (t) => ({ name: t.name, active: !!t.active, ...(await limits.probeApiKey(t.token, { model })) }))),
        adminKey ? apiSpend.fetchSpend(adminKey.token, { priceOf, since, resetsAt }) : null,
      ]);
      await this.estimateWorth(custom);
      for (const r of [...this.limits, ...this.apiLimits]) if (!r.ok) this.log.warn(`Plan limits for ${r.name}: ${r.error}`);
      if (this.apiSpend && !this.apiSpend.ok) this.log.warn(`API spend: ${this.apiSpend.error}`);
    } catch (e) {
      this.log.warn(`Plan limits check failed: ${e.message}`);
    } finally {
      this.limitsAt = Date.now();
      this.limitsBusy = false;
    }
    if (this.totals) this.render(this.totals);
  }

  /** Right after a check, so the dollars and the shares are of the same moment. A window too fresh to tell keeps its last estimate. */
  async estimateWorth(custom) {
    // With an API key in use, the transcripts' dollars are not the subscription's.
    if (!this.cfg('usage.showCost') || this.apiLimits.some((r) => r.active)) { this.worth = {}; return; }
    if (!this.limits.some((r) => r.ok)) return;
    await this.tracker.refresh(Date.now() - HISTORY_MS);
    const spent = (since, models) => this.tracker.tally.totals(since, custom, this.priceTable(), models).cost;
    this.worth = { ...this.worth, ...limits.windowWorth(this.limits, spent) };
  }

  /**
   * The API credit (usage.apiCredit): `amount` dollars, counted since one UTC day.
   * - `refresh`: day (or first–last day) of every month when the credit is renewed: the window is the
   *   latest such day, and it starts over on the next one (Anthropic renews within that range, so the
   *   window can begin a little before the credit really lands).
   * - `since`: a fixed grant day (YYYY-MM-DD), never renewed; `expires` is its end date if it has one.
   * - neither: a plan's monthly credit, from the 1st.
   * @returns {{amount: number, since: number | null, expires: number | null, resetsAt: number | null, refresh: [number, number] | null}}
   */
  apiCredit(now = Date.now()) {
    const c = this.cfg('usage.apiCredit') || {};
    const day = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? Date.parse(`${s}T00:00:00Z`) : null);
    const amount = Number(c.amount);
    const m = /^(\d{1,2})(?:\s*-\s*(\d{1,2}))?$/.exec(String(c.refresh ?? '').trim());
    const from = m ? Math.min(28, Math.max(1, Number(m[1]))) : 0;
    const to = m ? Math.min(28, Math.max(from, Number(m[2] || m[1]))) : 0;
    const expires = day(c.expires);
    let since = day(c.since);
    let resetsAt = null;
    if (!since && from) {
      const d = new Date(now);
      const on = (monthOffset) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + monthOffset, from);
      since = on(0);
      resetsAt = on(1);
      if (since > now) { since = on(-1); resetsAt = on(0); }
    }
    return { amount: Number.isFinite(amount) && amount > 0 ? amount : 0, since, expires, resetsAt, refresh: from ? [from, to] : null };
  }

  /**
   * What the status bar shows. With an API key in use (Claude Code prefers it over a subscription):
   * the share of the API credit spent, or the dollars spent when no credit amount is set. Otherwise
   * the window that limits the in-use subscription token (Anthropic's "representative claim").
   * @returns {{id: string, utilization: number, status?: string, text?: string} | null}
   */
  bindingWindow() {
    const k = this.apiLimits.find((x) => x.active);
    if (k) {
      if (!k.ok) return { id: 'API', utilization: 1, status: 'rejected', text: 'API $(error)' };
      const s = this.apiSpend;
      if (!s?.ok) return { id: 'API', utilization: 0, text: 'API' };
      const { amount } = this.apiCredit();
      return amount ? { id: 'API', utilization: s.spent / amount } : { id: 'API', utilization: 0, text: `API ${money(s.spent)}` };
    }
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

    this.item.text = `$(pulse) ${fmt(tokens)}${showCost ? ` · ${money(t.cost)}` : ''}${w ? ` · ${w.text || `${w.id} ${pct(w.utilization)}`}` : ''}`;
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
   * One table: a row per subscription token (the one in use first, marked ✓) under the limit windows,
   * then the API credit under a header row of its own. Sharing the table keeps every meter in the
   * same column: separate tables size their columns apart, and nothing lines up.
   */
  renderLimits(md) {
    const heading = l10n.t('Plan limits');
    if (!this.limitsAt) { md.appendMarkdown(`**${heading}** $(sync~spin) ${l10n.t('checking…')}\n\n`); return; }
    if (!this.limits.length && !this.apiLimits.length && !this.apiSpend) {
      md.appendMarkdown(`**${heading}** — _${l10n.t('no Claude subscription token ({0}) or API key ({1}) in {2} or {3}.', '`sk-ant-oat…`', '`sk-ant-api…`', '`~/.claude/settings.json`', '`~/.claude/.credentials.json`')}_\n\n`);
      return;
    }
    const plan = this.limits.length ? this.planSection(heading) : null;
    const api = this.apiLimits.length || this.apiSpend ? this.apiSection() : null;
    if (plan?.line) md.appendMarkdown(plan.line);
    const parts = [plan?.head && plan, api].filter(Boolean);
    const width = Math.max(...parts.map((p) => p.head.length));
    const line = (cells) => `| ${[...cells, ...Array(width - cells.length).fill('')].join(' | ')} |`;
    const out = [];
    for (const p of parts) {
      // The first part heads the table; a later one gets a bold row in the same columns.
      if (!out.length) out.push(line(p.head), `|${':--|'.repeat(width)}`);
      else out.push(line(p.head.map((h) => (h ? `**${h}**` : ''))));
      out.push(...p.rows.map(line));
    }
    md.appendMarkdown(out.join('\n') + '\n\n' + (api?.note ? `${api.note}\n\n` : ''));
  }

  /**
   * Subscription tokens: one column per limit window, headed by what the full window is worth at API
   * prices. A cell is the meter and share used, then the dollars left and when the window resets (in N
   * within the hour, else the time).
   * @returns {{line: string} | {head: string[], rows: string[][]}}
   */
  planSection(heading) {
    // Every token failed the same way (e.g. offline): one line, not one row per token.
    const errors = new Set(this.limits.map((r) => (r.ok ? null : r.error)));
    if (errors.size === 1 && !errors.has(null)) {
      const n = this.limits.length;
      return { line: `**${heading}** $(error) ${cell([...errors][0])}${n > 1 ? ` _${l10n.t('(all {0} tokens)', n)}_` : ''}\n\n` };
    }
    const now = Date.now();
    // 5 hours, weekly and Fable's weekly, the one model with a weekly limit of its own. A column no
    // token reports (no Fable on the plan) is left out.
    const columns = [
      { head: l10n.t('5 hours'), id: '5h' },
      { head: l10n.t('Weekly'), id: '7d' },
      { head: l10n.t('Weekly · {0}', 'Fable'), id: '7d_oi' },
    ].map((c) => ({ ...c, pick: (ws) => ws.find((w) => w.id === c.id) })).filter((c) => this.limits.some((r) => r.ok && c.pick(r.windows)));
    const left = (w) => (this.worth[w.id] ? l10n.t('{0} left', about(this.worth[w.id] * Math.max(0, 1 - w.utilization))) : '');
    // Within the hour: in N minutes. Otherwise the clock time, with the weekday whenever it is not today, so a
    // 5-hour window that resets after midnight reads "Thu 01:15", never as a time earlier today.
    const resets = (w) => (!w.resetAt ? '' : w.resetAt - now < 3600 * 1000 ? limits.formatIn(w.resetAt, now) : limits.formatAt(w.resetAt, now));
    const windowCell = (w) => (w ? `${meter(w.utilization, levelOf(w))} ${pctCell(w)}<br>${left(w) ? `${left(w)} · ${resets(w)}&nbsp;&nbsp;&nbsp;` : resets(w) || '&nbsp;'}` : '—<br>&nbsp;');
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
      if (!r.ok) return [name, reason(r.error)];
      const twoLines = !(compact && !r.active);
      // Table cells are centred vertically and a hover allows no styling: an empty second line puts
      // the name level with the meters instead of between the meters and the reset times.
      return [`${name}${twoLines ? '<br>&nbsp;' : ''}`, ...columns.map((c) => (twoLines ? windowCell : lineCell)(c.pick(r.windows)))];
    });
    if (this.limitsSkipped) rows.push([`_${l10n.t('+{0} not checked', this.limitsSkipped)}_`]);
    return { head: [heading, ...columns.map((c) => (this.worth[c.id] ? `${c.head} ${about(this.worth[c.id])}` : c.head))], rows };
  }

  /**
   * The API credit, in the same shape as a plan window so the meters line up: spent (meter, share,
   * dollars of the credit), left (with when the credit ends or starts over), today. The organization's
   * spend covers every key, which all draw on one balance; a key that does not work gets a row with
   * the reason. Anthropic reports no balance, and no spend at all without an Admin key.
   * @returns {{head: string[], rows: string[][], note?: string}}
   */
  apiSection() {
    const heading = l10n.t('API credit');
    const keys = [...this.apiLimits].sort((a, b) => Number(!!b.active) - Number(!!a.active) || Number(!!b.ok) - Number(!!a.ok));
    const keyName = (r) => `${r.active ? '$(check) ' : ''}${clip(r.name.replace(/^ANTHROPIC_/, ''), 14)}`;
    const working = keys.filter((r) => r.ok);
    const name = working.length ? keyName(working[0]) + (working.length > 1 ? ` _+${working.length - 1}_` : '') : keys.length ? '&nbsp;' : 'Admin';
    const broken = keys.filter((r) => !r.ok).map((r) => [keyName(r), reason(r.error)]);
    const s = this.apiSpend;
    if (!s) {
      return {
        head: [heading], rows: [...(working.length ? [[name, '—']] : []), ...broken],
        note: `_${l10n.t('Add an Admin key ({0}) as {1} in {2} to see the dollars spent.', '`sk-ant-admin…`', '`ANTHROPIC_ADMIN_KEY`', '`~/.claude/settings.json` `env`')}_`,
      };
    }
    if (!s.ok) return { head: [heading], rows: [[name, reason(s.error)], ...broken] };
    // Finished days are Anthropic's own dollars; today (and a day its cost report has not caught up
    // with) is the token usage at list prices, hence the ≈.
    const approx = (usd, est) => `${est ? '≈' : ''}${money(usd)}`;
    const date = (t) => new Date(t).toLocaleDateString(l10n.locale(), { month: 'numeric', day: 'numeric', timeZone: 'UTC' });
    const { amount, expires, refresh } = this.apiCredit();
    // A credit renewed on one day, or a plan's monthly one, says the date it starts over; one renewed
    // within a range says the range; a fixed one ends, or just counts from its grant day.
    const when = refresh && refresh[0] !== refresh[1] ? l10n.t('renews the {0}–{1}th', refresh[0], refresh[1])
      : s.resetsAt ? l10n.t('resets {0}', date(s.resetsAt)) : expires ? l10n.t('expires {0}', date(expires)) : l10n.t('since {0}', date(s.start));
    const unpriced = s.unpricedTokens ? `<br>_${l10n.t('{0} tokens unpriced', util.formatTokens(s.unpricedTokens))}_` : '';
    const today = `${approx(s.today, s.today > 0)}<br>&nbsp;`;
    if (!amount) {
      return { head: [heading, l10n.t('Spent'), l10n.t('Today')], rows: [[`${name}<br>&nbsp;`, `${approx(s.spent, s.estimated)}<br>${when}${unpriced}`, today], ...broken] };
    }
    const w = { utilization: s.spent / amount };
    return {
      head: [heading, l10n.t('Spent'), l10n.t('Left'), l10n.t('Today')],
      rows: [[
        `${name}<br>&nbsp;`,
        `${meter(w.utilization, levelOf(w))} ${pctCell(w)}<br>${approx(s.spent, s.estimated)} / ${money(amount)}${unpriced}`,
        `${money(Math.max(0, amount - s.spent))}<br>${when}`,
        today,
      ], ...broken],
    };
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
