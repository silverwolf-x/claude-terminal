/* global document */
// Drives a real VS Code (Extension Development Host with this extension) over CDP, runs one
// scenario, prints PASS/FAIL lines and takes screenshots. Windows only.
//
//   node .claude/skills/run-claude-terminal/driver.js <scenario> [shell profile] [extension path]
//
// scenario: run    - start Claude, close the window: VS Code must ask
//           exit   - start Claude, /exit, close the window: must not ask (window closes)
//           reload - start Claude, Reload Window: must not ask; same process revived
//           plain  - a plain VS Code terminal across a reload (control for VS Code's own behaviour)
//           open   - start Claude and leave the window open for manual poking (prints the CDP port)
// shell profile: PowerShell (default) | "Command Prompt" | "Git Bash"
// extension path: defaults to this repo (pass a worktree path to compare another version)
//
// Env: VSCODE_EXE (default: found from `code` on PATH), RUN_DIR (profiles + screenshots,
// default %TEMP%\claude-terminal-run), CDP_PORT (default 9400), WORKSPACE (folder to open,
// default this repo; Claude must already trust it or its trust prompt eats the keystrokes).
const { chromium } = require('playwright-core');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..', '..');
const [SCEN = 'run', PROFILE = 'PowerShell', EXT = REPO] = process.argv.slice(2);
const PORT = Number(process.env.CDP_PORT || 9400);
const FOLDER = process.env.WORKSPACE || REPO;
const RUN_DIR = process.env.RUN_DIR || path.join(os.tmpdir(), 'claude-terminal-run');
const tag = `${SCEN}-${PROFILE.replace(/\s/g, '')}-${path.basename(EXT)}`;
const ROOT = path.join(RUN_DIR, 'run-' + tag);
const SHOTS = path.join(RUN_DIR, 'shots');

function findCode() {
  if (process.env.VSCODE_EXE) return process.env.VSCODE_EXE;
  const bin = execFileSync('where', ['code.cmd'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim(); // ...\Microsoft VS Code\bin\code.cmd
  return path.join(path.dirname(path.dirname(bin)), 'Code.exe');
}
const CODE = findCode();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${tag}]`, ...a);
let browser, page, n = 0;

/** Stops every VS Code process of this run's profile (never your own VS Code). */
function killInstance() {
  const ps = `Get-CimInstance Win32_Process -Filter "Name='Code.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${ROOT.replace(/'/g, "''")}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction Ignore }`;
  try { execFileSync('powershell', ['-NoProfile', '-Command', ps]); } catch {}
}
/** The terminals' root processes and their children, from tree.ps1. */
function tree() {
  try { return execFileSync('powershell', ['-NoProfile', '-File', path.join(__dirname, 'tree.ps1'), ROOT], { encoding: 'utf8' }).trim(); } catch (e) { return 'tree failed: ' + e.message; }
}
async function connect() {
  for (let i = 0; i < 60 && !browser; i++) { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`); } catch { await sleep(1000); } }
  if (!browser) throw new Error(`no CDP on port ${PORT}`);
  for (let i = 0; i < 60; i++) { page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('workbench')); if (page) break; await sleep(1000); }
  await page.waitForSelector('.monaco-workbench', { timeout: 60000 });
  await sleep(4000);
}
async function reconnect() { try { await browser.close(); } catch {} browser = null; await sleep(3000); await connect(); }
const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${tag}-${String(++n).padStart(2, '0')}-${name}.png`) }).catch(() => {});
async function command(title) {
  await page.bringToFront();
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('F1');
    if (await page.waitForSelector('.quick-input-widget input', { timeout: 3000 }).then(() => true, () => false)) break;
    await page.mouse.click(1000, 400);
  }
  await page.keyboard.type(title, { delay: 10 });
  await sleep(800);
  await page.keyboard.press('Enter');
}
async function dialogText(ms) {
  try { const d = await page.waitForSelector('.monaco-dialog-box', { timeout: ms }); return (await d.innerText()).replace(/\s+/g, ' ').trim(); } catch { return null; }
}
const tabs = () => page.evaluate(() => [...document.querySelectorAll('.tabs-container .tab')].map((t) => t.getAttribute('aria-label')));
/** Types a line into the Claude terminal (refocused first: other views steal focus). */
async function typeLine(text) {
  await command('Claude Terminal: Open / Focus Claude');
  await sleep(1500);
  await page.keyboard.type(text, { delay: 30 });
  await sleep(300);
  await page.keyboard.press('Enter');
}
async function closeExpect(expectDialog, label) {
  await command('View: Close Window');
  const t = await dialogText(6000);
  if (t) await shot('dialog');
  log((!!t === expectDialog ? 'PASS ' : 'FAIL ') + label + ': ' + (t || 'no dialog'));
}

