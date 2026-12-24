// Runs inside Claude Code. Every answer from Anthropic carries the plan limits of the account as headers; they are
// written to one file for each account, which the Claude Terminal extension watches. Reads no token, sends nothing.
const UNIFIED = 'anthropic-ratelimit-unified-';

export const register = (on) => {
  on('http.fetch', async ($, e, next) => {
    const answer = await next(e);
    const headers = answer.value?.headers;
    const org = headers?.['anthropic-organization-id'];
    if (next.origin.plugin !== 'engine' || !org || !headers[UNIFIED + 'status']) return answer;
    try {
      const limits = Object.fromEntries(Object.entries(headers).filter(([k]) => k.startsWith(UNIFIED)));
      const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'));
      const file = `${home}/.claude/claude-terminal-state/limits/${org.replace(/[^\w-]/g, '')}.json`;
      await $.fs.write(file, JSON.stringify({ org, limits }));
    } catch (err) {
      $.ui.log(`terminal-limits-tap: limits not written: ${err.message}`); // the answer itself must get through
    }
    return answer;
  });
};
