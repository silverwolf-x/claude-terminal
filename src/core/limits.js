// Claude subscription plan limits (5-hour, weekly and Fable weekly windows) for the OAuth tokens
// configured locally, and whether Claude Platform API keys still work (spend: see apiSpend.js).
// Anthropic reports plan limits only as `anthropic-ratelimit-unified-*` response headers, so a check
// is the smallest possible request (max_tokens 1). Fable is the only model with a
// weekly limit of its own (`7d_oi`), and it comes back only for a request to Fable, so Fable is tried
// first and Haiku is the fallback.
// Tokens and keys are only ever sent to api.anthropic.com and never logged.

const l10n = require('../l10n');

const PROBE_URL = 'https://api.anthropic.com/v1/messages';
/** Tried in order until one returns limit headers (a model may be retired or not on the plan). */
const PROBE_MODELS = ['claude-fable-5-2', 'claude-haiku-4-5', 'claude-haiku-5-5'];
const OAUTH_PREFIX = 'sk-ant-oat';
const ACTIVE_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
/** Claude Platform (API) keys: pay-as-you-go from the organization's credit. */
const API_PREFIX = 'sk-ant-api';
const API_KEY_ENV = 'ANTHROPIC_API_KEY';
/** Cheapest first; a model the user has configured goes before these (limits are per model class). */
const API_PROBE_MODELS = ['claude-haiku-5-5', 'claude-haiku-4-5'];
const UNIFIED = 'anthropic-ratelimit-unified-';
const windowLabels = () => ({
  '5h': l10n.t('5 hours'), '7d': l10n.t('Weekly'), '7d_oi': l10n.t('Weekly · {0}', 'Fable'),
});

/**
 * Subscription tokens Claude Code could use, in Claude Code's own order of precedence (the first one
 * is marked `active`): settings.json `env.CLAUDE_CODE_OAUTH_TOKEN`, the process environment, the
 * `claude /login` credentials; then any other `sk-ant-oat…` values in settings.json `env` (spares).
 * Identical tokens are listed once.
 * @returns {{name: string, token: string, source: string, active?: boolean}[]}
 */
function findTokens({ settings, credentials, env } = {}) {
  const out = [];
  const seen = new Set();
  const add = (name, token, source) => {
    if (typeof token !== 'string' || !token.startsWith(OAUTH_PREFIX) || seen.has(token)) return;
    seen.add(token);
    out.push({ name, token, source });
  };
  const se = settings?.env && typeof settings.env === 'object' ? settings.env : {};
  add(ACTIVE_ENV, se[ACTIVE_ENV], 'settings.json');
  add(ACTIVE_ENV, env?.[ACTIVE_ENV], 'environment');
  add('claude /login', credentials?.claudeAiOauth?.accessToken, '.credentials.json');
  for (const [k, v] of Object.entries(se)) add(k, v, 'settings.json');
  if (out.length) out[0].active = true;
  return out;
}

/**
 * Parse `anthropic-ratelimit-unified-<window>-{utilization,reset,status}` headers, whatever windows
 * the plan has (5h, 7d, 7d_oi); an unknown one keeps its id as its label.
 * @param {Record<string, string>} h lower-case header name -> value
 * @returns {{windows: {id: string, label: string, utilization?: number, resetAt?: number, status?: string}[],
 *   status: string|null, representative: string|null} | null}
 */
function parseLimitHeaders(h) {
  const windows = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (!k.startsWith(UNIFIED)) continue;
    const m = /^(.+)-(utilization|reset|status)$/.exec(k.slice(UNIFIED.length));
    if (!m) continue;
    const w = (windows[m[1]] = windows[m[1]] || { id: m[1], label: windowLabels()[m[1]] || m[1] });
    if (m[2] === 'utilization') w.utilization = Number(v);
    else if (m[2] === 'reset') w.resetAt = Number(v) * 1000;
    else w.status = v;
  }
  const rank = (id) => (id === '5h' ? 0 : id === '7d' ? 1 : 2);
  const list = Object.values(windows)
    .filter((w) => Number.isFinite(w.utilization))
    .sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
  if (!list.length) return null;
  return { windows: list, status: h[UNIFIED + 'status'] || null, representative: h[UNIFIED + 'representative-claim'] || null };
}

/**
 * Claude Platform keys Claude Code could use: settings.json `env.ANTHROPIC_API_KEY`, then the process
 * environment (the first is marked `active` when it is `ANTHROPIC_API_KEY`: Claude Code prefers an API key over a subscription
 * login), then any other `sk-ant-api…` values in settings.json `env` (spares). Identical keys once.
 * @returns {{name: string, token: string, source: string, active?: boolean}[]}
 */
function findApiKeys({ settings, env } = {}) {
  const out = [];
  const seen = new Set();
  const add = (name, token, source) => {
    if (typeof token !== 'string' || !token.startsWith(API_PREFIX) || seen.has(token)) return;
    seen.add(token);
    out.push({ name, token, source });
  };
  const se = settings?.env && typeof settings.env === 'object' ? settings.env : {};
  add(API_KEY_ENV, se[API_KEY_ENV], 'settings.json');
  add(API_KEY_ENV, env?.[API_KEY_ENV], 'environment');
  for (const [k, v] of Object.entries(se)) add(k, v, 'settings.json');
  // Only the variable Claude Code reads is in use; a key under another name is a spare.
  if (out[0]?.name === API_KEY_ENV) out[0].active = true;
  return out;
}


