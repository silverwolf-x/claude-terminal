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

/**
 * What a full limit window of each account is worth in dollars at API list prices, at once and at every check.
 * For the account in use, each earlier check of the window starts a span: the dollars Claude Code spent since,
 * over the rise of the share since. Shares are whole percents, so the true rise is under rise + 1 point, and
 * other use of the account only adds share, never dollars. So every span is a lower bound and the highest is the
 * closest; it counts for a week. Until an account has been measured over MIN_RISE, the dollars spent per share
 * used of all accounts together stand in, which assumes they are on the same plan.
 * O(marks) questions to `spent`, at most about 100 marks a window.
 * @param {{active?: string, windows?: Record<string, {resetAt: number, marks: {from: number, before: number, share: number}[],
 *   best: {usd: number, rise: number, at: number} | null}>}} state changed in place, to be kept between checks.
 *   windows: by "<account key> <window id>"; marks: where each span began (dollars since `from`, less `before`);
 *   best: the highest span so far
 * @param {{key: string, active: boolean, ok: boolean, windows?: {id: string, utilization: number, resetAt?: number}[]}[]} results
 *   one per account; none is active while an API key pays
 * @param {(since: number, models: RegExp) => number} spent dollars since a time
 * @returns {Record<string, Record<string, number>>} account key -> window id -> dollars; what is not known yet is absent
 */
function learnWorth(state, results, spent, now = Date.now()) {
  const windows = (state.windows ??= {});
  const inUse = results.find((r) => r.active);
  const previous = state.active;
  if (!inUse || inUse.ok) state.active = inUse?.key ?? '';
  const worth = {};
  for (const [id, { span, models }] of Object.entries(WINDOWS)) {
    const open = results.filter((r) => r.ok).flatMap((r) => r.windows.filter((w) => w.id === id && w.resetAt > now).map((w) => ({ ...w, key: r.key, active: r === inUse })));
    if (!open.length) continue;
    const used = open.reduce((sum, w) => sum + w.utilization, 0);
    const pooled = used ? spent(Math.min(...open.map((w) => w.resetAt)) - span, models) / used : 0;
    for (const { key, active, utilization, resetAt } of open) {
      if (active) {
        const w = (windows[`${key} ${id}`] ??= { resetAt: 0, marks: [], best: null });
        // Dollars are kept in slots of minutes, so what came just before now is counted and then taken off.
        const mark = { from: now - HOUR, before: spent(now - HOUR, models), share: utilization };
        // Before the first check nobody was watching: only when there is one account is it known who used the window so far.
        const known = previous === undefined ? results.length === 1 : previous === key && w.marks.length > 0;
        if (!known) w.marks = [mark];
        else if (Math.abs(w.resetAt - resetAt) > HOUR) w.marks = [{ from: resetAt - span, before: 0, share: 0 }];
        else if (utilization < w.marks.at(-1).share) { // a bigger plan, or a limit reset early
          if (w.marks.at(-1).share - utilization > MIN_RISE + 1e-9) w.best = null;
          w.marks = [mark];
        }
        w.resetAt = resetAt;
        for (const { from, before, share } of w.marks) {
          const b = { usd: spent(from, models) - before, rise: utilization - share, at: now };
          if (!w.best || now - w.best.at > 7 * 24 * HOUR || b.usd / (b.rise + 0.01) >= w.best.usd / (w.best.rise + 0.01)) w.best = b;
        }
        if (utilization > w.marks.at(-1).share) w.marks.push(mark);
      }
      const best = windows[`${key} ${id}`]?.best;
      const measured = best ? best.usd / (best.rise + 0.01) : 0;
      const full = best?.rise >= MIN_RISE - 1e-9 ? measured : Math.max(measured, pooled);
      if (full) (worth[key] ??= {})[id] = full;
    }
  }
  return worth;
}

/** What 12.0.25 and 12.0.26 measured, as a `state` of learnWorth: the best rise, and where the one being measured began. */
function fromOlderState({ active, accounts = {} }, now = Date.now()) {
  const windows = {};
  for (const [key, account] of Object.entries(accounts)) {
    for (const [id, { resetAt, from, before, share, rises }] of Object.entries(account.windows)) {
      const [best] = rises.map(([usd, rise]) => ({ usd, rise, at: now })).sort((a, b) => b.usd / (b.rise + 0.01) - a.usd / (a.rise + 0.01));
      windows[`${key} ${id}`] = { resetAt, marks: [{ from, before, share }], best: best || null };
    }
  }
  return { active, windows };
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

module.exports = { PROBE_MODELS, API_PROBE_MODELS, findSecrets, findTokens, findApiKeys, parseLimitHeaders, probeLimits, probeApiKey, learnWorth, fromOlderState, formatIn, formatAt };
