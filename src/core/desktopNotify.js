// Desktop notifications (pure: builds commands and URIs, no vscode, no I/O).
//
// Modelled on Pi Desktop: the notification carries the app's own identity (on Windows, VS Code's
// AppUserModelID, so it shows as "Visual Studio Code" with its icon instead of "Windows PowerShell"),
// one notification per session replaces the previous one, and a click brings back the exact window
// that owns the session and activates it there:
//   click → vscode://<extension>/open?session=<id>&windowId=<n>
//         → VS Code routes the URI to window n and force-focuses it (URLHandlerRouter)
//         → our URI handler shows that session's terminal.
const { psEncoded, psQuote, shQuote } = require('../sound');

const GROUP = 'claude-terminal';
/** Windows PowerShell's AUMID: always registered, used when VS Code's own is unknown. */
const POWERSHELL_AUMID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

/** The VS Code window number of this extension host, from its log path (…/window3/exthost/…). */
function windowIdFromLogPath(p) {
  const m = /[\\/]window(\d+)[\\/]/.exec(String(p || ''));
  return m ? m[1] : undefined;
}

/**
 * @param {{scheme: string, extensionId: string, sessionId?: string, windowId?: string}} o
 * @returns {string} opened when the notification is clicked
 */
function openUri({ scheme, extensionId, sessionId, windowId }) {
  const q = new URLSearchParams();
  if (sessionId) q.set('session', sessionId);
  if (windowId) q.set('windowId', windowId); // VS Code routes to (and focuses) that window
  const qs = q.toString();
  return `${scheme}://${extensionId}/open${qs ? `?${qs}` : ''}`;
}

/** `/open?session=…` → the session id, or '' (just bring the window forward). */
function parseOpenUri(uri) {
  if (!uri || uri.path !== '/open') return null;
  return new URLSearchParams(uri.query || '').get('session') || '';
}

/** Windows toast tag (one notification per session): at most 64 safe characters. */
const toastTag = (t) => String(t || 'alert').replace(/[^\w.-]/g, '').slice(0, 64) || 'alert';

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * @param {{title: string, body: string, launchUri?: string, silent?: boolean}} o
 *   silent: the extension plays its own sound, so the toast must not add Windows' default one
 */
function toastXml({ title, body, launchUri, silent }) {
  const launch = launchUri ? ` activationType="protocol" launch="${xmlEsc(launchUri)}"` : '';
  return `<toast${launch}><visual><binding template="ToastGeneric">`
    + `<text>${xmlEsc(title)}</text><text>${xmlEsc(body)}</text><text placement="attribution">Claude Terminal</text>`
    + `</binding></visual>${silent ? '<audio silent="true"/>' : ''}</toast>`;
}

/**
 * Shell command that shows one desktop notification.
 * @param {string} platform process.platform
 * @param {{title: string, body: string, launchUri?: string, tag?: string, aumid?: string, silent?: boolean}} n
 *   tag: a later notification with the same tag replaces this one (one per session)
 */
function notifyCommand(platform, n) {
  if (platform === 'win32') {
    const tag = toastTag(n.tag);
    return psEncoded([
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
      '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
      `$x.LoadXml(${psQuote(toastXml(n))})`,
      '$t = [Windows.UI.Notifications.ToastNotification]::new($x)',
      `$t.Tag = ${psQuote(tag)}`,
      `$t.Group = ${psQuote(GROUP)}`,
      `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier(${psQuote(n.aumid || POWERSHELL_AUMID)}).Show($t)`,
    ].join('; '));
  }
  if (platform === 'darwin') {
    const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `osascript -e ${shQuote(`display notification "${esc(n.body)}" with title "${esc(n.title)}"`)}`;
  }
  return `notify-send -a 'Claude Terminal' -- ${shQuote(n.title)} ${shQuote(n.body)} 2>/dev/null || true`;
}

/** The same notification as an alert-helper request (core/winHelper), Windows only. */
function toastRequest(n) {
  return { op: 'notify', xml: toastXml(n), tag: toastTag(n.tag), group: GROUP, aumid: n.aumid || POWERSHELL_AUMID };
}

/** The same withdrawal as an alert-helper request, Windows only. */
function removeRequest(n) {
  return { op: 'remove', tag: toastTag(n.tag), group: GROUP, aumid: n.aumid || POWERSHELL_AUMID };
}

/**
 * Shell command that takes a session's notification out of the notification centre, or null where
 * that is not possible (macOS `display notification` and notify-send can't be withdrawn).
 * @param {string} platform process.platform
 * @param {{tag: string, aumid?: string}} n same tag and app id the notification was shown with
 */
function removeCommand(platform, n) {
  if (platform !== 'win32') return null;
  const tag = toastTag(n.tag);
  return psEncoded([
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
    `[Windows.UI.Notifications.ToastNotificationManager]::History.Remove(${psQuote(tag)}, ${psQuote(GROUP)}, ${psQuote(n.aumid || POWERSHELL_AUMID)})`,
  ].join('; '));
}

module.exports = { GROUP, POWERSHELL_AUMID, windowIdFromLogPath, openUri, parseOpenUri, toastXml, notifyCommand, removeCommand, toastRequest, removeRequest };