function errorText(status, body) {
  let msg = '';
  try { msg = JSON.parse(body)?.error?.message || ''; } catch {}
  if (/credit balance/i.test(msg)) return l10n.t('out of credit');
  const what = status === 401 ? l10n.t('token invalid or expired') : status === 403 ? l10n.t('not allowed') : `HTTP ${status}`;
  return msg ? `${what}: ${msg.slice(0, 120)}` : what;
}

/**
 * One limit check for a token.
 * @returns {Promise<{ok: true, windows: object[], status: string|null, representative: string|null, org?: string, checkedAt: number}
 *   | {ok: false, error: string, checkedAt: number}>}
 */
async function probeLimits(token, { fetchImpl = globalThis.fetch, timeoutMs = 15000, now = Date.now } = {}) {
  let lastError = '';
  for (const model of PROBE_MODELS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(PROBE_URL, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          authorization: `Bearer ${token}`,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'oauth-2025-04-20',
          'content-type': 'application/json',
          'user-agent': 'claude-terminal-vscode',
        },
        body: JSON.stringify({
          model, max_tokens: 1,
          system: "You are Claude Code, Anthropic's official CLI for Claude.",
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
    } catch (e) {
      return { ok: false, error: e.name === 'AbortError' ? l10n.t('timed out') : l10n.t('network error: {0}', e.message), checkedAt: now() };
    } finally {
      clearTimeout(timer);
    }
    const h = {};
    res.headers.forEach((v, k) => { h[k.toLowerCase()] = v; });
    const limits = parseLimitHeaders(h); // also present on 429 "limit reached" responses
    const body = await res.text().catch(() => '');
    if (limits) return { ok: true, ...limits, org: h['anthropic-organization-id'], checkedAt: now() };
    lastError = errorText(res.status, body);
    if (res.status === 401) break; // the token itself is bad: no other model will help
    // otherwise (model retired, not on this plan, a bare 429 …) try the next model
  }
  return { ok: false, error: lastError || l10n.t('no limit information returned'), checkedAt: now() };
}

/**
 * Whether a Claude Platform key works: a plain 1-token request (no Claude Code system prompt or user
 * agent, which Anthropic bills against paid credit only). A 429 means the key works but is busy.
 * @param {string} key
 * @param {{model?: string}} [opts] a model the user works with, tried first
 * @returns {Promise<{ok: true, checkedAt: number} | {ok: false, error: string, checkedAt: number}>}
 */
async function probeApiKey(key, { model: preferred, fetchImpl = globalThis.fetch, timeoutMs = 15000, now = Date.now } = {}) {
  let lastError = '';
  const models = [...new Set([...(/^claude-[\w.-]+$/.test(preferred || '') ? [preferred] : []), ...API_PROBE_MODELS])];
  for (const model of models) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(PROBE_URL, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
      });
    } catch (e) {
      return { ok: false, error: e.name === 'AbortError' ? l10n.t('timed out') : l10n.t('network error: {0}', e.message), checkedAt: now() };
    } finally {
      clearTimeout(timer);
    }
    const body = await res.text().catch(() => '');
    if ((res.status >= 200 && res.status < 300) || res.status === 429) return { ok: true, checkedAt: now() };
    lastError = errorText(res.status, body);
    if (res.status === 401 || /credit balance/i.test(body)) break; // the key or its credit is the problem, not the model
  }
  return { ok: false, error: lastError || l10n.t('no answer'), checkedAt: now() };
}

const HOUR = 3600 * 1000;
/** How long each window is, and the models that count toward it. */
const WINDOWS = {
  '5h': { span: 5 * HOUR, models: /claude/ }, '7d': { span: 7 * 24 * HOUR, models: /claude/ }, '7d_oi': { span: 7 * 24 * HOUR, models: /fable/ },
};
/** Shares come in whole percents: over a smaller rise the dollars would be mostly rounding error. */
const MIN_RISE = 0.05;
/** A rise worth at least this much of the high ones was undisturbed. */
const ALONE = 0.85;
/** How many of the latest rises count: about a week of steady use. */
const KEEP = 20;

