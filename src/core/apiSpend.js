// What a Claude Console organization spent on the API, in dollars: since a promotional credit was
// granted, or in the current month for a plan's monthly credit. Anthropic has no
// balance endpoint, and a normal key (sk-ant-api…) may not read any billing data, so this takes an
// Admin key (sk-ant-admin…, which cannot call models and so cannot spend credit):
//   - cost_report: the official dollars of each finished UTC day (amounts in cents);
//   - usage_report/messages: tokens per model, near real time, priced at API list prices for today
//     and for any finished day the cost report has not caught up with yet (marked as estimated).
// The key is only ever sent to api.anthropic.com and never logged.

const l10n = require('../l10n');
const { request, refusal } = require('./http');
const { findSecrets } = require('./limits');

const BASE = 'https://api.anthropic.com/v1/organizations';
const DAY = 24 * 3600 * 1000;
/** Each report is paged (31 days a page): enough for a credit granted two years ago. */
const MAX_PAGES = 24;
/** Server-side web search is billed per request: $10 per 1,000. */
const WEB_SEARCH_USD = 0.01;

/** The Admin key: `ANTHROPIC_ADMIN_KEY` in settings.json `env` or the environment, else any other in settings.json. */
function findAdminKey(where) {
  const [key] = findSecrets('sk-ant-admin', 'ANTHROPIC_ADMIN_KEY', where);
  return key ? { name: key.name, token: key.token } : null;
}

const utcDay = (t) => Math.floor(t / DAY) * DAY;
const monthStart = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const nextMonthStart = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
const iso = (t) => new Date(t).toISOString().replace('.000Z', 'Z');

/** Dollars per UTC day from cost_report buckets (amounts are cents as decimal strings). Days without rows are absent. */
function costByDay(buckets) {
  const out = new Map();
  for (const b of buckets || []) {
    if (!b?.results?.length) continue;
    const cents = b.results.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    out.set(utcDay(Date.parse(b.starting_at)), cents / 100);
  }
  return out;
}

/**
 * Dollars of usage_report rows (grouped by model) at list prices.
 * @param {(model: string) => any} priceOf a resolvePrice-style lookup: USD per million tokens, or null
 * @returns {{byDay: Map<number, number>, unpricedByDay: Map<number, number>}} unpriced: tokens of models with no known price
 */
function usageCostByDay(buckets, priceOf) {
  const byDay = new Map();
  const unpricedByDay = new Map();
  for (const b of buckets || []) {
    for (const r of b?.results || []) {
      const input = r.uncached_input_tokens || 0;
      const write1h = r.cache_creation?.ephemeral_1h_input_tokens || 0;
      const write5m = r.cache_creation?.ephemeral_5m_input_tokens || 0;
      const read = r.cache_read_input_tokens || 0;
      const output = r.output_tokens || 0;
      const day = utcDay(Date.parse(b.starting_at));
      const p = priceOf(r.model);
      if (!p) { unpricedByDay.set(day, (unpricedByDay.get(day) || 0) + input + write1h + write5m + read + output); continue; }
      const usd = (input * p.input + write5m * p.cacheWrite5m + write1h * p.cacheWrite1h + read * p.cacheRead + output * p.output) / 1e6
        + (r.server_tool_use?.web_search_requests || 0) * WEB_SEARCH_USD;
      byDay.set(day, (byDay.get(day) || 0) + usd);
    }
  }
  return { byDay, unpricedByDay };
}

/** Every bucket of one report, following `next_page`. Throws a readable reason. */
async function readReport(path, params, key, io) {
  const buckets = [];
  const q = new URLSearchParams(params);
  for (let i = 0; i < MAX_PAGES; i++) {
    const res = await request(`${BASE}/${path}?${q}`, { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } }, io);
    if (res.status !== 200) throw new Error(refusal(res, l10n.t('Admin key invalid')));
    if (res.broken) throw res.broken;
    let json;
    try { json = JSON.parse(res.body); } catch (e) { throw new Error(l10n.t('unreadable answer'), { cause: e }); }
    buckets.push(...(json.data || []));
    if (!json.has_more || !json.next_page) break;
    q.set('page', json.next_page);
  }
  return buckets;
}

/**
 * What the Admin key's organization spent since `since` (a monthly credit's refresh day, or a fixed
 * grant day), else in the current UTC calendar month.
 * @param {string} key sk-ant-admin…
 * @param {{priceOf: (model: string) => any, since?: number | null, resetsAt?: number | null, now?: () => number, fetchImpl?: typeof fetch, timeoutMs?: number}} opts
 * @returns {Promise<{ok: true, spent: number, today: number, estimated: boolean, unpricedTokens: number,
 *   start: number, resetsAt: number | null, checkedAt: number} | {ok: false, error: string, checkedAt: number}>}
 *   resetsAt: when the window starts over; null for spend counted from a fixed day
 */
async function fetchSpend(key, { priceOf, since = null, resetsAt = null, now = Date.now, fetchImpl, timeoutMs = 20000 } = {}) {
  const t = now();
  const today = utcDay(t);
  const start = Number.isFinite(since) ? Math.min(utcDay(since), today) : monthStart(t);
  const io = { fetchImpl, timeoutMs };
  try {
    const finished = today > start;
    const [cost, daily, hourly] = await Promise.all([
      finished ? readReport('cost_report', { starting_at: iso(start), ending_at: iso(today), bucket_width: '1d', limit: '31' }, key, io) : [],
      finished ? readReport('usage_report/messages', { starting_at: iso(start), ending_at: iso(today), bucket_width: '1d', limit: '31', 'group_by[]': 'model' }, key, io) : [],
      readReport('usage_report/messages', { starting_at: iso(today), bucket_width: '1h', limit: '24', 'group_by[]': 'model' }, key, io),
    ]);
    const official = costByDay(cost);
    const past = usageCostByDay(daily, priceOf);
    const now_ = usageCostByDay(hourly, priceOf);
    let spent = 0;
    let estimated = false;
    // Unpriced tokens matter only where the estimate is used: Anthropic's own figure covers the rest.
    let unpricedTokens = now_.unpricedByDay.get(today) || 0;
    for (let d = start; d < today; d += DAY) {
      if (official.has(d)) spent += official.get(d);
      else {
        if (past.byDay.get(d)) { spent += past.byDay.get(d); estimated = true; }
        unpricedTokens += past.unpricedByDay.get(d) || 0;
      }
    }
    const todayUsd = now_.byDay.get(today) || 0;
    if (todayUsd) estimated = true;
    spent += todayUsd;
    return {
      ok: true, spent, today: todayUsd, estimated, unpricedTokens, start,
      resetsAt: Number.isFinite(since) ? (Number.isFinite(resetsAt) ? resetsAt : null) : nextMonthStart(t), checkedAt: t,
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e).replace(/sk-ant-[\w-]+/g, '…'), checkedAt: t };
  }
}

module.exports = { findAdminKey, costByDay, usageCostByDay, fetchSpend };
