// Status bar item: today's token usage (all sessions) with a cost estimate, the plan limits
// (5-hour / weekly windows) of the Claude subscription tokens configured in ~/.claude, and this
// API credit: dollars spent (with an Admin key) against the credit set in usage.apiCredit.
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const util = require('../util');
const l10n = require('../l10n');
const limits = require('../core/limits');
const apiSpend = require('../core/apiSpend');
const { HISTORY_MS, UsageTracker, dayStart, resolvePrice } = require('../usage');
const { PriceBook, lookup } = require('../pricing');
const { readJson, saveJson } = require('../jsonFile');
const { draw } = require('./usageCard');

const REFRESH_COMMAND = 'claude-terminal.refreshUsage';
/** A click can force a limit check, but not more often than this. */
const MIN_FORCED_GAP_MS = 10 * 1000;
/** Checks started by spending come at most this often. */
const MIN_SPEND_GAP_MS = 60 * 1000;
/** Each check is one tiny request per token; beyond this many the footer says how many were left out. */
const MAX_TOKENS = 20;
const kinds = () => [
  ['input', l10n.t({ message: 'Input', comment: 'Token kind' })],
  ['output', l10n.t({ message: 'Output', comment: 'Token kind' })],
  ['cacheRead', l10n.t({ message: 'Cache read', comment: 'Token kind' })],
  ['cacheWrite', l10n.t({ message: 'Cache write', comment: 'Token kind' })],
];

const money = (x) => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** An estimate is no better than two digits: 262.4 -> "260". */
const twoDigits = (x) => Number(x.toPrecision(2)).toLocaleString('en-US');
/** At most n characters: the card's columns are fixed. */
const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
/** A name keeps its end, where TOKEN_WORK and TOKEN_HOME differ. */
const clipName = (s, n) => (s.length > n ? `${s.slice(0, n - 6)}…${s.slice(-5)}` : s);
/** Tells accounts apart without keeping the token; `claude /login` renews its token every few hours, so it goes by the organization. */
const accountKey = (t, { org }) => crypto.createHash('sha256').update((t.source === '.credentials.json' && org) || t.token).digest('hex').slice(0, 12);
/** Dollars of the models a subscription covers. */
const claudeCost = (t) => Object.entries(t.byModel).reduce((sum, [m, v]) => sum + (/claude/.test(m) ? v.cost : 0), 0);
const pct = (u) => `${Math.min(100, Math.max(0, Math.round(u * 100)))}%`;
/** A limit's state, for its meter and for the status bar item. */
const levelOf = (w) => (w.status === 'rejected' || w.utilization >= 0.98 ? 'error'
  : w.status === 'allowed_warning' || w.utilization >= 0.9 ? 'warning' : 'ok');
