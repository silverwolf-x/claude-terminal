// One timed HTTP request, for everything the extension sends or downloads.
const l10n = require('../l10n');

/**
 * The answer, whatever its status. Throws a readable reason when there is none. The status and headers count
 * even when the body breaks off: `broken` then says why, and `body` is empty.
 * @returns {Promise<{status: number, headers: Headers, body: string, broken?: Error}>}
 */
async function request(url, init, { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const readable = (e) => new Error(e.name === 'AbortError' ? l10n.t('timed out') : l10n.t('network error: {0}', e.cause?.message || e.message), { cause: e });
  try {
    const res = await fetchImpl(url, { ...init, signal: ctrl.signal });
    const answer = { status: res.status, headers: res.headers };
    try { return { ...answer, body: await res.text() }; } catch (e) { return { ...answer, body: '', broken: readable(e) }; }
  } catch (e) {
    throw readable(e);
  } finally {
    clearTimeout(timer);
  }
}

/** Why Anthropic refused a request. */
function refusal({ status, body }, unauthorized) {
  let msg = '';
  try { msg = JSON.parse(body)?.error?.message || ''; } catch { /* not JSON: the status says it */ }
  if (/credit balance/i.test(msg)) return l10n.t('out of credit');
  const what = status === 401 ? unauthorized : status === 403 ? l10n.t('not allowed') : `HTTP ${status}`;
  return msg ? `${what}: ${msg.slice(0, 120)}` : what;
}

module.exports = { request, refusal };
