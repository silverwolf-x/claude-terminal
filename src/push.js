// Phone / remote push: ntfy or a generic webhook (which also covers Bark, Telegram, Slack… bridges).
const l10n = require('./l10n');
const { request } = require('./core/http');

const PROVIDERS = ['ntfy', 'webhook'];

/**
 * @param {object} cfg push settings
 * @param {{title: string, message: string, kind: string, project: string, sessionId: string}} n
 * @returns {{url: string, init: RequestInit} | null}
 */
function buildPushRequest(cfg, n) {
  const json = (url, body) => ({
    url,
    init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
  });
  switch (cfg.provider) {
    case 'ntfy': {
      if (!cfg.ntfyTopic) return null;
      const server = (cfg.ntfyServer || 'https://ntfy.sh').replace(/\/+$/, '');
      const req = json(server, {
        topic: cfg.ntfyTopic,
        title: n.title,
        message: n.message || n.title,
        tags: [n.kind === 'attention' ? 'warning' : 'white_check_mark'],
        priority: n.kind === 'attention' ? 4 : 3,
      });
      if (cfg.ntfyToken) req.init.headers.Authorization = `Bearer ${cfg.ntfyToken}`;
      return req;
    }
    case 'webhook':
      if (!cfg.webhookUrl) return null;
      return json(cfg.webhookUrl, { ...n, source: 'claude-terminal', at: new Date().toISOString() });
    default:
      return null;
  }
}

/** What a push says. 'generic' leaks nothing about the code; 'project' adds the folder name; 'full' adds the summary/command. */
function shapeContent(mode, { kind, project, message }) {
  const attention = kind === 'attention';
  const base = attention ? l10n.t('Claude needs your input') : l10n.t('Claude finished');
  const withProject = !project ? base : attention ? l10n.t('Claude needs your input · {0}', project) : l10n.t('Claude finished · {0}', project);
  const generic = attention ? l10n.t('Waiting for you in VS Code') : l10n.t('Task complete');
  if (mode === 'full') return { title: withProject, message: message || base };
  if (mode === 'project') return { title: withProject, message: generic };
  return { title: base, message: generic };
}

async function sendPush(cfg, n, fetchImpl) {
  const req = buildPushRequest(cfg, n);
  if (!req) throw new Error(l10n.t('Push is not configured (check provider settings).'));
  const { status, body } = await request(req.url, req.init, { fetchImpl, timeoutMs: 10000 });
  if (status < 200 || status > 299) throw new Error(`HTTP ${status}: ${body.slice(0, 200)}`);
}

module.exports = { PROVIDERS, buildPushRequest, sendPush, shapeContent };
