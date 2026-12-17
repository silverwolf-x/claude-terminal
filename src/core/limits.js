// Claude subscription plan limits (5-hour, weekly and Fable weekly windows) for the OAuth tokens
// configured locally, and the per-minute rate limits left on Claude Platform API keys. Anthropic
// reports plan limits only as `anthropic-ratelimit-unified-*` response headers, so a check is the
// smallest possible request (max_tokens 1). Fable is the only model with a
// weekly limit of its own (`7d_oi`), and it comes back only for a request to Fable, so Fable is tried
// first and Haiku is the fallback.
// Tokens and keys are only ever sent to api.anthropic.com and never logged.

const l10n = require('../l10n');

const PROBE_URL = 'https://api.anthropic.com/v1/messages';
/** Tried in order until one returns limit headers (a model may be retired or not on the plan). */
const PROBE_MODELS = ['claude-fable-5-2', 'claude-haiku-4-5', 'claude-haiku-5-5'];
const OAUTH_PREFIX = 'sk-ant-oat';
const ACTIVE_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
/** Claude Platform (API) keys: pay-as-you-go, reported by plain per-minute rate-limit headers. */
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

const API_WINDOW_IDS = ['requests', 'input-tokens', 'output-tokens', 'tokens'];

/**
 * Parse `anthropic-ratelimit-{requests,input-tokens,output-tokens,tokens}-{limit,remaining,reset}`
 * headers of a Claude Platform response. `utilization` is the share already used (1 - remaining/limit),
 * so a window reads like a plan-limit window; `resetAt` is when the allowance is full again.
 * @param {Record<string, string>} h lower-case header name -> value
 * @returns {{windows: {id: string, limit: number, remaining: number, utilization: number, resetAt?: number}[]} | null}
 */
function parseApiLimitHeaders(h) {
  const windows = [];
  for (const id of API_WINDOW_IDS) {
    const get = (k) => h?.[`anthropic-ratelimit-${id}-${k}`];
    if (get('limit') === undefined || get('remaining') === undefined) continue;
    const limit = Number(get('limit'));
    const remaining = Number(get('remaining'));
    if (!(limit > 0) || !Number.isFinite(remaining)) continue;
    const resetAt = Date.parse(get('reset'));
    windows.push({
      id, limit, remaining: Math.max(0, remaining),
      utilization: Math.min(1, Math.max(0, 1 - remaining / limit)),
      ...(Number.isFinite(resetAt) ? { resetAt } : {}),
    });
  }
  return windows.length ? { windows } : null;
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
 * @returns {Promise<{ok: true, windows: object[], status: string|null, representative: string|null, checkedAt: number}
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
    if (limits) return { ok: true, ...limits, checkedAt: now() };
    lastError = errorText(res.status, body);
    if (res.status === 401) break; // the token itself is bad: no other model will help
    // otherwise (model retired, not on this plan, a bare 429 …) try the next model
  }
  return { ok: false, error: lastError || l10n.t('no limit information returned'), checkedAt: now() };
}

/**
 * One limit check for a Claude Platform key: a 1-token request whose rate-limit headers (also on a 429)
 * say how much of the per-minute allowance is left and when it refills. Anthropic has no balance
 * endpoint for a normal key, so this is the only quota it reports. The request is a plain API call:
 * no Claude Code system prompt or user agent, which Anthropic bills against paid credit only.
 * @param {string} key
 * @param {{model?: string}} [opts] a model the user works with, tried first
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
    const h = {};
    res.headers.forEach((v, k) => { h[k.toLowerCase()] = v; });
    const parsed = parseApiLimitHeaders(h);
    const body = await res.text().catch(() => '');
    if (parsed) return { ok: true, ...parsed, checkedAt: now() };
    lastError = errorText(res.status, body);
    if (res.status === 401 || /credit balance/i.test(body)) break; // the key or its credit is the problem, not the model
  }
  return { ok: false, error: lastError || l10n.t('no limit information returned'), checkedAt: now() };
}

/** How many of `width` meter cells a fraction fills: 14 of 20 for 0.7 (clamped to 0..width). */
function filledCells(fraction, width = 20) {
  const f = Math.max(0, Math.min(1, Number(fraction) || 0));
  return Math.round(f * width);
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

module.exports = { PROBE_MODELS, API_PROBE_MODELS, ACTIVE_ENV, findTokens, findApiKeys, parseLimitHeaders, parseApiLimitHeaders, probeLimits, probeApiKey, filledCells, formatIn, formatAt };
