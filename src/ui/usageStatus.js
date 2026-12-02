// Status bar item: today's token usage (all sessions) with a cost estimate, and the plan limits
// (5-hour / weekly windows) of the Claude subscription tokens configured in ~/.claude.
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
const MAX_TOKENS = 8;
const kinds = () => [
  ['input', l10n.t({ message: 'Input', comment: 'Token kind' })],
  ['output', l10n.t({ message: 'Output', comment: 'Token kind' })],
  ['cacheRead', l10n.t({ message: 'Cache read', comment: 'Token kind' })],
  ['cacheWrite', l10n.t({ message: 'Cache write', comment: 'Token kind' })],
];

const money = (x) => `$${x.toFixed(2)}`;
const pct = (u) => `${Math.round(u * 100)}%`;
/** Escape text placed inside a markdown table cell. */
const cell = (s) => String(s).replace(/([\\|*_`[\]<>])/g, '\\$1');
/** `five_hour` / `seven_day_opus` (representative claim) → window id `5h` / `7d_opus`. */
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
    this.limitsAt = 0;
    this.limitsBusy = false;
    this.limitsTimer = null;
    this.limitsEvery = 0;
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
    if (!this.cfg('usage.showLimits') && this.limits.length) { this.limits = []; if (this.totals) this.render(this.totals); }
  }

  async readTokens() {
    const read = async (f) => { try { return JSON.parse(await fs.promises.readFile(path.join(this.claudeDir, f), 'utf-8')); } catch { return null; } };
    return limits.findTokens({ settings: await read('settings.json'), credentials: await read('.credentials.json'), env: process.env });
  }

  /** Check every configured subscription token (in parallel). `force`: an explicit click. */
  async refreshLimits(force = false) {
    if (!this.cfg('usage.showLimits') || this.limitsBusy) return;
    if (force && Date.now() - this.limitsAt < MIN_FORCED_GAP_MS) return;
    this.limitsBusy = true;
    try {
      const tokens = (await this.readTokens()).slice(0, MAX_TOKENS);
      this.limits = await Promise.all(tokens.map(async (t) => ({ name: t.name, active: !!t.active, ...(await limits.probeLimits(t.token)) })));
      for (const r of this.limits) if (!r.ok) this.log.warn(`Plan limits for ${r.name}: ${r.error}`);
    } catch (e) {
      this.log.warn(`Plan limits check failed: ${e.message}`);
    } finally {
      this.limitsAt = Date.now();
      this.limitsBusy = false;
    }
    if (this.totals) this.render(this.totals);
  }

  /** The window that currently limits the in-use token (Anthropic's "representative claim"). */
  bindingWindow() {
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

    this.item.text = `$(pulse) ${fmt(tokens)}${showCost ? ` · ${money(t.cost)}` : ''}${w ? ` · ${w.id} ${pct(w.utilization)}` : ''}`;
    this.item.backgroundColor = w && (w.status === 'rejected' || w.utilization >= 0.98)
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : w && (w.status === 'allowed_warning' || w.utilization >= 0.9) ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;

    const md = new vscode.MarkdownString('', true);
    md.supportHtml = true; // only for <br> inside table cells; no styling
    md.isTrusted = { enabledCommands: [REFRESH_COMMAND] };
    this.renderUsage(md, t, tokens, showCost);
    if (this.cfg('usage.showLimits')) this.renderLimits(md);
    this.renderFooter(md, t, showCost);
    this.item.tooltip = md;
    this.item.show();
  }

  renderUsage(md, t, tokens, showCost) {
    const fmt = util.formatTokens;
    const models = Object.entries(t.byModel).filter(([, v]) => v.tokens > 0).sort((a, b) => b[1].tokens - a[1].tokens);
    const tokensText = l10n.t('{0} tokens', fmt(tokens));
    const sub = [
      showCost ? tokensText : null,
      models.length === 1 ? l10n.t('all on {0}', `\`${models[0][0].replace(/`/g, '')}\``) : models.length > 1 ? l10n.t('{0} models', models.length) : null,
      l10n.t('all sessions'),
    ].filter(Boolean).join(' · ');
    md.appendMarkdown(`#### ${l10n.t('{0} today', showCost ? money(t.cost) : tokensText)}\n\n${sub}\n\n`);

    const share = (k) => (t.cost > 0 ? t.costBy[k] / t.cost : 0);
    const [hTokens, hCost, hShare] = [l10n.t('Tokens'), l10n.t('Cost'), l10n.t('Share')];
    md.appendMarkdown([
      `| | ${hTokens} |${showCost ? ` ${hCost} | ${hShare} |` : ''}`,
      `|:--|--:|${showCost ? '--:|--:|' : ''}`,
      ...kinds().map(([k, label]) => `| ${label} | ${fmt(t[k])} |${showCost ? ` ${money(t.costBy[k])} | ${pct(share(k))} |` : ''}`),
    ].join('\n') + '\n\n');

    if (models.length > 1) {
      md.appendMarkdown([
        `| ${l10n.t('Model')} | ${hTokens} |${showCost ? ` ${hCost} |` : ''}`,
        `|:--|--:|${showCost ? '--:|' : ''}`,
        ...models.map(([m, v]) => `| \`${m.replace(/`/g, '')}\` | ${fmt(v.tokens)} |${showCost ? ` ${v.priced ? money(v.cost) : '—'} |` : ''}`),
      ].join('\n') + '\n\n');
    }
  }

  /** One row per token, one column per limit window any token reported (5 hours, Weekly, Weekly · Fable, …). */
  renderLimits(md) {
    md.appendMarkdown('---\n\n');
    const heading = l10n.t('Plan limits');
    if (!this.limitsAt) { md.appendMarkdown(`**${heading}** $(sync~spin) ${l10n.t('checking…')}\n\n`); return; }
    if (!this.limits.length) {
      md.appendMarkdown(`**${heading}** — _${l10n.t('no Claude subscription token ({0}) in {1} or {2}.', '`sk-ant-oat…`', '`~/.claude/settings.json`', '`~/.claude/.credentials.json`')}_\n\n`);
      return;
    }
    // Every token failed the same way (e.g. offline): one line, not one row per token.
    const errors = new Set(this.limits.map((r) => (r.ok ? null : r.error)));
    if (errors.size === 1 && !errors.has(null)) {
      const n = this.limits.length;
      md.appendMarkdown(`**${heading}** $(error) ${cell([...errors][0])}${n > 1 ? ` _${l10n.t('(all {0} tokens)', n)}_` : ''}\n\n`);
      return;
    }
    const cols = new Map();
    for (const r of this.limits) if (r.ok) for (const w of r.windows) if (!cols.has(w.id)) cols.set(w.id, w.label);
    const rank = (id) => (id === '5h' ? 0 : id === '7d' ? 1 : 2);
    const ids = [...cols.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const now = Date.now();
    const short = (name) => name.replace(/^CLAUDE_CODE_OAUTH_/, '').replace(/`/g, '');
    const windowCell = (w) => {
      if (!w) return '—';
      const flag = w.status === 'rejected' ? ' $(error)' : w.status === 'allowed_warning' ? ' $(warning)' : '';
      const at = w.resetAt ? limits.formatAt(w.resetAt, now) : '';
      const when = w.status === 'rejected' ? `**${l10n.t('limit reached')}**${at ? ` · ${at}` : ''}` : w.resetAt ? `${limits.formatIn(w.resetAt, now)} · ${at}` : '';
      return `\`${limits.bar(w.utilization, 10)}\` ${pct(w.utilization)}${flag}${when ? `<br>${when}` : ''}`;
    };
    const rows = this.limits.map((r) => {
      const name = `${r.active ? '$(check) ' : ''}\`${short(r.name)}\``;
      if (!r.ok) return `| ${name} | $(error) ${cell(r.error)} |${' |'.repeat(Math.max(0, ids.length - 1))}`;
      return `| ${name} | ${ids.map((id) => windowCell(r.windows.find((w) => w.id === id))).join(' | ')} |`;
    });
    md.appendMarkdown([
      `| ${heading} | ${ids.length ? ids.map((id) => cell(cols.get(id))).join(' | ') : ''} |`,
      `|:--|${ids.length ? ids.map(() => ':--|').join('') : ':--|'}`,
      ...rows,
    ].join('\n') + '\n\n');
  }

  renderFooter(md, t, showCost) {
    const fmt = util.formatTokens;
    const loc = l10n.locale();
    const at = (ms) => new Date(ms).toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
    const notes = [];
    if (showCost) {
      notes.push(this.priceTable()
        ? l10n.t('Cost at API list prices (price list {0} {1}); subscriptions bill differently.', new Date(this.prices.fetchedAt).toLocaleDateString(loc), at(this.prices.fetchedAt))
        : l10n.t('Cost at built-in API list prices; subscriptions bill differently.'));
      if (t.unpricedTokens) notes.push(l10n.t('{0} tokens from models without an official price are not priced.', fmt(t.unpricedTokens)));
    }
    if (this.cfg('usage.showLimits') && this.limitsAt) {
      notes.push(this.limits.length > 1 && this.limits.some((r) => r.ok)
        ? l10n.t('Limits checked {0} ($(check) = token in use).', at(this.limitsAt))
        : l10n.t('Limits checked {0}.', at(this.limitsAt)));
    }
    md.appendMarkdown(`---\n\n${notes.length ? `_${notes.join(' ')}_ ` : ''}[${l10n.t('$(refresh) Refresh')}](command:${REFRESH_COMMAND})`);
  }

  dispose() {
    clearInterval(this.limitsTimer);
    this.item.dispose();
  }
}

module.exports = { UsageStatus };