/** Only the reason ("out of credit"), not the server's whole sentence. */
const reason = (e) => clip(String(e).split(/[:：]/)[0], 36);
/** vscode.ColorThemeKind -> the card's palette. */
const THEMES = { 1: 'light', 2: 'dark', 3: 'highContrast', 4: 'highContrastLight' };
/** A short model name: no gateway prefix, no `claude-`, no date suffix (`sonnet-4-5`). */
const modelName = (m) => clip(String(m).replace(/^.*\//, '').replace(/^claude-/, '').replace(/-\d{8}$/, ''), 16);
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
    this.tracker = new UsageTracker(projectsDir, (m) => log.warn(`Usage not counted: ${m}`), path.join(path.dirname(priceCacheFile), 'usage.json'));
    this.tracker.watch(() => this.markDirty());
    this.prices = new PriceBook(priceCacheFile, { warn: (m) => log.warn(m) });
    /** What `learnWorth` remembers, shared by all VS Code windows. */
    this.worthFile = path.join(path.dirname(priceCacheFile), 'limits.json');
    this.unlisted = '';
    this.item = vscode.window.createStatusBarItem('claudeTerminal.usage', vscode.StatusBarAlignment.Right, 998);
    this.item.name = l10n.t('Claude Usage');
    this.item.command = REFRESH_COMMAND;
    this.themeListener = vscode.window.onDidChangeActiveColorTheme(() => { if (this.totals) this.render(this.totals); });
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
    /** What the full limit windows are worth in dollars (account key -> window id -> USD), as last estimated. */
    this.worth = {};
    /** The day's Claude dollars at the last check: what came after it is added to the account in use at once. @type {{day: number, usd: number} | null} */
    this.atCheck = null;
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
      this.checkListed(Object.keys(t.byModel));
      this.checkAfterSpending();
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

  /** Background refresh (Claude every 15 minutes, other vendors daily); re-renders when new prices arrive. */
  refreshPrices() {
    const url = String(this.cfg('usage.pricingUrl') || '').trim();
    if (!url || !this.cfg('usage.showCost')) return;
    this.prices.refreshClaude().then((changed) => {
      if (changed) { this.log.info("Claude prices updated from Anthropic's pricing page"); this.dirty = true; this.update(true); }
    }, (e) => this.log.warn(`Anthropic's pricing page could not be read (${e.message}); using the last known prices`));
    this.prices.refresh(url).then((changed) => {
      if (changed) { this.log.info(`Prices updated: ${Object.keys(this.prices.table).length} models (official vendor prices)`); this.dirty = true; this.update(true); }
      else if (this.prices.lastError) this.log.warn(`Price snapshot download failed (${this.prices.lastError}); using ${this.prices.table ? 'cached' : 'built-in'} prices`);
    });
  }

  /** A Claude model without a published price gets a built-in guess: say so. */
  checkListed(models) {
    const table = this.priceTable();
    const missing = table ? models.filter((m) => /^claude-/.test(m) && !lookup(table, m)).join(', ') : '';
    if (missing && missing !== this.unlisted) this.log.warn(`No list price yet for ${missing}: using built-in prices`);
    this.unlisted = missing;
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

  /** What Claude Code spent after the last check; it went to the subscription in use. */
  spentSinceCheck() {
    if (!this.atCheck || !this.totals || this.apiLimits.some((r) => r.active)) return 0;
    return Math.max(0, claudeCost(this.totals) - (this.atCheck.day === this.day ? this.atCheck.usd : 0));
  }

  /** Another check once about 1% of the 5-hour window was spent, so the shares and estimates follow use. */
  checkAfterSpending() {
    if (!this.limitsEvery || this.limitsBusy || !this.cfg('usage.showCost') || Date.now() - this.limitsAt < MIN_SPEND_GAP_MS) return;
    const full = this.worth[this.limits.find((r) => r.active)?.key]?.['5h'];
    if (full && this.spentSinceCheck() >= full / 100) this.refreshLimits();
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
        Promise.all(all.slice(0, MAX_TOKENS).map(async (t) => {
          const r = await limits.probeLimits(t.token);
          return { key: accountKey(t, r), name: t.name, active: !!t.active, ...r };
        })),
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

  /** Right after a check, so the dollars and the shares are of the same moment. */
  async estimateWorth(custom) {
    if (!this.cfg('usage.showCost')) { this.worth = {}; return; }
    if (!this.limits.some((r) => r.ok)) return;
    await this.tracker.refresh(Date.now() - HISTORY_MS);
    let state = {};
    try { state = readJson(this.worthFile); } catch (e) { this.log.warn(`Limit estimates start over: ${e.message}`); }
    if (!state.windows) state = limits.fromOlderState(state);
    // While an API key is in use it pays, not a subscription.
    const viaKey = this.apiLimits.some((r) => r.active);
    const accounts = this.limits.map((r) => ({ ...r, active: r.active && !viaKey }));
    this.atCheck = { day: dayStart(), usd: claudeCost(this.tracker.tally.totals(dayStart(), custom, this.priceTable())) };
    this.worth = limits.learnWorth(state, accounts, this.tracker.tally.spending(custom, this.priceTable()));
    try { saveJson(this.worthFile, state); } catch (e) { this.log.warn(`Limit estimates not saved: ${e.message}`); }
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
    const tokens = t.input + t.output + t.cacheRead + t.cacheWrite;
    const showCost = this.cfg('usage.showCost') && t.cost > 0;
    const w = this.bindingWindow();
    this.item.text = `$(pulse) ${util.formatTokens(tokens)}${showCost ? ` · ${money(t.cost)}` : ''}${w ? ` · ${w.text || `${w.id} ${pct(w.utilization)}`}` : ''}`;
    const level = w ? levelOf(w) : 'ok';
    this.item.backgroundColor = level === 'ok' ? undefined : new vscode.ThemeColor(`statusBarItem.${level}Background`);
    this.item.tooltip = this.tooltip(t, tokens, showCost);
    this.item.show();
  }

  /** The card as a picture, then what needs a link or a wrapping sentence as Markdown. */
  tooltip(t, tokens, showCost) {
    const { sections, notes } = this.cfg('usage.showLimits') ? this.limitSections() : { sections: [], notes: [] };
    const { svg, width, height, text } = draw({ ...this.today(t, tokens, showCost), sections }, THEMES[vscode.window.activeColorTheme.kind] || 'dark');
    const md = new vscode.MarkdownString('', true);
    md.supportHtml = true;
    md.isTrusted = { enabledCommands: [REFRESH_COMMAND] };
    const alt = text.replace(/[&<>"\n]/g, (c) => `&#${c.charCodeAt(0)};`);
    md.appendMarkdown(`<img width="${width}" height="${height}" alt="${alt}" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}">\n\n`);
    for (const n of notes) md.appendMarkdown(`${n}\n\n`);
    md.appendMarkdown(this.footer(showCost));
    return md;
  }

  /** Today's total, the models by size (at most three, then the rest summed up) and the four kinds of token. */
  today(t, tokens, showCost) {
    const fmt = util.formatTokens;
    const size = (v) => (showCost ? v.cost : v.tokens);
    const amount = (v) => (showCost ? (v.priced ? money(v.cost) : '—') : fmt(v.tokens));
    const all = Object.entries(t.byModel).filter(([, v]) => v.tokens > 0).sort((a, b) => size(b[1]) - size(a[1]) || b[1].tokens - a[1].tokens);
    const shown = all.length > 3 ? all.slice(0, 2) : all;
    const models = shown.map(([m, v]) => ({ name: modelName(m), amount: amount(v), size: size(v) }));
    const rest = all.slice(shown.length).map(([, v]) => v);
    if (rest.length) {
      const sum = { cost: rest.reduce((s, v) => s + v.cost, 0), tokens: rest.reduce((s, v) => s + v.tokens, 0), priced: true };
      models.push({ name: l10n.t('{0} more', rest.length), amount: amount(sum), size: size(sum) });
    }
    const tokensText = l10n.t('{0} tokens', fmt(tokens));
    return {
      headline: l10n.t('{0} today', showCost ? money(t.cost) : tokensText),
      side: showCost ? tokensText : '',
      models,
      kinds: kinds().map(([k, label]) => (showCost ? { label, value: money(t.costBy[k]), sub: fmt(t[k]) } : { label, value: fmt(t[k]) })),
    };
  }

  /** The plan limits and the API credit. notes: Markdown for what is not a limit (still checking, nothing configured). */
  limitSections() {
    const heading = l10n.t('Plan limits');
    if (!this.limitsAt) return { sections: [], notes: [`**${heading}** $(sync~spin) ${l10n.t('checking…')}`] };
    if (!this.limits.length && !this.apiLimits.length && !this.apiSpend) {
      return { sections: [], notes: [`**${heading}** — _${l10n.t('no Claude subscription token ({0}) or API key ({1}) in {2} or {3}.', '`sk-ant-oat…`', '`sk-ant-api…`', '`~/.claude/settings.json`', '`~/.claude/.credentials.json`')}_`] };
    }
    const sections = [];
    const notes = [];
    if (this.limits.length) sections.push(this.planSection(heading));
    if (this.apiLimits.length || this.apiSpend) sections.push(this.apiSection());
    if (this.apiLimits.length && !this.apiSpend) {
      notes.push(`_${l10n.t('Add an Admin key ({0}) as {1} in {2} to see the dollars spent.', '`sk-ant-admin…`', '`ANTHROPIC_ADMIN_KEY`', '`~/.claude/settings.json` `env`')}_`);
    }
    if (this.limitsSkipped) notes.push(`_${l10n.t('+{0} not checked', this.limitsSkipped)}_`);
    return { sections, notes };
  }

  /**
   * An item per subscription token, a meter per limit window: the share used, the dollars that is of
   * the full window at API prices, and when it resets (in N within the hour, else the time).
   * @returns {import('./usageCard').Section}
   */
  planSection(title) {
    const error = this.limits[0].error;
    if (this.limits.length > 1 && this.limits.every((r) => !r.ok && r.error === error)) { // e.g. offline: said once
      return { title, items: [{ name: l10n.t('all {0} tokens', this.limits.length), error: reason(error) }] };
    }
    const now = Date.now();
    // Fable is the one model with a weekly limit of its own. A window no token reports is left out.
    const windows = [['5h', l10n.t('5 hours')], ['7d', l10n.t('Weekly')], ['7d_oi', l10n.t('Weekly · {0}', 'Fable')]]
      .filter(([id]) => this.limits.some((r) => r.ok && r.windows.some((w) => w.id === id)));
    // Otherwise the clock time, with the weekday whenever it is not today: never a time that reads as earlier today.
    const resets = (w) => (!w.resetAt ? '' : w.resetAt - now < 3600 * 1000 ? limits.formatIn(w.resetAt, now) : limits.formatAt(w.resetAt, now));
    const since = this.spentSinceCheck();
    const compact = this.limits.length > 4; // many tokens: one line for each spare, or they outgrow the window
    // The token in use, then the others by headroom (the best one to switch to first), failed ones last.
    const headroom = (r) => (r.active ? -2 : !r.ok ? 2 : (fullest(r.windows)?.utilization ?? 0));
    const items = [...this.limits].sort((a, b) => headroom(a) - headroom(b)).map((r) => {
      const small = compact && !r.active;
      const item = { name: clipName(r.name.replace(/^CLAUDE_CODE_OAUTH_/, ''), small ? 11 : 24), active: r.active, compact: small };
      if (!r.ok) return { ...item, error: reason(r.error) };
      const meters = windows.map(([id, label]) => {
        const w = r.windows.find((x) => x.id === id);
        if (!w) return { label };
        const full = this.worth[r.key]?.[id];
        return { label, used: w.utilization, level: levelOf(w), reset: resets(w), money: full ? `≈$${twoDigits(full * w.utilization + (r.active && id !== '7d_oi' ? since : 0))} / $${twoDigits(full)}` : '' };
      });
      return { ...item, meters: small ? meters : meters.filter((m) => m.used !== undefined) };
    });
    return { title, usedTitle: Object.keys(this.worth).length ? l10n.t('Used / limit') : '', resetTitle: l10n.t('Resets'), items };
  }

  /**
   * The API credit as the same kind of meter: the organization's spend covers every key, which all draw
   * on one balance, so there is one meter and a line for each key that does not work. Anthropic
   * reports no balance, and no spend at all without an Admin key.
   * @returns {import('./usageCard').Section}
   */
  apiSection() {
    const title = l10n.t('API credit');
    const keys = [...this.apiLimits].sort((a, b) => Number(!!b.active) - Number(!!a.active));
    const keyName = (r) => clipName(r.name.replace(/^ANTHROPIC_/, ''), 12);
    const broken = keys.filter((r) => !r.ok).map((r) => ({ name: keyName(r), active: r.active, error: reason(r.error) }));
    const working = keys.filter((r) => r.ok);
    const s = this.apiSpend;
    const label = working.length ? keyName(working[0]) + (working.length > 1 ? ` +${working.length - 1}` : '') : 'Admin';
    const active = !!working[0]?.active;
    if (!s) return { title, items: [...(working.length ? [{ name: label, active }] : []), ...broken] };
    if (!s.ok) return { title, items: [{ name: label, active, error: reason(s.error) }, ...broken] };
    // Finished days are Anthropic's own dollars; today (and a day its cost report has not caught up
    // with) is the token usage at list prices, hence the ≈.
    const approx = (usd, est) => `${est ? '≈' : ''}${money(usd)}`;
    const date = (t) => new Date(t).toLocaleDateString(l10n.locale(), { month: 'numeric', day: 'numeric', timeZone: 'UTC' });
    const { amount, expires, refresh } = this.apiCredit();
    // A credit renewed on one day, or a plan's monthly one, says the date it starts over; one renewed
    // within a range says the range; a fixed one ends, or just counts from its grant day.
    const range = refresh && refresh[0] !== refresh[1];
    const reset = !range && s.resetsAt ? date(s.resetsAt) : '';
    const when = range ? l10n.t('renews the {0}–{1}th', refresh[0], refresh[1])
      : reset ? '' : expires ? l10n.t('expires {0}', date(expires)) : l10n.t('since {0}', date(s.start));
    const note = [
      l10n.t('today {0}', approx(s.today, s.today > 0)),
      amount ? l10n.t('{0} left', money(Math.max(0, amount - s.spent))) : '',
      when,
      s.unpricedTokens ? l10n.t('{0} tokens unpriced', util.formatTokens(s.unpricedTokens)) : '',
    ].filter(Boolean).join(' · ');
    const spent = approx(s.spent, s.estimated);
    const used = amount ? { used: s.spent / amount, level: levelOf({ utilization: s.spent / amount }), money: `${spent} / ${money(amount)}` } : { money: spent };
    return { title, usedTitle: amount ? l10n.t('Used / limit') : '', resetTitle: reset && l10n.t('Resets'), items: [{ meters: [{ label, active, reset, ...used }], note }, ...broken] };
  }

  /** Exactly one short line, refresh first (at the end it was the part that wrapped): where the prices come from, when limits were checked. */
  footer(showCost) {
    const loc = l10n.locale();
    const parts = [];
    if (showCost) {
      parts.push(this.priceTable()
        ? l10n.t('{0} API list prices', limits.formatAt(this.prices.claudeAt || this.prices.fetchedAt))
        : l10n.t('built-in API list prices'));
    }
    if (this.cfg('usage.showLimits') && this.limitsAt) {
      parts.push(l10n.t('limits checked {0}', new Date(this.limitsAt).toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' })));
    }
    return `[${l10n.t('$(refresh) Refresh')}](command:${REFRESH_COMMAND})${parts.length ? ` · _${parts.join(' · ')}_` : ''}`;
  }

  dispose() {
    clearInterval(this.limitsTimer);
    this.tracker.dispose();
    this.themeListener.dispose();
    this.item.dispose();
  }
}

module.exports = { UsageStatus };
