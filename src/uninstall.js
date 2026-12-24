// Runs via the `vscode:uninstall` hook (plain Node, no vscode API) when the extension is
// fully uninstalled: removes our Claude Code hooks, the mod for live plan limits and leftover event/claim files.
const fs = require('fs');
const path = require('path');
const os = require('os');
const hooks = require('./hooks');
const jsonFile = require('./jsonFile');
const limitsTap = require('./limitsTap');

function cleanup(home = os.homedir()) {
  const claudeDir = path.join(home, '.claude');
  const settings = path.join(claudeDir, 'settings.json');
  try {
    const cur = jsonFile.readJson(settings);
    if (hooks.hooksStatus(cur, process.platform) !== 'none') {
      jsonFile.updateJsonFileAtomic(settings, (d) => hooks.removeHooks(d));
    }
  } catch { /* missing or unparseable settings: leave untouched */ }
  const attempt = (remove) => { try { remove(); } catch (e) { console.error(`Claude Terminal uninstall: ${e.message}`); } };
  attempt(() => limitsTap.remove(claudeDir));
  for (const dir of [hooks.HOOK_MARKER, 'claude-terminal-state']) attempt(() => fs.rmSync(path.join(claudeDir, dir), { recursive: true, force: true }));
  // The settings.json backups taken each time we edited it (jsonFile.updateJsonFileAtomic): only ours.
  try {
    for (const n of fs.readdirSync(claudeDir)) {
      if (n.startsWith('settings.json.claude-terminal-') && n.endsWith('.bak')) fs.rmSync(path.join(claudeDir, n), { force: true });
    }
  } catch {}
}

if (require.main === module) cleanup();

module.exports = { cleanup };
