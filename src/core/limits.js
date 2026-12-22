// Claude subscription plan limits (5-hour, weekly and Fable weekly windows) for the OAuth tokens
// configured locally, and whether Claude Platform API keys still work (spend: see apiSpend.js).
// Anthropic reports plan limits only as `anthropic-ratelimit-unified-*` response headers, so a check
// is the smallest possible request (max_tokens 1). Fable is the only model with a
// weekly limit of its own (`7d_oi`), and it comes back only for a request to Fable, so Fable is tried
// first and Haiku is the fallback.
// Tokens and keys are only ever sent to api.anthropic.com and never logged.

const l10n = require('../l10n');
const { request, refusal } = require('./http');

const PROBE_URL = 'https://api.anthropic.com/v1/messages';
/** Tried in order until one returns limit headers (a model may be retired or not on the plan). */
const PROBE_MODELS = ['claude-fable-5-2', 'claude-haiku-4-5', 'claude-haiku-5-5'];
const OAUTH_PREFIX = 'sk-ant-oat';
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
 * The secrets with this prefix, each once: `name` in settings.json `env`, in the process environment, the
 * `claude /login` one, then any other in settings.json `env` (spares).
 * @returns {{name: string, token: string, source: string, active?: boolean}[]}
 */
function findSecrets(prefix, name, { settings, env, login } = {}) {
  const own = settings?.env && typeof settings.env === 'object' ? settings.env : {};
  const found = new Map();
  for (const [key, token, source] of [
    [name, own[name], 'settings.json'], [name, env?.[name], 'environment'], ['claude /login', login, '.credentials.json'],
    ...Object.entries(own).map(([k, v]) => [k, v, 'settings.json']),
  ]) if (typeof token === 'string' && token.startsWith(prefix) && !found.has(token)) found.set(token, { name: key, token, source });
  return [...found.values()];
}

/** Subscription tokens in Claude Code's own order of precedence: the first is the one in use. */
function findTokens({ settings, credentials, env } = {}) {
  const found = findSecrets(OAUTH_PREFIX, 'CLAUDE_CODE_OAUTH_TOKEN', { settings, env, login: credentials?.claudeAiOauth?.accessToken });
  if (found.length) found[0].active = true;
  return found;
}

/** Claude Platform keys. Only the variable Claude Code reads is in use (before any subscription); a key under another name is a spare. */
function findApiKeys({ settings, env } = {}) {
  const found = findSecrets(API_PREFIX, API_KEY_ENV, { settings, env });
  if (found[0]?.name === API_KEY_ENV) found[0].active = true;
  return found;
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
 * The smallest request, one model after the other until `read` finds what it looks for in an answer.
 * @param {(res: {status: number, headers: any, body: string}) => object | null} read
 * @param {(res: {status: number, body: string}) => boolean} hopeless no other model will help
 * @returns {Promise<{ok: true, checkedAt: number} | {ok: false, error: string, checkedAt: number}>}
 */
async function probe(models, headers, extra, read, hopeless, { now = Date.now, ...io }) {
  let error;
  for (const model of models) {
    let res;
    try {
      res = await request(PROBE_URL, {
        method: 'POST',
        headers: { 'anthropic-version': '2023-06-01', 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ model, max_tokens: 1, ...extra, messages: [{ role: 'user', content: 'hi' }] }),
      }, io);
    } catch (e) { return { ok: false, error: e.message, checkedAt: now() }; }
    const found = read(res);
    if (found) return { ok: true, ...found, checkedAt: now() };
    error = refusal(res, l10n.t('token invalid or expired'));
    if (hopeless(res)) break;
  }
  return { ok: false, error, checkedAt: now() };
}

/** One limit check for a subscription token. The headers also come with a 429 "limit reached". */
const probeLimits = (token, io = {}) => probe(
  PROBE_MODELS,
  { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'user-agent': 'claude-terminal-vscode' },
  { system: "You are Claude Code, Anthropic's official CLI for Claude." },
  ({ headers }) => {
    const h = Object.fromEntries(headers);
    const found = parseLimitHeaders(h);
    return found && { ...found, org: h['anthropic-organization-id'] };
  },
  ({ status }) => status === 401,
  io,
);

/**
 * Whether a Claude Platform key works: a plain request (no Claude Code system prompt or user agent, which
 * Anthropic bills against paid credit only). A 429 means the key works but is busy.
 * @param {{model?: string}} [o] a model the user works with, tried first
 */
const probeApiKey = (key, { model, ...io } = {}) => probe(
  [...new Set([...(/^claude-[\w.-]+$/.test(model || '') ? [model] : []), ...API_PROBE_MODELS])],
  { 'x-api-key': key }, {},
  ({ status }) => ((status >= 200 && status < 300) || status === 429 ? {} : null),
  ({ status, body }) => status === 401 || /credit balance/i.test(body),
  io,
);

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

module.exports = { PROBE_MODELS, API_PROBE_MODELS, findSecrets, findTokens, findApiKeys, parseLimitHeaders, probeLimits, probeApiKey, learnWorth, formatIn, formatAt };
