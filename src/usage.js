// Today's token usage across Claude Code transcripts, with an (optional) API-price estimate.
const fs = require('fs');
const path = require('path');
const prices = require('./pricing');

/**
 * Built-in fallback: USD per million input / output tokens at public API list prices, and a cache read as a
 * share of the input price (0.1 unless given). The first match wins; a model newer than these gets its family's latest price.
 */
const BUILT_IN = [
  [/fable-5(-\d{8})?$/, 10, 50], [/fable-5-1/, 10, 50, 0.025], [/fable/, 8, 40, 0.025],
  [/opus-4-[5-9]|opus-5(-\d{8})?$/, 5, 25], [/opus-[5-9]/, 4, 20, 0.05], [/opus/, 15, 75],
  [/sonnet-5(-\d{8})?$/, 2, 10], [/sonnet-[5-9]/, 2, 10, 0.05], [/sonnet/, 3, 15],
  [/haiku-5/, 0.1, 0.5], [/haiku-4/, 1, 5], [/3-5-haiku|haiku-3-5/, 0.8, 4], [/haiku/, 0.25, 1.25],
];
const withCache = (input, output, read = 0.1) => ({ input, output, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2, cacheRead: input * read });

/** Built-in price of a model, or null when we don't know it. */
function pricing(model) {
  const hit = BUILT_IN.find(([re]) => re.test(String(model || '').toLowerCase()));
  return hit ? withCache(...hit.slice(1)) : null;
}

/**
 * Price for a model: customPricing (substring match) > live snapshot table > built-in table.
 * @param {Record<string, {input: number, output: number}>} [custom]
 * @param {Record<string, any> | null} [table] from pricing.tableFromSnapshot
 */
function resolvePrice(model, custom, table) {
  const m = String(model || '').toLowerCase();
  const own = Object.entries(custom || {}).find(([k, v]) => k && m.includes(k.toLowerCase()) && Number.isFinite(v?.input) && Number.isFinite(v?.output));
  return own ? withCache(own[1].input, own[1].output) : prices.lookup(table, model) || pricing(model);
}

/** Dollars by token kind, or null for a model without a price. A price is looked up once a model. */
function pricer(custom, table) {
  const found = new Map();
  return (model, long, [input, output, cacheRead, write5m, write1h]) => {
    if (!found.has(model)) found.set(model, resolvePrice(model, custom, table));
    const base = found.get(model);
    const p = (long && base?.long) || base;
    return p && {
      input: input * p.input / 1e6, output: output * p.output / 1e6, cacheRead: cacheRead * p.cacheRead / 1e6,
      cacheWrite: (write5m * p.cacheWrite5m + write1h * p.cacheWrite1h) / 1e6,
    };
  };
}

const modelKey = (model) => String(model || 'unknown').replace(/^(?:[a-z]{2,4}\.)?anthropic\./, '').replace(/-v\d+:\d+$/, '');
const dayStart = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** Counts are kept per 5 minutes: fine enough for local midnight in any time zone and for a limit window's start. */
const SLOT_MS = 5 * 60 * 1000;
/** The longest span asked about: a weekly limit window. */
const HISTORY_MS = 7 * 24 * 60 * 60 * 1000;

/** Token counts per time slot and model, each message counted once. Adding is O(1) a message. */
class Tally {
  constructor() {
    /** message id -> what it added: streamed duplicates, and copies in a resumed or forked transcript, replace it */
    this.seen = new Map();
    /** slot, model and price tier -> n: [input, output, cacheRead, 5m cache write, 1h cache write] */
    this.buckets = new Map();
  }

