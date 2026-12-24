// The usage tooltip as one SVG picture. A hover only allows Markdown, whose tables cannot control column
// widths, spacing or a meter's length; an image can. Pure: takes plain data, knows nothing of vscode.
// An image cannot read the theme's colors, so each kind of theme has a palette here.

/**
 * @typedef {'ok'|'warning'|'error'} Level
 * @typedef {{label: string, used?: number, share?: string, level?: Level, money?: string, reset?: string, active?: boolean}} Meter
 *   One line, the same for a plan window and the API credit. used: share of the limit (absent: no meter), said as `share`;
 *   money: "≈$62 / $260"; reset: when it starts over
 * @typedef {{name?: string, active?: boolean, error?: string, meters?: Meter[], note?: string, compact?: boolean}} Item
 *   An account or key. error: why it does not work (instead of meters); compact: all its meters on one line
 * @typedef {{title: string, usedTitle?: string, resetTitle?: string, items: Item[]}} Section
 * @typedef {{headline: string, side: string, models: {name: string, amount: string, size: number}[],
 *   kinds: {label: string, value: string, sub?: string}[], sections: Section[]}} Card
 */

const PALETTES = {
  light: { ink: '#3b3b3b', muted: '#6b6b6b', line: '#dcdcdc', track: '#dedede', ok: '#257de0', warning: '#b87a00', error: '#d13438', ranks: ['#1b64be', '#519ced', '#9dc8f7', '#b5b5b5'] },
  dark: { ink: '#e4e4e4', muted: '#a0a0a0', line: '#3a3a3a', track: '#414141', ok: '#338ced', warning: '#e0a30b', error: '#f0605f', ranks: ['#6aabf1', '#338ced', '#1f69c4', '#7a7a7a'] },
  highContrastLight: { ink: '#000000', muted: '#292929', line: '#292929', track: '#c8c8c8', ok: '#0f4a96', warning: '#7a4a00', error: '#b5200d', ranks: ['#0e3d7e', '#2370cd', '#6aabf1', '#767676'] },
  highContrast: { ink: '#ffffff', muted: '#ffffff', line: '#6fc3df', track: '#5a5a5a', ok: '#6aabf1', warning: '#ffd34d', error: '#ff8a80', ranks: ['#9dc8f7', '#519ced', '#2370cd', '#a0a0a0'] },
};

const WIDTH = 460;
/** Columns shared by every meter: label, bar, then share, money and reset, each right-aligned at its x. */
const COL = { label: 15, bar: 106, barEnd: 200, share: 254, money: 374, reset: WIDTH };
const ROW = 20;
/** On a compact line the windows start here: bar, share and reset each. */
const COMPACT = [104, 213, 338];

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const percent = (u) => `${Math.min(100, Math.max(0, Math.round(u * 100)))}%`;

/**
 * @param {Card} card
 * @param {keyof typeof PALETTES} theme
 * @returns {{svg: string, width: number, height: number, text: string}} text: what the picture says, line by line, for screen readers
 */
