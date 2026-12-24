// The mod for Claude Code (mod/) that passes on the plan limits of every answer, see mod/hooks/tap.js. Claude Code
// loads each folder in ~/.claude/skills that has a plugin manifest, so installing is copying and settings.json stays as it is.
const fs = require('fs');
const path = require('path');

/** The manifest last: without it Claude Code does not load the folder. */
const FILES = ['hooks/tap.js', 'hooks/hooks.json', '.claude-plugin/plugin.json'];
const target = (claudeDir) => path.join(claudeDir, 'skills', 'terminal-limits-tap');
const readingsDir = (claudeDir) => path.join(claudeDir, 'claude-terminal-state', 'limits');

/** @returns {'none' | 'current' | 'outdated'} */
function status(source, claudeDir) {
  const dir = target(claudeDir);
  if (!fs.existsSync(dir)) return 'none';
  const same = (f) => fs.existsSync(path.join(dir, f)) && fs.readFileSync(path.join(dir, f)).equals(fs.readFileSync(path.join(source, f)));
  return FILES.every(same) ? 'current' : 'outdated';
}

function install(source, claudeDir) {
  fs.mkdirSync(readingsDir(claudeDir), { recursive: true });
  for (const f of FILES) {
    const to = path.join(target(claudeDir), f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(source, f), to);
  }
}

/** The mod first: what it still writes afterwards would come back. */
function remove(claudeDir) {
  for (const dir of [target(claudeDir), readingsDir(claudeDir)]) fs.rmSync(dir, { recursive: true, force: true });
}

const RETRY_MS = 100;
const MAX_READS = 5;

/**
 * Tells of every reading the mod writes from now on.
 * @param {(reading: {org: string, limits: Record<string, string>}) => void} onReading
 * @param {(message: string) => void} warn
 * @returns {{dispose: () => void}}
 */
function watch(claudeDir, onReading, warn) {
  const dir = readingsDir(claudeDir);
  const waiting = new Map();
  const read = async (name, attempt) => {
    let reading;
    try {
      reading = JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf-8'));
    } catch (e) {
      if (attempt < MAX_READS) soon(name, attempt + 1); // half written
      else warn(`Live limits: ${name}: ${e.message}`);
      return;
    }
    onReading(reading);
  };
  const soon = (name, attempt = 1) => {
    if (waiting.has(name)) return;
    waiting.set(name, setTimeout(() => { waiting.delete(name); read(name, attempt); }, attempt > 1 ? RETRY_MS : 10));
  };
  const watcher = fs.watch(dir, { persistent: false }, (_, name) => { if (name?.endsWith('.json')) soon(name); });
  watcher.on('error', (e) => warn(`Live limits: ${e.message}`)); // the checks by request go on
  return { dispose() { watcher.close(); for (const t of waiting.values()) clearTimeout(t); } };
}

module.exports = { status, install, remove, watch };
