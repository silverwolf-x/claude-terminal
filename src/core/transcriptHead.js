// Reads only the *start* of a Claude Code transcript (~/.claude/projects/<dir>/<session>.jsonl):
// enough for the session list (cwd, branch, title) and to tell `claude -p` / SDK runs apart.
// Alerts never come from transcripts — they come from hooks (see hookEvents.js).
const fs = require('fs');
const { summarize } = require('../util');
const { isAutoPromptText } = require('./hookEvents');

const HEAD_BYTES = 64 * 1024;

function parseLines(text, dropLast) {
  const lines = text.split('\n');
  if (dropLast) lines.pop(); // possibly cut in the middle
  const out = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* partial or foreign line */ }
  }
  return out;
}

async function readHead(file, bytes = HEAD_BYTES) {
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const { size } = await fh.stat();
    const n = Math.min(size, bytes);
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return parseLines(buf.subarray(0, bytesRead).toString('utf-8'), bytesRead < size);
  } catch {
    return [];
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Same, synchronously — only for rare, latency-sensitive checks on small reads. */
function readHeadSync(file, bytes = 16 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const n = Math.min(size, bytes);
    const buf = Buffer.alloc(n);
    const read = fs.readSync(fd, buf, 0, n, 0);
    return parseLines(buf.subarray(0, read).toString('utf-8'), read < size);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function textOf(e) {
  const c = e?.message?.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join(' ') : '';
}

/** A prompt typed by the human: not a tool result, meta content, local command or task notification. */
function isHumanPrompt(e) {
  if (!e || e.type !== 'user' || !e.message || e.isMeta || e.isSidechain) return false;
  const c = e.message.content;
  if (Array.isArray(c) && c.some((b) => b?.type === 'tool_result')) return false;
  if (e.origin?.kind && e.origin.kind !== 'human') return false;
  const t = textOf(e).trim();
  return !!t && !t.startsWith('<local-command') && !t.startsWith('[Request interrupted') && !isAutoPromptText(t);
}

function promptTitle(e) {
  let t = textOf(e);
  const cmd = /<command-name>([^<]+)<\/command-name>/.exec(t);
  if (cmd) {
    const args = /<command-args>([^<]*)<\/command-args>/.exec(t);
    t = `${cmd[1]} ${args ? args[1] : ''}`;
  }
  return summarize(t, 70);
}

/**
 * @returns {{sessionId: string|null, cwd: string|null, branch: string|null, title: string, entrypoint: string|null, nonInteractive: boolean}}
 */
function describe(entries) {
  const r = { sessionId: null, cwd: null, branch: null, title: '', entrypoint: null, nonInteractive: false };
  let summary = '';
  let prompt = null;
  for (const e of entries) {
    if (!r.sessionId && e.sessionId) r.sessionId = e.sessionId;
    if (!r.cwd && e.cwd) r.cwd = e.cwd;
    if (!r.branch && e.gitBranch) r.branch = e.gitBranch;
    if (!r.entrypoint && e.entrypoint) r.entrypoint = e.entrypoint;
    if (!summary && e.type === 'summary' && e.summary) summary = e.summary;
    if (!prompt && isHumanPrompt(e)) prompt = e;
  }
  r.title = summary ? summarize(summary, 70) : prompt ? promptTitle(prompt) : '';
  r.nonInteractive = /^sdk/i.test(r.entrypoint || '');
  return r;
}

module.exports = { HEAD_BYTES, readHead, readHeadSync, describe, isHumanPrompt, parseLines };
