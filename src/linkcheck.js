/**
 * Links are checked before they're sent, so the bot never hands out a dead
 * or fake one:
 *   - only links that came from somewhere real (a search result, a page the
 *     bot read, the chat itself) may appear; urls the model typed on its own
 *     are removed.
 *   - every link is opened first; dead ones (404, gone, site down) and
 *     "page not found" / parked-domain pages are dropped.
 * Sites that refuse bots (403, login walls) are kept: they exist, we just
 * can't look inside.
 */
import { logger } from './logger.js';
import { readSite } from './web.js';

const CACHE_MS = 60 * 60 * 1000;
const cache = new Map(); // url -> { at, live }

export const URL_RE = /https?:\/\/[^\s<>"'()\]]+/gi;

/** A url without trailing punctuation, fragment or trailing slash, for comparing. */
export function normalizeUrl(url) {
  return String(url ?? '')
    .trim()
    .replace(/[),.;!?]+$/, '')
    .replace(/#.*$/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

// Titles of pages that exist but have nothing on them.
const DEAD_PAGE =
  /\b(404|page not found|not found|page (doesn'?t|does not) exist|no longer (available|exists)|has been (removed|deleted)|(domain|\.[a-z]{2,}) (is )?for sale|buy this domain|parked|account (has been )?suspended|this site can'?t be reached|error 50\d)\b/i;

/** Is a page's title / opening text one of those empty pages? */
export function looksDead(title, text = '') {
  return DEAD_PAGE.test(String(title ?? '')) || DEAD_PAGE.test(String(text ?? '').slice(0, 200));
}

/** Open a link and say whether it's live. Never throws. */
export async function isLive(url) {
  const key = normalizeUrl(url);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.live;

  let live;
  const page = await readSite(url, { timeoutMs: 8000, maxChars: 1500, quiet: true }).catch(() => ({ error: 'download' }));
  if (!page.error) live = !looksDead(page.title, page.text);
  else live = ['refused', 'pdf', 'not_page'].includes(page.error); // exists, just not a readable page for us
  if (!live) logger.info({ host: safeHost(url), why: page.error || 'empty page' }, 'dropped a dead link');
  cache.set(key, { at: Date.now(), live });
  return live;
}

function safeHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '?';
  }
}

/** The live ones of a list of { url } links, in order. */
export async function keepLiveLinks(links) {
  const checks = await Promise.all(links.map((l) => isLive(l.url)));
  return links.filter((_, i) => checks[i]);
}

/**
 * Clean the links out of reply bubbles: urls not in `allowed` (a Set of
 * normalized urls) are removed, and allowed ones that turn out dead too.
 * Bubbles left empty are dropped.
 */
export async function cleanBubbleLinks(bubbles, allowed) {
  const found = [...new Set(bubbles.flatMap((b) => b.match(URL_RE) ?? []))];
  const verdict = new Map();
  await Promise.all(
    found.map(async (u) => {
      verdict.set(u, allowed.has(normalizeUrl(u)) && (await isLive(u)));
    }),
  );
  for (const [u, ok] of verdict) if (!ok && !allowed.has(normalizeUrl(u))) logger.info({ host: safeHost(u) }, 'removed a link the model made up');
  return bubbles
    .map((b) => b.replace(URL_RE, (u) => (verdict.get(u) ? u : '')).replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,!?])/g, '$1').trim())
    .filter(Boolean);
}

/** For tests. */
export function _setLive(url, live) {
  cache.set(normalizeUrl(url), { at: Date.now(), live });
}
