// The API credit row of the usage tooltip and the status bar text, against a minimal vscode mock.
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

const RESETS = Date.UTC(2027, 0, 1);
/** A UsageStatus with only what the API row reads: the settings, the key checks and the spend. */
function status({ budget = 0, keys = [{ name: 'ANTHROPIC_API_KEY', active: true, ok: true }], spend }) {
  const s = Object.create(UsageStatus.prototype);
  s.cfg = (k) => ({ 'usage.apiMonthlyBudget': budget })[k];
  s.limits = [];
  s.apiLimits = keys;
  s.apiSpend = spend;
  return s;
}
const tooltip = (s) => { const md = { value: '', appendMarkdown(x) { this.value += x; } }; s.renderApiSpend(md); return md.value; };
const spend = (o = {}) => ({ ok: true, month: 12.5, today: 1.25, estimated: true, unpricedTokens: 0, resetsAt: RESETS, checkedAt: 0, ...o });

test('with a budget: meter, share and dollars of the month, what is left; the status bar shows the share', () => {
  const s = status({ budget: 100, spend: spend() });
  const md = tooltip(s);
  assert.match(md, /\| API credit \| This month \| Today \|/);
  assert.match(md, / 13% ≈\$12\.50 \/ \$100\.00<br>\$87\.50 left · resets /);
  assert.match(md, /≈\$1\.25/);
  assert.match(md, /\$\(check\) API\\_KEY/, 'the key in use, its name escaped for the table');
  const w = s.bindingWindow();
  assert.deepStrictEqual([w.id, w.utilization, w.text], ['API', 0.125, undefined]);
});

test('over budget: the share is capped at 100% and flagged; nothing is left', () => {
  const md = tooltip(status({ budget: 10, spend: spend({ month: 14, estimated: false }) }));
  assert.match(md, /\$\(error\) 100% \$14\.00 \/ \$10\.00<br>\$0\.00 left/);
});

test('without a budget: just the dollars, in the status bar too', () => {
  const s = status({ spend: spend({ estimated: false, today: 0 }) });
  const md = tooltip(s);
  assert.match(md, /\| \$12\.50<br>resets [^|]+\| \$0\.00<br>/);
  assert.doesNotMatch(md, /█/, 'no meter without a budget');
  assert.strictEqual(s.bindingWindow().text, 'API $12.50');
});

test('no Admin key: the row says how to add one; a broken key is named with its reason', () => {
  const s = status({ keys: [{ name: 'ANTHROPIC_API_KEY', active: true, ok: false, error: 'out of credit' }, { name: 'SPARE', ok: true }], spend: null });
  const md = tooltip(s);
  assert.match(md, /ANTHROPIC_ADMIN_KEY/);
  assert.match(md, /\| \$\(check\) API\\_KEY _\+1_<br>/, 'the key in use first, even when it is the broken one');
  assert.match(md, /\n\$\(check\) API\\_KEY \$\(error\) out of credit/);
  assert.deepStrictEqual([s.bindingWindow().text, s.bindingWindow().status], ['API $(error)', 'rejected']);
});

test('the spend check failed: its reason, never a stale amount', () => {
  const md = tooltip(status({ spend: { ok: false, error: 'Admin key invalid: invalid x-api-key', checkedAt: 0 } }));
  assert.match(md, /\$\(error\) Admin key invalid<br>/);
  assert.doesNotMatch(md, /\$\d/);
});
