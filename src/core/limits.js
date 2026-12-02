// Claude subscription plan limits (5-hour, weekly and per-model weekly windows) for the OAuth tokens
// configured locally. Anthropic reports them only as `anthropic-ratelimit-unified-*` response
// headers, so a check is the smallest possible request (max_tokens 1). Per-model windows only come
// back for a request to that model: the Fable weekly limit (`7d_oi`) appears only when the probe
// itself goes to Fable, so Fable is tried first and Haiku is the fallback.
// Tokens are only ever sent to api.anthropic.com and never logged.

const l10n = require('../l10n');

const PROBE_URL = 'https://api.anthropic.com/v1/messages';
/** Tried in order until one returns limit headers (a model may be retired or not on the plan). */
const PROBE_MODELS = ['claude-fable-5-2', 'claude-haiku-4-5', 'claude-haiku-5-5'];
const OAUTH_PREFIX = 'sk-ant-oat';
const ACTIVE_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
const UNIFIED = 'anthropic-ratelimit-unified-';
const windowLabels = () => ({
  '5h': l10n.t('5 hours'), '7d': l10n.t('Weekly'), '7d_oi': l10n.t('Weekly · {0}', 'Fable'), '7d_opus': l10n.t('Weekly · {0}', 'Opus'),
  '7d_sonnet': l10n.t('Weekly · {0}', 'Sonnet'), '7d_oauth_apps': l10n.t('Weekly · {0}', l10n.t('apps')),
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
 * the plan has (5h, 7d, 7d_opus, …).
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

function errorText(status, body) {
  let msg = '';
  try { msg = JSON.parse(body)?.error?.message || ''; } catch {}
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

/** `██████████████░░░░░░` for 0.7 at width 20. */
function bar(fraction, width = 20) {
  const f = Math.max(0, Math.min(1, Number(fraction) || 0));
  const full = Math.round(f * width);
  return '█'.repeat(full) + '░'.repeat(width - full);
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

module.exports = { PROBE_MODELS, ACTIVE_ENV, findTokens, parseLimitHeaders, probeLimits, bar, formatIn, formatAt };