  /** Count the assistant records of JSONL bytes since a time. Returns how many usage lines were unreadable. */
  add(buf, since) {
    let bad = 0;
    // Only the lines that carry usage are decoded; the bulk of a transcript is tool output.
    for (let at = buf.indexOf('"usage"'), end; at >= 0; at = buf.indexOf('"usage"', end)) {
      end = buf.indexOf(0x0a, at);
      if (end < 0) end = buf.length;
      const line = buf.toString('utf-8', buf.lastIndexOf(0x0a, at) + 1, end);
      let e;
      try { e = JSON.parse(line); } catch { bad++; continue; }
      const { model, usage: u, id } = e.message || {};
      const time = Date.parse(e.timestamp);
      // "<synthetic>": Claude Code's own placeholders ("API Error: …"), nothing billed.
      if (e.type !== 'assistant' || !u || model === '<synthetic>' || !(time >= since)) continue;
      const write = u.cache_creation_input_tokens || 0;
      const write1h = Math.min(write, u.cache_creation?.ephemeral_1h_input_tokens || 0);
      const n = [u.input_tokens || 0, u.output_tokens || 0, u.cache_read_input_tokens || 0, write - write1h, write1h];
      const long = n[0] + n[2] + write > prices.longOver(model);
      const slot = Math.floor(time / SLOT_MS) * SLOT_MS;
      const key = `${slot}|${model}|${long}`;
      if (!this.buckets.has(key)) this.buckets.set(key, { slot, model, long, n: [0, 0, 0, 0, 0] });
      const bucket = this.buckets.get(key);
      const msg = id || e.uuid || line;
      const old = this.seen.get(msg);
      old?.n.forEach((x, i) => { old.bucket.n[i] -= x; });
      n.forEach((x, i) => { bucket.n[i] += x; });
      this.seen.set(msg, { bucket, n });
    }
    return bad;
  }

  /** Forget everything before a time (bounded memory in long-running windows). */
  prune(since) {
    for (const [k, b] of this.buckets) if (b.slot < since) this.buckets.delete(k);
    for (const [k, m] of this.seen) if (m.bucket.slot < since) this.seen.delete(k);
  }

  /** Tokens and dollars since a time. costBy: the cost split by token kind (priced tokens only). */
  totals(since, custom, table) {
    const t = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unpricedTokens: 0, byModel: {},
      costBy: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const costOf = pricer(custom, table);
    for (const { slot, model, long, n } of this.buckets.values()) {
      if (slot < since) continue;
      const cost = costOf(model, long, n);
      const m = (t.byModel[modelKey(model)] ??= { tokens: 0, cost: 0, priced: !!cost });
      const count = { input: n[0], output: n[1], cacheRead: n[2], cacheWrite: n[3] + n[4] };
      for (const k of Object.keys(count)) {
        t[k] += count[k]; m.tokens += count[k];
        if (cost) { t.costBy[k] += cost[k]; t.cost += cost[k]; m.cost += cost[k]; } else t.unpricedTokens += count[k];
      }
    }
    return t;
  }

  /**
   * Dollars spent on the models that match since a time. The running sums are built once for each
   * pattern; after that every question is a binary search, O(log slots).
   * @returns {(since: number, models: RegExp) => number}
   */
  spending(custom, table) {
    const costOf = pricer(custom, table);
    const built = new Map();
    const build = (models) => {
      const slots = [];
      const sums = [0];
      const mine = [...this.buckets.values()].filter((b) => models.test(b.model)).sort((a, b) => a.slot - b.slot);
      for (const { slot, model, long, n } of mine) {
        slots.push(slot);
        sums.push(sums.at(-1) + Object.values(costOf(model, long, n) || {}).reduce((s, x) => s + x, 0));
      }
      return { slots, sums };
    };
    return (since, models) => {
      if (!built.has(models)) built.set(models, build(models));
      const { slots, sums } = built.get(models);
      let low = 0;
      for (let high = slots.length; low < high;) {
        const mid = (low + high) >> 1;
        if (slots[mid] < since) low = mid + 1; else high = mid;
      }
      return sums.at(-1) - sums[low];
    };
  }
}

function usageFromText(text, since, custom, table) {
  const tally = new Tally();
  tally.add(Buffer.from(text), since);
  return tally.totals(since, custom, table);
}

const MAX_READ_PER_PASS = 32 * 1024 * 1024;

/** With `watch`, a missed change is found by a full walk at the latest after this. */
const WALK_MS = 15 * 60 * 1000;

/** A pass reads only what was appended since the last one. It looks at every transcript, or with `watch` only at the changed ones. */
class UsageTracker {
  /** @param {(message: string) => void} [warn] told once a day about each transcript that could not be counted */
  constructor(projectsDir, warn = () => {}) {
    this.projectsDir = projectsDir;
    /** Files written to since the last pass (null: not watched). */
    this.changed = null;
    this.walkedAt = 0;
    this.walkedSince = Infinity;
    this.watcher = null;
    this.warn = warn;
    this.day = 0;
    this.offsets = new Map();
    this.tally = new Tally();
    this.warned = new Set();
    this.pass = Promise.resolve();
  }

