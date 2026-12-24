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
/** Shares come in whole percents, so dollars are compared over at least this much of a rise. */
const CHUNK = 0.03;
/** How many of the latest chunks count: enough to even out rounding, few enough to follow a limit that changed. */
const CHUNKS = 10;
/** The steps to keep for them: a step is at least one percent. */
const KEEP = CHUNKS * 3;
/** A share that fell by more means a bigger plan or a limit reset early; by less, another VS Code window's newer check. */
const MIN_FALL = 0.05;

const ratio = (steps) => {
  const [usd, rise] = steps.reduce(([u, r], s) => [u + s.usd, r + s.rise], [0, 0]);
  return rise ? usd / rise : 0;
};

/**
 * Dollars a full window is worth, from what the latest rises of its share cost: all dollars over all of the rise,
 * without the chunks more than twice off the median one. Those are a burst of use outside Claude Code (share without
 * dollars) or work that another account paid for (dollars without share). However big, a burst is one chunk.
 * @param {{usd: number, rise: number}[]} steps
 * @returns {number} 0: less than a CHUNK was measured
 */
function measured(steps) {
  const chunks = [];
  let chunk = [];
  for (const s of [...steps].reverse()) { // from the latest: what is left over is the oldest
    chunk.push(s);
    if (chunk.reduce((sum, x) => sum + x.rise, 0) >= CHUNK - 1e-9) { chunks.push(chunk); chunk = []; }
  }
  const latest = chunks.slice(0, CHUNKS);
  const byWorth = latest.map(ratio).sort((x, y) => x - y);
  const median = byWorth[byWorth.length >> 1]; // of two the higher: use outside Claude Code is the likelier disturbance
  return ratio(latest.filter((c) => ratio(c) >= median / 2 && ratio(c) <= median * 2).flat());
}

/**
 * What a full limit window of each account is worth in dollars at API list prices, at once and at every check.
 * Each time the share of the account in use has risen, the dollars Claude Code spent meanwhile are one step, and the
 * latest steps say what the window is worth (see `measured`), so the estimate goes up and down with every check.
 * Until an account has been measured, the dollars spent per share used of all accounts together stand in, which
 * assumes they are on the same plan.
 * O(windows) questions to `spent`; at most KEEP steps a window are kept.
 * @param {{active?: string, windows?: Record<string, {resetAt: number, mark: {from: number, before: number, share: number} | null,
 *   steps: {usd: number, rise: number}[]}>}} state changed in place, to be kept between checks.
 *   windows: by "<account key> <window id>"; mark: where the step being measured began (dollars since `from`, less `before`)
 * @param {{key: string, active: boolean, ok: boolean, windows?: {id: string, utilization: number, resetAt?: number}[]}[]} results
 *   one per account; none is active while an API key pays
 * @param {(since: number, models: RegExp) => number} spent dollars since a time
 * @returns {Record<string, Record<string, number>>} account key -> window id -> dollars; what is not known yet is absent
 */
function learnWorth(state, results, spent, now = Date.now()) {
  const windows = (state.windows ??= {});
  for (const [name, w] of Object.entries(windows)) if (w.marks) windows[name] = fromMarks(w, WINDOWS[name.split(' ')[1]].models, spent, now);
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
        const w = (windows[`${key} ${id}`] ??= { resetAt: 0, mark: null, steps: [] });
        // Dollars are kept in slots of minutes, so what came just before now is counted and then taken off.
        const here = { from: now - HOUR, before: spent(now - HOUR, models), share: utilization };
        // Before the first check nobody was watching: only when there is one account is it known who used the window so far.
        const known = previous === undefined ? results.length === 1 : previous === key && w.mark;
        if (!known) w.mark = here;
        else if (Math.abs(w.resetAt - resetAt) > HOUR) w.mark = { from: resetAt - span, before: 0, share: 0 };
        else if (w.mark.share - utilization > MIN_FALL + 1e-9) Object.assign(w, { mark: here, steps: [] });
        w.resetAt = resetAt;
        const rise = utilization - w.mark.share;
        if (rise > 1e-9) {
          w.steps = [...w.steps, { usd: Math.max(0, spent(w.mark.from, models) - w.mark.before), rise }].slice(-KEEP);
          w.mark = here;
        }
      }
      const steps = windows[`${key} ${id}`]?.steps ?? [];
      const full = measured(steps) || pooled || ratio(steps);
      if (full) (worth[key] ??= {})[id] = full;
    }
  }
  return worth;
}

/** The server cuts or rounds to whole percents: until it says the next one, the share is below it. */
const BELOW_NEXT = 0.0099;

/**
 * The share of a window used by now. The server says whole percents; in between, the dollars spent move it.
 * @param {number} share as the server last said
 * @param {{full: number, sinceStep: number, sinceAnswer: number, live: boolean}} o dollars: of the full window, spent since
 *   the server first said this share, and since it last answered; live: every answer of Claude Code is seen, so the
 *   server would have said the next percent
 */
function liveShare(share, { full, sinceStep, sinceAnswer, live }) {
  const atAnswer = Math.min(Math.max(0, sinceStep - sinceAnswer) / full, BELOW_NEXT);
  const more = atAnswer + sinceAnswer / full;
  return Math.min(1, share + (live ? Math.min(more, BELOW_NEXT) : more));
}

/**
 * Newer windows put into the ones known. Answers to parallel requests arrive in any order, so within one window the
 * share only goes up; a limit reset early shows at the next check by request, which replaces all.
 */
function mergeWindows(known, newer) {
  const merged = new Map(known.map((w) => [w.id, w]));
  for (const w of newer) {
    const old = merged.get(w.id);
    if (!old || w.resetAt > old.resetAt || (w.resetAt === old.resetAt && w.utilization >= old.utilization)) merged.set(w.id, w);
  }
  return [...merged.values()];
}

/** A window as 12.0.27 kept it. Its marks are the steps; its highest span so far is dropped, one wrong check could set it. */
function fromMarks({ resetAt, marks }, models, spent, now) {
  const kept = marks.filter((m) => m.from > now - WINDOWS['7d'].span); // older transcripts are no longer counted
  const usd = kept.map((m) => spent(m.from, models) - m.before);
  const steps = kept.slice(1).map((m, i) => ({ usd: Math.max(0, usd[i] - usd[i + 1]), rise: m.share - kept[i].share }));
  return { resetAt, mark: kept.at(-1) ?? null, steps: steps.slice(-KEEP) };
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

module.exports = { WINDOWS, PROBE_MODELS, API_PROBE_MODELS, findSecrets, findTokens, findApiKeys, parseLimitHeaders, probeLimits, probeApiKey, learnWorth, liveShare, mergeWindows, formatIn, formatAt };
