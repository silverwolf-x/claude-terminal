// The plan-limits table of the usage tooltip, with the API credit as rows of the same table, and the
// status bar text, against a minimal vscode mock.
const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');

const load = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'vscode') {
    return {
      window: { createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }) },
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class { constructor(id) { this.id = id; } },
      MarkdownString: class { constructor(v = '') { this.value = v; } appendMarkdown(s) { this.value += s; return this; } },
    };
  }
  return load.call(this, req, ...rest);
};
const { UsageStatus } = require('../src/ui/usageStatus');
Module._load = load;

const DAY = 864e5;
const plan = { name: 'CLAUDE_CODE_OAUTH_TOKEN', active: true, ok: true, windows: [
  { id: '5h', utilization: 0.5, resetAt: Date.now() + 2 * 3600e3 },
  { id: '7d', utilization: 0.72, resetAt: Date.now() + 3 * DAY },
] };
/** A UsageStatus with only what the limits table reads: the settings, the checks and the spend. */
function status({ credit = {}, keys = [{ name: 'ANTHROPIC_API_KEY', active: true, ok: true }], spend, limits = [plan], worth = {} }) {
  const s = Object.create(UsageStatus.prototype);
  s.cfg = (k) => ({ 'usage.apiCredit': credit })[k];
  Object.assign(s, { limits, apiLimits: keys, apiSpend: spend, limitsAt: 1, limitsSkipped: 0, worth });
  return s;
}
const tooltip = (s) => { const md = { value: '', appendMarkdown(x) { this.value += x; } }; s.renderLimits(md); return md.value; };
const spend = (o = {}) => ({ ok: true, spent: 1.64, today: 1.25, estimated: true, unpricedTokens: 0, start: Date.UTC(2026, 11, 17), resetsAt: null, checkedAt: 0, ...o });
/** The table's rows as cells, markup kept. */
const rows = (md) => md.split('\n').filter((l) => l.startsWith('|') && !l.startsWith('|:--')).map((l) => l.slice(2, -2).split(' | '));

test('the API credit is part of the plan table: its meter sits in the same column as the plan meters', () => {
  const md = tooltip(status({ credit: { amount: 5, since: '2026-12-17' }, spend: spend(), worth: { '5h': 262 } }));
  const r = rows(md);
  assert.strictEqual(md.split('\n').filter((l) => l.startsWith('|:--')).length, 1, 'one table, one header separator');
  assert.ok(r.every((cells) => cells.length === r[0].length), 'every row has the same number of cells');
  assert.deepStrictEqual(r[2], ['**API credit**', '**Spent**', '**Left**', '**Today**'], 'a header row of its own');
  const [name, spent, left, today] = r[3];
  assert.match(name, /\$\(check\) API\\_KEY<br>&nbsp;/);
  assert.strictEqual(r[0][1], '5 hours ≈$260', 'what the full window is worth');
  assert.match(r[1][1], /█.* 50%<br>≈\$130 left · /, 'a plan cell: meter and share, then the dollars left and the reset');
  assert.doesNotMatch(r[1][2], /\$/, 'no estimate, no dollars');
  assert.match(spent, /█.* 33%<br>≈\$1\.64 \/ \$5\.00$/, 'the same shape in the same column');
  assert.match(left, /^\$3\.36<br>/);
  assert.match(today, /^≈\$1\.25<br>/);
});

test('a promotional credit never resets: it shows its expiry, or the day it was granted', () => {
  const left = (credit) => rows(tooltip(status({ credit, spend: spend() })))[3][2];
  assert.match(left({ amount: 5, since: '2026-12-17', expires: '2027-12-17' }), /<br>expires 12\/17$/);
  assert.match(left({ amount: 5, since: '2026-12-17' }), /<br>since 12\/17$/);
  assert.doesNotMatch(left({ amount: 5, since: '2026-12-17' }), /resets/);
  // A plan's monthly credit starts over on the 1st.
  const monthly = rows(tooltip(status({ credit: { amount: 100 }, spend: spend({ resetsAt: Date.UTC(2027, 0, 1), start: Date.UTC(2026, 11, 1) }) })))[3][2];
  assert.match(monthly, /<br>resets 1\/1$/);
});