/**
 * What a full limit window of each account is worth in dollars at API list prices.
 * Each time the share of the account in use has risen by MIN_RISE, the dollars Claude Code spent meanwhile over
 * that rise say what a full window is worth. The share counts every use of the account, also by other programs,
 * on other computers and on claude.ai, while the dollars are Claude Code's alone. So other use can only make a rise
 * look worth less, never more, and the 90th percentile of the latest rises is about what Claude Code measured when
 * it was alone. The rises near it are added up, which evens out that shares come in whole percents.
 * (Worth x share) then is what everything together used.
 * A week is long, so Claude Code is seldom alone for 5% of it. But both shares count the same use, whoever's it is:
 * how much faster the 5-hour share rises than the weekly one says how many 5-hour windows a week is worth.
 * O(windows) questions to `spent`.
 * @param {{active?: string, at?: number, accounts?: Record<string, {last?: object, both: [number, number],
 *   windows: Record<string, {resetAt: number, from: number, before: number, share: number, rises: [number, number][]}>}>}} state
 *   changed in place, to be kept between checks. from, before, share: where the rise being measured began (dollars since `from`, less `before`); rises: [dollars, share];
 *   last: the shares of the check before; both: how much the 5-hour and the weekly share rose in the same time
 * @param {{key: string, active: boolean, ok: boolean, windows?: {id: string, utilization: number, resetAt?: number}[]}[]} results
 *   one per account; none is active while an API key pays
 * @param {(since: number, models: RegExp) => number} spent dollars since a time
 * @returns {Record<string, Record<string, number>>} account key -> window id -> dollars; what was not measured yet is absent
 */
function learnWorth(state, results, spent, now = Date.now()) {
  const accounts = (state.accounts ??= {});
  const inUse = results.find((r) => r.active);
  // Before the first check nobody was watching: only when there is one account is it known who used the window so far.
  const same = state.active === undefined ? results.length === 1 : state.active === inUse?.key;
  if (!inUse || inUse.ok) state.active = inUse?.key ?? '';
  const worth = {};
  for (const { key, windows } of results.filter((r) => r.ok)) {
    const account = (accounts[key] ??= { both: [0, 0], windows: {} });
    const open = Object.fromEntries(windows.filter((w) => WINDOWS[w.id] && w.resetAt > now).map((w) => [w.id, w]));

    const { last } = account;
    const rose = ['5h', '7d'].map((id) => (open[id] && last?.[id] && Math.abs(open[id].resetAt - last[id].resetAt) < HOUR ? open[id].utilization - last[id].utilization : NaN));
    if (rose.every((x) => x >= 0)) account.both = account.both.map((x, i) => (account.both[1] > 0.5 ? x / 2 : x) + rose[i]); // halved: plans change
    account.last = open;

    for (const { id, utilization, resetAt } of key === inUse?.key ? Object.values(open) : []) {
      const { span, models } = WINDOWS[id];
      const w = (account.windows[id] ??= { resetAt: 0, from: 0, before: 0, share: 0, rises: [] });
      // Dollars are kept in slots of minutes, so what came just before now is counted and then taken off.
      const startNow = () => Object.assign(w, { resetAt, from: now - HOUR, before: spent(now - HOUR, models), share: utilization });
      if (!same) startNow();
      else if (Math.abs(w.resetAt - resetAt) > HOUR) Object.assign(w, { resetAt, from: resetAt - span, before: 0, share: 0 });
      else if (utilization < w.share) { // a bigger plan, or a limit reset early
        if (w.share - utilization > MIN_RISE) { w.rises = []; account.both = [0, 0]; }
        startNow();
      }
      const rise = utilization - w.share;
      if (rise < MIN_RISE - 1e-9) continue;
      w.rises = [...w.rises, [spent(w.from, models) - w.before, rise]].slice(-KEEP);
      startNow();
    }

    for (const [id, { rises }] of Object.entries(account.windows)) {
      const byWorth = rises.map(([usd, rise]) => [usd / rise, rise]).sort((a, b) => b[0] - a[0]);
      let above = byWorth.reduce((sum, [, rise]) => sum + rise, 0) * 0.1;
      const high = byWorth.find(([, rise]) => (above -= rise) < 0)?.[0];
      if (!high) continue;
      const alone = byWorth.filter(([usd]) => usd >= ALONE * high);
      (worth[key] ??= {})[id] = alone.reduce((sum, [usd, rise]) => sum + usd * rise, 0) / alone.reduce((sum, [, rise]) => sum + rise, 0);
    }
    const [five, week] = account.both;
    if (week >= MIN_RISE - 1e-9 && worth[key]?.['5h']) worth[key]['7d'] = worth[key]['5h'] * five / week;
  }
  return worth;
}

/** "in 52m", "in 3h 5m", "in 4d 11h", "now". */
function formatIn(at, now = Date.now()) {
  const m = Math.round((at - now) / 60000);
  if (m <= 0) return l10n.t('now');
  if (m < 60) return l10n.t('in {0}m', m);
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? l10n.t('in {0}h {1}m', h, m % 60) : l10n.t('in {0}h', h);
  const d = Math.floor(h / 24);
  return h % 24 ? l10n.t('in {0}d {1}h', d, h % 24) : l10n.t('in {0}d', d);
}

/** Local clock time, with the weekday when it is not today: "18:00" / "Thu 07:00". */
function formatAt(at, now = Date.now()) {
  const d = new Date(at);
  const loc = l10n.locale();
  const time = d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString(loc, { weekday: 'short' })} ${time}`;
}

module.exports = { PROBE_MODELS, API_PROBE_MODELS, ACTIVE_ENV, findTokens, findApiKeys, parseLimitHeaders, probeLimits, probeApiKey, learnWorth, formatIn, formatAt };