  /** From now on look only at files that change. Linux has no recursive watch of its own, so it keeps walking. */
  watch(onChange) {
    if (process.platform !== 'win32' && process.platform !== 'darwin') return;
    try {
      this.watcher = fs.watch(this.projectsDir, { recursive: true, persistent: false }, (_, name) => {
        if (!name) this.walkedAt = 0; // too many changes at once to name them
        else if (!name.endsWith('.jsonl')) return;
        else this.changed?.add(path.join(this.projectsDir, name));
        onChange();
      });
      this.watcher.on('error', (e) => { this.changed = null; this._failed(this.projectsDir, e); });
      this.changed = new Set();
    } catch (e) { this._failed(this.projectsDir, e); }
  }

  dispose() {
    this.watcher?.close();
  }

  _failed(file, e) {
    const message = `${file}: ${e.message}`;
    if (e.code === 'ENOENT' || this.warned.has(message)) return; // deleted meanwhile, or no projects yet
    this.warned.add(message);
    this.warn(message);
  }

  /** A transcript's size, when it was written to since a time. */
  async _sizeOf(file, since) {
    try {
      const st = await fs.promises.stat(file);
      return st.mtimeMs < since ? [] : [{ file, size: st.size }];
    } catch (err) { this._failed(file, err); return []; }
  }

  /**
   * Transcripts written to since a time: sessions (`<project>/<session>.jsonl`) and, below them, their subagents
   * and teammates (`<project>/<session>/subagents/**`), which bill on their own and are not in the session's file.
   * @returns {Promise<{file: string, size: number}[]>}
   */
  async _walk(dir, since) {
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      return (await Promise.all(entries.map((e) => {
        const file = path.join(dir, e.name);
        if (e.isDirectory()) return e.name === 'tool-results' ? [] : this._walk(file, since);
        return e.name.endsWith('.jsonl') ? this._sizeOf(file, since) : [];
      }))).flat();
    } catch (err) { this._failed(dir, err); return []; }
  }

  async _modified(since, now) {
    const { changed } = this;
    this.changed &&= new Set();
    if (changed && since >= this.walkedSince && now - this.walkedAt < WALK_MS) {
      const files = [...changed].filter((f) => !f.split(path.sep).includes('tool-results'));
      return (await Promise.all(files.map((f) => this._sizeOf(f, since)))).flat();
    }
    Object.assign(this, { walkedAt: now, walkedSince: since });
    return this._walk(this.projectsDir, since);
  }

  /** Reads only the whole lines appended since the previous pass. */
  async _ingest(file, size, since) {
    let offset = this.offsets.get(file) || 0;
    if (size === offset) return;
    if (size < offset) offset = 0; // rewritten: messages already counted are not counted again
    const fh = await fs.promises.open(file, 'r');
    try {
      while (offset < size) {
        const buf = Buffer.allocUnsafe(Math.min(size - offset, MAX_READ_PER_PASS));
        const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
        const end = buf.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
        if (!end && buf.length < MAX_READ_PER_PASS) break; // incomplete trailing line; wait for the rest
        // No line end in a full window: skip it rather than loop forever
        const bad = end ? this.tally.add(buf.subarray(0, end), since) : 1;
        if (bad) this._failed(file, new Error(`${bad} usage line(s) unreadable or too long before byte ${offset + bytesRead}`));
        offset += end || bytesRead;
        this.offsets.set(file, offset);
      }
    } finally {
      await fh.close();
    }
  }

  /** Count what was written to the transcripts touched since a time (at most HISTORY_MS ago). One pass at a time. */
  refresh(since, now = Date.now()) {
    const run = async () => {
      const oldest = now - HISTORY_MS;
      const day = dayStart(new Date(now));
      if (day !== this.day) { this.day = day; this.warned.clear(); this.tally.prune(oldest); }
      for (const { file, size } of await this._modified(since, now)) {
        try { await this._ingest(file, size, oldest); } catch (e) { this._failed(file, e); this.walkedAt = 0; }
      }
    };
    return (this.pass = this.pass.then(run, run));
  }

  /** Today's totals. */
  async compute(now = new Date(), custom, table) {
    await this.refresh(dayStart(now), now.getTime());
    return this.tally.totals(dayStart(now), custom, table);
  }
}

module.exports = { HISTORY_MS, UsageTracker, usageFromText, pricing, resolvePrice, dayStart };
