// Live model prices. Claude: Anthropic's own pricing page, checked every CLAUDE_MS, so a new model has its
// price as soon as it is published. Other vendors: a public pricing snapshot (LiteLLM's model_prices_and_context_window.json,
// the same source ccusage uses), a community-maintained file that links entries back to the vendors' pricing pages.
// Only each vendor's own (official) price list is used: resellers, gateways and cloud re-listings
// (Bedrock, Azure, OpenRouter, …) are ignored, so a model always gets its maker's list price.
// The snapshot is large (6 MB) and is downloaded at most once per REFRESH_MS. Both are cached on disk; when the network
// is unavailable the cached copy (or, before the first download, the built-in table) is used.
const fs = require('fs');
const path = require('path');
const https = require('https');

const DEFAULT_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
/** The Markdown form of the page people read: 41 KB. */
const CLAUDE_URL = 'https://platform.claude.com/docs/en/about-claude/pricing.md';
const CLAUDE_MS = 15 * 60 * 1000;
const REFRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;
const MAX_BYTES = 32 * 1024 * 1024;
/** Long-context rates (`long`) apply when a request's prompt, cache included, exceeds this. */
const longOver = (model) => (/haiku-5/.test(model) ? 100000 : 200000);

/**
 * Canonical form of a model id: lowercase, no cloud prefix (`us.anthropic.`, `anthropic/`, `vertex_ai/`),
 * no Bedrock/Vertex version suffix (`-v1:0`, `@20250514`), no Claude Code context tag (`[1m]`).
 */
function normalizeModel(model) {
  return String(model || '').toLowerCase().trim()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^.*\//, '')
    .replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '')
    .replace(/-v\d+:\d+$/, '') // Bedrock only; `deepseek-v3` keeps its version
    .replace(/@(\d{8})$/, '-$1');
}

const perM = (v) => (Number.isFinite(v) && v >= 0 ? v * 1e6 : undefined);

/**
 * Official price sources: the LiteLLM provider that is the vendor's own API, and the model families
 * that vendor makes. Vendors also resell other makers' models (DashScope lists DeepSeek, Mistral
 * lists GLM, Perplexity lists GPT…) — those listings are not official prices and are skipped.
 */
const OFFICIAL = {
  anthropic: /^claude-/,
  openai: /^(gpt-|chatgpt-|o\d|codex-|computer-use-)/,
  gemini: /^(gemini-|gemma-)/,
  deepseek: /^deepseek-/,
  mistral: /^(mistral-|codestral-|devstral-|ministral-|magistral-|pixtral-|voxtral-|mixtral-|open-mistral|open-mixtral)/,
  xai: /^grok-/,
  moonshot: /^(kimi-|moonshot-)/,
  zai: /^glm-/,
  minimax: /^minimax-/,
  dashscope: /^(qwen|qwq|qvq)/,
  cohere_chat: /^(command-|c4ai-aya|aya-)/,
  ai21: /^jamba-/,
  meta: /^muse-/,
  perplexity: /^sonar/,
  volcengine: /^doubao-/,
};
const TEXT_MODES = new Set(['chat', 'responses', 'completion']);

/** Is this snapshot entry the vendor's own price for one of its own text models? */
function isOfficial(key, v) {
  const family = OFFICIAL[v.litellm_provider];
  return !!family && (!v.mode || TEXT_MODES.has(v.mode)) && family.test(normalizeModel(key));
}

/**
 * Reduce a LiteLLM snapshot to official vendor prices, USD per million tokens.
 * Missing cache prices follow the vendor's own rules: Anthropic's documented multipliers
 * (write 1.25× / 1h 2×, read 0.1×) for Claude; plain input price for others (no unpublished discount).
 * @returns {Record<string, {input:number, output:number, cacheWrite5m:number, cacheWrite1h:number, cacheRead:number, long?: object}>}
 */
function tableFromSnapshot(json) {
  const table = {};
  const canonical = new Set(); // ids taken from an unprefixed key, which win over `provider/model` duplicates
  for (const [key, v] of Object.entries(json || {})) {
    if (!v || typeof v !== 'object' || !isOfficial(key, v)) continue;
    const input = perM(v.input_cost_per_token);
    const output = perM(v.output_cost_per_token);
    if (input === undefined || output === undefined) continue;
    const id = normalizeModel(key);
    const plain = !key.includes('/');
    if (table[id] && (canonical.has(id) || !plain)) continue;
    if (plain) canonical.add(id);
    const claude = v.litellm_provider === 'anthropic';
    const rates = (inp, out, sfx) => {
      const write5m = perM(v[`cache_creation_input_token_cost${sfx}`]) ?? (claude ? inp * 1.25 : inp);
      return {
        input: inp, output: out,
        cacheWrite5m: write5m,
        cacheWrite1h: perM(v[`cache_creation_input_token_cost_above_1hr${sfx}`]) ?? (claude ? inp * 2 : write5m),
        cacheRead: perM(v[`cache_read_input_token_cost${sfx}`]) ?? (claude ? inp * 0.1 : inp),
      };
    };
    const p = rates(input, output, '');
    const li = perM(v.input_cost_per_token_above_200k_tokens);
    if (li !== undefined) p.long = rates(li, perM(v.output_cost_per_token_above_200k_tokens) ?? output, '_above_200k_tokens');
    table[id] = p;
  }
  return table;
}

