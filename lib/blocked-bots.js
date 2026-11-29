// SEO-index crawlers that bring Okolo no users but keep the Neon compute awake
// (2026-11-28: MJ12bot, AhrefsBot and PetalBot made ~4.5k uncached event-page
// requests a day). robots.txt asks them to stop; middleware refuses them
// outright so a request never reaches Postgres. GPTBot is OpenAI's training
// crawler (sends no visitors); OAI-SearchBot, which powers ChatGPT search, stays.
export const BLOCKED_BOTS = ['MJ12bot', 'AhrefsBot', 'PetalBot', 'SemrushBot', 'DotBot', 'BLEXBot', 'GPTBot'];

const BLOCKED_RE = new RegExp(BLOCKED_BOTS.join('|'), 'i');

export function isBlockedBot(userAgent) {
  return Boolean(userAgent) && BLOCKED_RE.test(userAgent);
}