(async () => {
  killInstance();
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(ROOT, 'user', 'User'), { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'ext'), { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  // No terminal.integrated.confirmOnExit here: it must come from the extension's default.
  fs.writeFileSync(path.join(ROOT, 'user', 'User', 'settings.json'), JSON.stringify({
    'window.dialogStyle': 'custom', // dialogs in the DOM, not native: Playwright can see them
    'terminal.integrated.defaultProfile.windows': PROFILE,
    'security.workspace.trust.enabled': false,
    'workbench.startupEditor': 'none',
    'window.restoreWindows': 'none',
    'update.mode': 'none',
    'telemetry.telemetryLevel': 'off',
    'chat.disableAIFeatures': true, // otherwise Copilot Chat takes focus and swallows keystrokes
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
  }));
  spawn(CODE, [`--user-data-dir=${path.join(ROOT, 'user')}`, `--extensions-dir=${path.join(ROOT, 'ext')}`, `--extensionDevelopmentPath=${EXT}`,
    `--remote-debugging-port=${PORT}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', FOLDER], { detached: true, stdio: 'ignore' }).unref();
  await connect();
  log('VS Code up:', CODE);

  if (SCEN === 'plain') {
    await command('Terminal: Create New Terminal'); await sleep(6000);
    await page.keyboard.type('ping -n 40 127.0.0.1', { delay: 20 }); await page.keyboard.press('Enter'); await sleep(4000);
    log('running:', tree());
    await command('Developer: Reload Window'); await sleep(2000);
    await reconnect(); await sleep(45000);
    log('after ping ended:', tree());
    await closeExpect(true, 'plain terminal after reload (VS Code keeps it "busy")');
    return;
  }

  await command('Claude Terminal: Open / Focus Claude');
  await sleep(15000); // Claude's start-up
  log('running:', tree());
  await shot('running');

  if (SCEN === 'open') { log(`left open; CDP on port ${PORT}, profile in ${ROOT}`); return; }
  if (SCEN === 'run') await closeExpect(true, 'close while Claude runs');
  else if (SCEN === 'exit') {
    await typeLine('/exit');
    await sleep(12000); // the child-process check refreshes a few seconds after output stops
    log('after /exit:', tree());
    await shot('after-exit');
    await closeExpect(false, 'close after Claude exited');
  } else if (SCEN === 'reload') {
    await command('Developer: Reload Window');
    const t = await dialogText(4000);
    log((t ? 'FAIL ' : 'PASS ') + 'reload while Claude runs: ' + (t || 'no dialog'));
    await reconnect(); await sleep(12000);
    log('after reload tabs:', JSON.stringify(await tabs()));
    log('after reload:', tree());
    await shot('after-reload');
  } else throw new Error('unknown scenario ' + SCEN);
})().then(() => {
  if (SCEN !== 'open') setTimeout(() => { killInstance(); process.exit(0); }, 1000);
  else setTimeout(() => process.exit(0), 500);
}, (e) => { log('ERROR', e.message); shot('error').finally(() => { killInstance(); process.exit(1); }); });