function draw(card, theme) {
  const c = PALETTES[theme];
  const out = [];
  const lines = [];
  let y = 0;
  const text = (x, s, { fill = c.ink, size = 12, weight = 400, end = false } = {}) => {
    out.push(`<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}"${end ? ' text-anchor="end"' : ''}>${esc(s)}</text>`);
    lines.at(-1).push(s);
  };
  const muted = (x, s, end) => text(x, s, { fill: c.muted, size: 11, end });
  /** Move to the baseline of the next line of text. */
  const next = (height) => { y += height; lines.push([]); };
  const rect = (x, top, w, h, fill, r = h / 2) => out.push(`<rect x="${x}" y="${top}" width="${w}" height="${h}" rx="${r}" fill="${fill}"/>`);
  const check = () => out.push(`<path d="M1 ${y - 4.5}l3 3 5.5-6.5" fill="none" stroke="${c.ok}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`);
  /** Never by color alone: a triangle for a warning, a crossed circle for an error. */
  const icon = (x, level) => out.push(level === 'warning'
    ? `<path d="M${x + 5} ${y - 9}l5 9h-10zM${x + 5} ${y - 6}v3M${x + 5} ${y - 1.7}v.2" fill="none" stroke="${c.warning}" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/>`
    : `<path d="M${x + 3} ${y - 6.5}l4 4m0-4l-4 4M${x + 5} ${y - 9.5}a5 5 0 1 0 .01 0" fill="none" stroke="${c.error}" stroke-width="1.2" stroke-linecap="round"/>`);
  const bar = (x, w, { used, level = 'ok' }) => {
    rect(x, y - 7.5, w, 7, c.track);
    if (used > 0) rect(x, y - 7.5, Math.max(7, Math.min(1, used) * w).toFixed(1), 7, c[level]);
  };
  const share = (x, m) => {
    const said = m.share || percent(m.used);
    text(x, said, { end: true, weight: 600 });
    if (m.level === 'warning' || m.level === 'error') icon(x - (said.length > 4 ? 52 : said.length > 3 ? 48 : 42), m.level);
  };

  // Today: the total, how the models share it, and the four kinds of token.
  next(21);
  text(0, card.headline, { size: 20, weight: 600 });
  text(WIDTH, card.side, { fill: c.muted, end: true });
  const total = card.models.reduce((s, m) => s + m.size, 0);
  if (total > 0) {
    y += 12;
    let x = 0;
    const gaps = 2 * (card.models.length - 1);
    card.models.forEach((m, i) => {
      const w = Math.max(3, m.size / total * (WIDTH - gaps));
      rect(x.toFixed(1), y, Math.min(w, WIDTH - x).toFixed(1), 8, c.ranks[i], 2);
      x += w + 2;
    });
    y += 8;
    next(17);
    const legend = card.models.map((m, i) => `<tspan${i ? ' dx="14"' : ''} font-size="15" fill="${c.ranks[i]}">■</tspan><tspan dx="4">${esc(m.name)}</tspan><tspan dx="5" font-weight="600">${esc(m.amount)}</tspan>`);
    out.push(`<text x="0" y="${y}" font-size="11.5" fill="${c.ink}">${legend.join('')}</text>`);
    lines.at(-1).push(...card.models.map((m) => `${m.name} ${m.amount}`));
  }
  const at = (i) => i * WIDTH / card.kinds.length;
  next(26);
  card.kinds.forEach((k, i) => muted(at(i), k.label));
  next(16);
  card.kinds.forEach((k, i) => text(at(i), k.value, { size: 13, weight: 600 }));
  if (card.kinds.some((k) => k.sub)) { next(15); card.kinds.forEach((k, i) => muted(at(i), k.sub)); }

  for (const s of card.sections) {
    y += 14;
    rect(0, y, WIDTH, 1, c.line, 0);
    next(20);
    text(0, s.title, { size: 13, weight: 600 });
    if (s.usedTitle) muted(COL.money, s.usedTitle, true);
    if (s.resetTitle) muted(COL.reset, s.resetTitle, true);
    let compactHead = false;
    s.items.forEach((it, n) => {
      if (n && !it.compact && it.meters && it.name) y += 5; // room between accounts
      if (it.compact && it.meters) {
        if (!compactHead) { compactHead = true; next(ROW + 5); it.meters.forEach((m, i) => muted(COMPACT[i], m.label)); }
        next(ROW);
        text(COL.label, it.name, { size: 11 });
        it.meters.forEach((m, i) => {
          if (m.used === undefined) return;
          bar(COMPACT[i], 26, m);
          text(COMPACT[i] + 58, percent(m.used), { end: true, size: 11, weight: 600, fill: m.level === 'ok' ? c.ink : c[m.level] });
          if (m.reset) out.push(`<text x="${COMPACT[i] + 62}" y="${y}" font-size="9.5" fill="${c.muted}">${esc(m.reset)}</text>`);
        });
        return;
      }
      if (it.name) {
        next(ROW);
        if (it.active) check();
        text(COL.label, it.name, { weight: it.active ? 600 : 400 });
        if (it.error) { icon(COL.barEnd - 14, 'error'); text(COL.barEnd, it.error, { fill: c.muted }); }
      }
      for (const m of it.meters || []) {
        next(ROW);
        if (m.active) check();
        text(COL.label, m.label, { fill: it.name ? c.muted : c.ink });
        if (m.used !== undefined) { bar(COL.bar, COL.barEnd - COL.bar, m); share(COL.share, m); }
        if (m.money) text(COL.money, m.money, { end: true });
        if (m.reset) muted(COL.reset, m.reset, true);
      }
      if (it.note) { next(17); muted(COL.label, it.note); }
    });
  }
  const height = Math.ceil(y + 6);
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" font-family="system-ui,-apple-system,'Segoe UI','Microsoft YaHei UI','PingFang SC','Noto Sans CJK SC',sans-serif" style="font-variant-numeric:tabular-nums">${out.join('')}</svg>`,
    width: WIDTH, height, text: lines.map((l) => l.filter(Boolean).join('  ')).join('\n'),
  };
}

module.exports = { draw };
