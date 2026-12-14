// User-facing text. English source strings are the keys (VS Code's own l10n convention); the
// extension host plugs in `vscode.l10n` on activation, which looks them up in l10n/bundle.l10n.<locale>.json.
// Modules that never import vscode (core, push, util, …) translate through here too; until `use` is
// called (unit tests, out-of-host code) every string stays English with its placeholders filled in.
// Call it as `l10n.t('literal')`: the bundle extractor (pnpm run l10n:export) only sees literal arguments.
// See .agents/notes/implemented/architecture/2026-12-02-i18n.md.

/** @type {{t: Function} | null} */
let impl = null;
let language = 'en';

/** Fill `{0}` / `{name}` placeholders the way vscode.l10n does. */
function format(message, args) {
  return message.replace(/\{([^}]+)\}/g, (m, key) => (Object.prototype.hasOwnProperty.call(args, key) ? String(args[key]) : m));
}

/**
 * Same signatures as vscode.l10n.t: t('Text {0}', a), t('Text {name}', {name}), t({message, args, comment}).
 * @returns {string}
 */
function t(message, ...rest) {
  if (impl) return impl.t(message, ...rest);
  if (message && typeof message === 'object') return format(message.message, message.args || {});
  const args = rest.length === 1 && rest[0] && typeof rest[0] === 'object' ? rest[0] : rest;
  return format(String(message), args);
}

/**
 * @param {{t: Function} | null} l10n vscode.l10n, or null for the built-in English
 * @param {string} [lang] vscode.env.language, for dates and times
 */
function use(l10n, lang = 'en') {
  impl = l10n;
  language = lang || 'en';
}

/** Locale for toLocale*String: VS Code's display language, not the OS one. */
function locale() {
  return language;
}

module.exports = { t, use, locale, format };