/**
 * Claude prices from Anthropic's pricing page: the rows of its "Model pricing" table,
 * `| Claude Opus 5.6 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok | $20 / MTok |`
 * (input, 5m cache write, 1h cache write, cache read, output). A second row of a model (Haiku 5.5) is its price for long prompts.
 */
function tableFromPage(markdown) {
  const table = {};
  for (const [, name, version, cells] of markdown.matchAll(/^\| Claude ([A-Z][a-z]+) (\d+(?:\.\d+)?)\b[^|]*\|(.*)\|\s*$/gm)) {
    const usd = cells.split('|').map((c) => Number(/^\s*\$([\d.]+) \/ MTok/.exec(c)?.[1]));
    const id = `claude-${name.toLowerCase()}-${version.replace('.', '-')}`;
    if (usd.length !== 5 || !usd.every(Number.isFinite) ) continue;
    const [input, cacheWrite5m, cacheWrite1h, cacheRead, output] = usd;
    const rates = { input, output, cacheWrite5m, cacheWrite1h, cacheRead };
    if (table[id]) table[id].long = rates; else table[id] = rates;
  }
  return table;
}

/**
 * The id itself, else the longest table id that a date suffix follows (so a new
 * `claude-opus-5-5-20270101` snapshot finds `claude-opus-5-5`, but `claude-opus-5-5` never falls
 * back to `claude-opus-5`). One key lookup per `-` in the id, whatever the size of the table.
 */
function lookup(table, model) {
  const m = normalizeModel(model);
  for (let i = m.length; table && i > 0; i = m.lastIndexOf('-', i - 1)) {
    const hit = (i === m.length || /^-\d{8}/.test(m.slice(i))) && table[m.slice(0, i)];
    if (hit) return hit;
  }
  return null;
}

function download(url, timeoutMs = 30000, hops = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'claude-terminal-vscode', Accept: 'application/json' }, timeout: timeoutMs }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (hops <= 0) { reject(new Error('too many redirects')); return; }
        resolve(download(new URL(res.headers.location, url).toString(), timeoutMs, hops - 1));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      let n = 0;
      res.on('data', (c) => {
        n += c.length;
        if (n > MAX_BYTES) { req.destroy(new Error('pricing snapshot too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

class PriceBook {
  /**
   * @param {string} cacheFile where the reduced table is kept between sessions
   * @param {{download?: (url: string) => Promise<string>, now?: () => number}} [deps] for tests
   */
  constructor(cacheFile, deps = {}) {
    this.cacheFile = cacheFile;
    this.download = deps.download || download;
    this.now = deps.now || Date.now;
    /** @type {Record<string, any> | null} */
    this.table = null;
    /** The part of the table that Anthropic's page gave, which wins over the snapshot. */
    this.claude = {};
    this.claudeAt = 0;
    this.claudeAttempt = 0;
    this.fetchedAt = 0;
    this.source = '';
    this.lastError = '';
    this.lastAttempt = 0;
    this.inflight = null;
    this._loadCache();
  }

  _loadCache() {
    try {
      const c = JSON.parse(fs.readFileSync(this.cacheFile, 'utf-8'));
      if (c && c.table && Object.keys(c.table).length) {
        this.table = c.table;
        this.claude = c.claude || {};
        this.claudeAt = Number(c.claudeAt) || 0;
        this.fetchedAt = Number(c.fetchedAt) || 0;
        this.source = String(c.source || '');
      }
    } catch {}
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const tmp = `${this.cacheFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ fetchedAt: this.fetchedAt, source: this.source, claudeAt: this.claudeAt, claude: this.claude, table: this.table }));
      fs.renameSync(tmp, this.cacheFile);
    } catch (e) { this.lastError = `prices not cached: ${e.message}`; }
  }

  _merge(table) {
    this.table = { ...table };
    for (const [id, p] of Object.entries(this.claude)) this.table[id] = { ...table?.[id], ...p };
  }

  /** Claude's prices from Anthropic's page, at most every CLAUDE_MS. Resolves whether a price changed; throws when the page cannot be read. */
  async refreshClaude() {
    const now = this.now();
    if (now - this.claudeAttempt < CLAUDE_MS) return false;
    this.claudeAttempt = now;
    const claude = tableFromPage(await this.download(CLAUDE_URL));
    if (!Object.keys(claude).length) throw new Error('no prices found on the page');
    const changed = JSON.stringify(claude) !== JSON.stringify(this.claude);
    this.claude = claude;
    this.claudeAt = now;
    this._merge(this.table);
    this._save();
    return changed;
  }

  /** Refresh the snapshot when it is missing, older than REFRESH_MS or from a different URL. Never throws. */
  async refresh(url) {
    if (!url) return false;
    const now = this.now();
    const stale = !this.fetchedAt || this.source !== url || now - this.fetchedAt > REFRESH_MS;
    if (!stale || now - this.lastAttempt < RETRY_MS) return false;
    if (this.inflight) return this.inflight;
    this.lastAttempt = now;
    this.inflight = (async () => {
      try {
        const table = tableFromSnapshot(JSON.parse(await this.download(url)));
        if (!Object.keys(table).length) throw new Error('no official model prices in snapshot');
        this._merge(table);
        this.fetchedAt = this.now();
        this.source = url;
        this.lastError = '';
        this._save();
        return true;
      } catch (e) {
        this.lastError = e.message || String(e);
        return false;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}

module.exports = { DEFAULT_URL, CLAUDE_URL, REFRESH_MS, longOver, normalizeModel, tableFromSnapshot, tableFromPage, lookup, PriceBook };