test('a monthly renewed credit counts from the latest renewal day and labels its range', () => {
  const s = status({ credit: { amount: 100, refresh: '12-20' } });
  // Before the 12th: the window is last month's; on the 12th it moves to this month's.
  assert.strictEqual(s.apiCredit(Date.UTC(2026, 11, 5)).since, Date.UTC(2026, 10, 12));
  assert.strictEqual(s.apiCredit(Date.UTC(2026, 11, 5)).resetsAt, Date.UTC(2026, 11, 12));
  const dec17 = s.apiCredit(Date.UTC(2026, 11, 17, 12));
  assert.deepStrictEqual([dec17.since, dec17.resetsAt, dec17.refresh], [Date.UTC(2026, 11, 12), Date.UTC(2027, 0, 12), [12, 20]]);
  const left = rows(tooltip(status({ credit: { amount: 100, refresh: '12-20' }, spend: spend({ resetsAt: dec17.resetsAt, start: dec17.since }) })))[3][2];
  assert.match(left, /<br>renews the 12–20th$/);
  // One renewal day: the date it starts over, like a plan window.
  const single = rows(tooltip(status({ credit: { amount: 100, refresh: '20' }, spend: spend({ resetsAt: Date.UTC(2026, 11, 20), start: Date.UTC(2026, 10, 20) }) })))[3][2];
  assert.match(single, /<br>resets 12\/20$/);
});

test('the status bar shows the share of the credit, or the dollars without an amount', () => {
  const s = status({ credit: { amount: 5, since: '2026-12-17' }, spend: spend() });
  assert.deepStrictEqual([s.bindingWindow().id, s.bindingWindow().utilization], ['API', 1.64 / 5]);
  assert.strictEqual(status({ spend: spend() }).bindingWindow().text, 'API $1.64');
});

test('over the credit: the share is capped at 100% and flagged; nothing is left', () => {
  const [, spent, left] = rows(tooltip(status({ credit: { amount: 1 }, spend: spend({ spent: 1.4, estimated: false }) })))[3];
  assert.match(spent, /\$\(error\) 100%<br>\$1\.40 \/ \$1\.00/);
  assert.match(left, /^\$0\.00<br>/);
});

test('without an amount: just the dollars spent, no meter', () => {
  const [, spent] = rows(tooltip(status({ spend: spend({ estimated: false }) })))[3];
  assert.match(spent, /^\$1\.64<br>/);
  assert.doesNotMatch(spent, /█/);
});

test('only API, no subscription token: the credit heads the table itself', () => {
  const r = rows(tooltip(status({ limits: [], credit: { amount: 5 }, spend: spend() })));
  assert.deepStrictEqual(r[0], ['API credit', 'Spent', 'Left', 'Today']);
});

test('no Admin key: a note says how to add one; a broken key gets a row with its reason', () => {
  const md = tooltip(status({ keys: [{ name: 'ANTHROPIC_API_KEY', active: true, ok: false, error: 'out of credit' }, { name: 'SPARE', ok: true }], spend: null }));
  assert.match(md, /ANTHROPIC_ADMIN_KEY/);
  const r = rows(md);
  assert.ok(r.some((c) => c[0] === 'SPARE' && c[1] === '—'));
  assert.ok(r.some((c) => /\$\(check\) API\\_KEY/.test(c[0]) && c[1] === '$(error) out of credit'));
  const s = status({ keys: [{ name: 'ANTHROPIC_API_KEY', active: true, ok: false, error: 'out of credit' }], spend: null });
  assert.deepStrictEqual([s.bindingWindow().text, s.bindingWindow().status], ['API $(error)', 'rejected']);
});

test('the spend check failed: its reason, never a stale amount', () => {
  const md = tooltip(status({ spend: { ok: false, error: 'Admin key invalid: invalid x-api-key', checkedAt: 0 } }));
  assert.match(md, /\| \$\(error\) Admin key invalid \|/);
  assert.doesNotMatch(md, /\$\d/);
});
