// Extracts every `l10n.t(...)` string under src/ into l10n/bundle.l10n.json, the English template
// translators copy to bundle.l10n.<locale>.json. Our own extractor rather than @vscode/l10n-dev:
// that one skips files that don't import vscode, and core/ never does.
//   node scripts/l10n-export.js          write l10n/bundle.l10n.json
//   node scripts/l10n-export.js --check  exit 1 if it is out of date
// Keys follow vscode.l10n: the message, or `message/comment` when a comment is given.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BUNDLE = path.join(ROOT, 'l10n', 'bundle.l10n.json');

/** Reads the JS string literal starting at s[i]. @returns {{value: string, end: number} | null} */
function readString(s, i) {
  const q = s[i];
  if (q !== "'" && q !== '"') return null;
  let out = '';
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (c === q) return { value: out, end: j + 1 };
    if (c === '\n') return null;
    if (c !== '\\') { out += c; continue; }
    const n = s[++j];
    if (n === 'u') { out += String.fromCharCode(parseInt(s.slice(j + 1, j + 5), 16)); j += 4; } else out += { n: '\n', t: '\t', r: '\r', 0: '\0' }[n] ?? n;
  }
  return null;
}

const skipWs = (s, i) => { while (/\s/.test(s[i])) i++; return i; };

/** The l10n.t() calls of one file. Throws on a call whose text is not a plain literal (it could not be translated). */
function extractSource(src, file = '') {
  const found = [];
  const re = /\bl10n\.t\(/g;
  for (let m; (m = re.exec(src));) {
    const line = src.slice(0, m.index).split('\n').length;
    const fail = (why) => { throw new Error(`${file}:${line}: l10n.t() ${why}`); };
    const i = skipWs(src, m.index + m[0].length);
    const lit = readString(src, i);
    if (lit) { found.push({ message: lit.value }); continue; }
    if (src[i] !== '{') fail('needs a string literal or {message, comment} as its first argument');
    const close = src.indexOf('}', i);
    const body = src.slice(i + 1, close);
    const field = (name) => {
      const at = new RegExp(`\\b${name}\\s*:\\s*`).exec(body);
      return at ? readString(body, at.index + at[0].length)?.value : undefined;
    };
    const message = field('message');
    if (message === undefined) fail('needs a literal `message`');
    found.push({ message, comment: field('comment') });
  }
  return found;
}

const keyOf = (e) => (e.comment ? `${e.message}/${e.comment}` : e.message);

/** @returns {Record<string, string | {message: string, comment: string[]}>} the bundle, in source order */
function extract(dir = path.join(ROOT, 'src')) {
  const files = [];
  const walk = (d) => {
    for (const n of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, n.name);
      if (n.isDirectory()) walk(p); else if (n.name.endsWith('.js') && n.name !== 'l10n.js') files.push(p);
    }
  };
  walk(dir);
  const bundle = {};
  for (const f of files) {
    for (const e of extractSource(fs.readFileSync(f, 'utf8'), path.relative(ROOT, f))) {
      bundle[keyOf(e)] = e.comment ? { message: e.message, comment: [e.comment] } : e.message;
    }
  }
  return bundle;
}

const serialize = (bundle) => JSON.stringify(bundle, null, '\t') + '\n';

if (require.main === module) {
  const text = serialize(extract());
  if (process.argv.includes('--check')) {
    const cur = fs.existsSync(BUNDLE) ? fs.readFileSync(BUNDLE, 'utf8').replace(/\r\n/g, '\n') : '';
    if (cur !== text) { console.error('l10n/bundle.l10n.json is out of date: run pnpm run l10n:export'); process.exit(1); }
  } else {
    fs.mkdirSync(path.dirname(BUNDLE), { recursive: true });
    fs.writeFileSync(BUNDLE, text);
    console.log(`${Object.keys(JSON.parse(text)).length} strings → ${path.relative(ROOT, BUNDLE)}`);
  }
}

module.exports = { extract, extractSource, keyOf, serialize, BUNDLE };
