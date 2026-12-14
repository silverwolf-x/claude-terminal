// Localization stays complete and consistent: every manifest string goes through package.nls.json,
// the runtime bundle matches the code, and each translation keeps the placeholders, icons, code
// spans and command links of its English source.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const l10n = require('../src/l10n');
const { extract, extractSource, serialize, BUNDLE } = require('../scripts/l10n-export');

const ROOT = path.resolve(__dirname, '..');
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const pkg = readJson('package.json');
const nls = readJson('package.nls.json');
const locales = (dir, re) => fs.readdirSync(path.join(ROOT, dir)).map((n) => re.exec(n)?.[1]).filter(Boolean);
const MANIFEST_LOCALES = locales('.', /^package\.nls\.([\w-]+)\.json$/);
const BUNDLE_LOCALES = locales('l10n', /^bundle\.l10n\.([\w-]+)\.json$/);

/** Manifest fields VS Code shows to users, with where they sit. */
function displayStrings() {
  const out = [['description', pkg.description]];
  const c = pkg.contributes;
  for (const v of Object.values(c.views)) for (const x of v) out.push([`view ${x.id}`, x.name]);
  for (const w of c.viewsWelcome) out.push([`welcome ${w.view}`, w.contents]);
  for (const x of c.commands) out.push([x.command, x.title]);
  for (const sec of c.configuration) {
    out.push([`section ${sec.title}`, sec.title]);
    for (const [k, p] of Object.entries(sec.properties)) {
      for (const f of ['description', 'markdownDescription']) if (p[f]) out.push([`${k}.${f}`, p[f]]);
      for (const d of p.enumDescriptions || []) out.push([`${k}.enumDescriptions`, d]);
    }
  }
  return out;
}

/** What a translation must carry over unchanged. */
function tokens(s) {
  const all = (re) => (String(s).match(re) || []).sort();
  return {
    placeholders: all(/\{[^}\s]+\}/g),
    icons: all(/\$\([\w~-]+\)/g),
    code: all(/`[^`]+`/g),
    links: all(/\]\([^)]*\)/g),
    settings: all(/#[\w.]+#/g),
    lines: String(s).split('\n').length,
  };
}
const message = (v) => (typeof v === 'string' ? v : v.message);

test('every displayed manifest string is a %key% defined in package.nls.json', () => {
  const used = new Set();
  for (const [where, v] of displayStrings()) {
    const m = /^%([\w.-]+)%$/.exec(v);
    assert.ok(m, `${where} is not localized: ${JSON.stringify(v)}`);
    assert.ok(m[1] in nls, `${where}: ${m[1]} missing from package.nls.json`);
    used.add(m[1]);
  }
  assert.deepStrictEqual(Object.keys(nls).filter((k) => !used.has(k)), [], 'unused keys in package.nls.json');
  assert.strictEqual(pkg.l10n, './l10n');
});

test('l10n/bundle.l10n.json matches the l10n.t() calls in src (pnpm run l10n:export)', () => {
  assert.strictEqual(fs.readFileSync(BUNDLE, 'utf8').replace(/\r\n/g, '\n'), serialize(extract()));
});

for (const loc of MANIFEST_LOCALES) {
  test(`package.nls.${loc}.json translates every manifest string and keeps its markup`, () => {
    const tr = readJson(`package.nls.${loc}.json`);
    assert.deepStrictEqual(Object.keys(tr).sort(), Object.keys(nls).sort());
    for (const [k, v] of Object.entries(tr)) assert.deepStrictEqual(tokens(v), tokens(nls[k]), `${loc} ${k}`);
  });
}

for (const loc of BUNDLE_LOCALES) {
  test(`bundle.l10n.${loc}.json translates every runtime string and keeps its markup`, () => {
    const base = extract();
    const tr = readJson(`l10n/bundle.l10n.${loc}.json`);
    assert.deepStrictEqual(Object.keys(tr).sort(), Object.keys(base).sort());
    for (const [k, v] of Object.entries(tr)) {
      assert.strictEqual(typeof v, 'string', `${loc} ${k}`);
      assert.deepStrictEqual(tokens(v), tokens(message(base[k])), `${loc} ${k}`);
    }
  });
}

test('at least one translation ships', () => {
  assert.ok(MANIFEST_LOCALES.includes('zh-cn') && BUNDLE_LOCALES.includes('zh-cn'));
});

test('without vscode.l10n, text stays English with its placeholders filled', () => {
  l10n.use(null);
  assert.strictEqual(l10n.t('Claude finished · {0} ({1})', 'proj', '5s'), 'Claude finished · proj (5s)');
  assert.strictEqual(l10n.t('Hi {name}', { name: 'x' }), 'Hi x');
  assert.strictEqual(l10n.t({ message: 'Idle', comment: 'Session status' }), 'Idle');
  assert.strictEqual(l10n.t('Webhook URL (receives POST JSON {0})', '{title, message, kind}'), 'Webhook URL (receives POST JSON {title, message, kind})');
  assert.strictEqual(l10n.locale(), 'en');
});

test('with vscode.l10n plugged in, text and locale come from it', () => {
  l10n.use({ t: (m, ...a) => `«${typeof m === 'string' ? m : m.message}»${a.length ? a.join(',') : ''}` }, 'zh-cn');
  try {
    assert.strictEqual(l10n.t('Enable'), '«Enable»');
    assert.strictEqual(l10n.locale(), 'zh-cn');
  } finally {
    l10n.use(null);
  }
});

test('the extractor only accepts literal text, which is all a bundle can translate', () => {
  assert.deepStrictEqual(extractSource(`l10n.t('A {0}', x); l10n.t("B \\"q\\""); l10n.t({ message: 'C', comment: 'D' })`),
    [{ message: 'A {0}' }, { message: 'B "q"' }, { message: 'C', comment: 'D' }]);
  assert.throws(() => extractSource('l10n.t(text)', 'f.js'), /f\.js:1/);
  assert.throws(() => extractSource('l10n.t(`Hi ${x}`)', 'f.js'), /string literal/);
});
