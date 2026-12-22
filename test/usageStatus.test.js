// The usage card (what its picture says, line by line) and the status bar text, against a minimal vscode mock.
const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');

const load = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'vscode') {
    return {
      window: { activeColorTheme: { kind: 2 } },
      ThemeColor: class { constructor(id) { this.id = id; } },
      MarkdownString: class { constructor(v = '') { this.value = v; } appendMarkdown(s) { this.value += s; return this; } },
    };
  }
  return load.call(this, req, ...rest);
};
const { UsageStatus } = require('../src/ui/usageStatus');
Module._load = load;

const DAY = 864e5;
const plan = { key: 'a', name: 'CLAUDE_CODE_OAUTH_TOKEN', active: true, ok: true, windows: [
  { id: '5h', utilization: 0.5, resetAt: Date.now() + 2 * 3600e3 },
  { id: '7d', utilization: 0.72, resetAt: Date.now() + 3 * DAY },
] };
const NOTHING_TODAY = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, byModel: {}, costBy: {} };
/** A UsageStatus with only what rendering reads: the settings, the checks and the spend. */
function status({ credit = {}, keys = [{ name: 'ANTHROPIC_API_KEY', active: true, ok: true }], spend, limits = [plan], worth = {} }) {
  const s = Object.create(UsageStatus.prototype);
  s.cfg = (k) => ({ 'usage.apiCredit': credit, 'usage.showLimits': true })[k];
  return Object.assign(s, { limits, apiLimits: keys, apiSpend: spend, limitsAt: 1, limitsSkipped: 0, worth, item: { show() {} } });
}
/** The picture's texts, one string per line of it, then the Markdown below. */
function shown(s) {
  s.render(NOTHING_TODAY);
  const md = s.item.tooltip.value;
  const svg = Buffer.from(/base64,([^"]+)/.exec(md)[1], 'base64').toString();
  const byLine = new Map();
  for (const [, y, text] of svg.matchAll(/<text x="[^"]+" y="([^"]+)"[^>]*>([^<]*)/g)) byLine.set(y, [...(byLine.get(y) || []), text]);
  return { lines: [...byLine.values()].map((t) => t.join(' ')), notes: md.split('\n\n').slice(1).join('\n') };
}
const line = (s, start) => shown(s).lines.find((l) => l.startsWith(start));
const spend = (o = {}) => ({ ok: true, spent: 1.64, today: 1.25, estimated: true, unpricedTokens: 0, start: Date.UTC(2026, 11, 17), resetsAt: null, checkedAt: 0, ...o });

test('plan windows and the API credit read alike: share, then dollars used of the full limit', () => {
  const s = status({ credit: { amount: 5, since: '2026-12-17' }, spend: spend(), worth: { a: { '5h': 262 } } });
  assert.match(line(s, '5 hours'), /^5 hours 50% ≈\$130 \/ \$260 /);
  assert.match(line(s, 'Weekly'), /^Weekly 72% [^$]+$/, 'no estimate, no dollars');
  assert.strictEqual(line(s, 'API_KEY'), 'API_KEY 33% ≈$1.64 / $5.00');
  assert.strictEqual(line(s, 'today'), 'today ≈$1.25 · $3.36 left · since 12/17');
});

test('the credit says when it ends or starts over, and counts from the latest renewal day', () => {
  const says = (credit, o) => { const s = status({ credit, spend: spend(o) }); return `${line(s, 'API_KEY')} | ${line(s, 'today')}`; };
  assert.match(says({ amount: 5, since: '2026-12-17', expires: '2027-12-17' }), /5\.00 \| .* expires 12\/17$/);
  assert.match(says({ amount: 100 }, { resetsAt: Date.UTC(2027, 0, 1) }), /100\.00 1\/1 \| .* left$/, "a plan's monthly credit starts over on the 1st");
  assert.match(says({ amount: 100, refresh: '20' }, { resetsAt: Date.UTC(2026, 11, 20) }), /100\.00 12\/20 \| .* left$/);
  assert.match(says({ amount: 100, refresh: '12-20' }, { resetsAt: Date.UTC(2027, 0, 12) }), /100\.00 \| .* renews the 12–20th$/);
  // Before the 12th the window is last month's; on the 12th it moves to this month's.
  const s = status({ credit: { amount: 100, refresh: '12-20' } });
  assert.deepStrictEqual([s.apiCredit(Date.UTC(2026, 11, 5)).since, s.apiCredit(Date.UTC(2026, 11, 5)).resetsAt], [Date.UTC(2026, 10, 12), Date.UTC(2026, 11, 12)]);
  assert.deepStrictEqual([s.apiCredit(Date.UTC(2026, 11, 17, 12)).since, s.apiCredit(Date.UTC(2026, 11, 17, 12)).resetsAt], [Date.UTC(2026, 11, 12), Date.UTC(2027, 0, 12)]);
});

test('the status bar shows the share of the credit, or the dollars without an amount', () => {
  const text = (o) => { const s = status(o); s.render(NOTHING_TODAY); return s.item.text; };
  assert.match(text({ credit: { amount: 5, since: '2026-12-17' }, spend: spend() }), /API 33%$/);
  assert.match(text({ spend: spend() }), /API \$1\.64$/);
  assert.match(text({ keys: [{ name: 'ANTHROPIC_API_KEY', active: true, ok: false, error: 'out of credit' }], spend: null }), /API \$\(error\)$/);
});

test('over the credit: 100% and nothing left; without an amount: just the dollars', () => {
  const over = status({ credit: { amount: 1 }, spend: spend({ spent: 1.4, estimated: false }) });
  assert.strictEqual(line(over, 'API_KEY'), 'API_KEY 100% $1.40 / $1.00');
  assert.match(line(over, 'today'), / \$0\.00 left /);
  assert.strictEqual(line(status({ limits: [], spend: spend({ estimated: false }) }), 'API_KEY'), 'API_KEY $1.64');
});

test('what does not work says why, never a stale amount', () => {
  const failed = shown(status({ spend: { ok: false, error: 'Admin key invalid: invalid x-api-key', checkedAt: 0 } }));
  assert.ok(failed.lines.includes('API_KEY Admin key invalid'));
  assert.doesNotMatch(failed.lines.join(), /\$\d/);
  const noAdmin = shown(status({ keys: [{ name: 'ANTHROPIC_API_KEY', active: true, ok: false, error: 'out of credit' }, { name: 'SPARE', ok: true }], spend: null }));
  assert.ok(noAdmin.lines.includes('API_KEY out of credit') && noAdmin.lines.includes('SPARE'));
  assert.match(noAdmin.notes, /ANTHROPIC_ADMIN_KEY/);
});
