/**
 * The bot's "look it up" tool: for any question it can't answer from memory
 * (niche Ghana things, recent events, people, places, prices), search the web
 * and read the best pages, plus Wikipedia and Google News, and hand the model
 * the text so it answers from real sources.
 *
 * General web search needs TAVILY_API_KEY (free tier at tavily.com);
 * Wikipedia and Google News need no key. Nothing here throws: a source that
 * fails just contributes nothing.
 */
import { config } from './config.js';
import { isBlockedUrl } from './brain.js';
import { logger } from './logger.js';
import { ago, searchNews } from './news.js';
import { readSite } from './web.js';

const TIMEOUT_MS = 12_000;
const READ_TOP = 3; // result pages actually opened and read
const PAGE_CHARS = 3500;
const WIKI_CHARS = 1500;
const CACHE_MS = 15 * 60 * 1000;
const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' };
// Wikimedia asks API clients to identify themselves.
const WIKI_UA = { 'user-agent': 'evilramzy-bot/1.0 (WhatsApp study group assistant)' };

const cache = new Map(); // query -> { at, sources }

async function tavily(query) {
  const resp = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.tavilyKey}` },
    body: JSON.stringify({ query, max_results: 6, search_depth: 'basic' }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`tavily status ${resp.status}`);
  const data = await resp.json();
  return (data.results ?? []).map((r) => ({ title: r.title ?? '', url: r.url, snippet: String(r.content ?? '').slice(0, 600) }));
}

/**
 * General web results, through Tavily's search API (free key from tavily.com).
 * Without a key there is no general web search: search engines' own result
 * pages block bots, and getting around that isn't something this bot does.
 */
export async function webSearch(query) {
  if (!config.tavilyKey) return [];
  try {
    return await tavily(query);
  } catch (err) {
    logger.warn({ err: err.message }, 'web search failed');
    return [];
  }
}

// When Wikipedia says "slow down" (429), leave it alone for a while.
const WIKI_PAUSE_MS = 5 * 60 * 1000;
let wikiPausedUntil = 0;

async function wikiJson(url) {
  const resp = await fetch(url, { headers: WIKI_UA, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (resp.status === 429) {
    wikiPausedUntil = Date.now() + WIKI_PAUSE_MS;
    throw new Error('rate limited, pausing wikipedia for 5 minutes');
  }
  if (!resp.ok) throw new Error(`status ${resp.status}`);
  return resp.json();
}

/** The intro of the best-matching Wikipedia articles: [{ title, url, text }]. */
export async function wikipedia(query, limit = 2) {
  if (Date.now() < wikiPausedUntil) return [];
  try {
    const api = 'https://en.wikipedia.org/w/api.php';
    const found = await wikiJson(`${api}?action=query&list=search&format=json&srlimit=${limit}&srsearch=${encodeURIComponent(query)}`);
    const titles = (found.query?.search ?? []).map((s) => s.title);
    if (!titles.length) return [];
    const pages = await wikiJson(
      `${api}?action=query&prop=extracts&exintro=1&explaintext=1&redirects=1&format=json&titles=${encodeURIComponent(titles.join('|'))}`,
    );
    const byTitle = Object.values(pages.query?.pages ?? {});
    return titles
      .map((t) => byTitle.find((p) => p.title === t) ?? byTitle.find((p) => p.title?.toLowerCase() === t.toLowerCase()))
      .filter((p) => p?.extract)
      .map((p) => ({
        title: p.title,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(p.title.replace(/ /g, '_'))}`,
        text: p.extract.slice(0, WIKI_CHARS),
      }));
  } catch (err) {
    logger.warn({ err: err.message }, 'wikipedia lookup failed');
    return [];
  }
}

// Musicians are easy to miss: a plain name search finds whoever else shares
// the name (a referee, a LinkedIn profile). Their music pages don't say
// "musician", so search those sites too.
const MUSIC = /\b(musicians?|artistes?|artists?|singers?|rappers?|songs?|music|albums?|tracks?|beats?)\b/gi;

/** The web searches to run for a query: itself, plus a music-site search for music questions. */
export function webQueries(query) {
  const q = String(query ?? '').trim();
  if (!q.match(MUSIC)) return [q];
  const name = q.replace(MUSIC, ' ').replace(/\b(ghana(ian)?|the|who is|who's|new)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  return name ? [`${name} songs spotify audiomack`, q] : [q];
}

/** Several result lists as one, in order, each address once. */
export function mergeResults(lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const r of list) {
      if (!r?.url || seen.has(r.url)) continue;
      seen.add(r.url);
      out.push(r);
    }
  }
  return out;
}

/**
 * Look something up everywhere at once. Returns numbered sources:
 * [{ n, kind: 'web' | 'wiki' | 'news', title, url, text }].
 */
export async function lookUp(query, { recent = false } = {}) {
  const q = String(query ?? '').trim().slice(0, 200);
  if (!q) return [];
  const key = `${recent ? 'r:' : ''}${q.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.sources;

  const started = Date.now();
  const queries = webQueries(q);
  const [webLists, wiki, news] = await Promise.all([
    Promise.all(queries.map(webSearch)),
    recent ? Promise.resolve([]) : wikipedia(q),
    searchNews(q, recent ? 8 : 4),
  ]);
  const web = mergeResults(webLists);

  // Open the top results and read them; fall back to the search snippet.
  const usable = web.filter((r) => !isBlockedUrl(r.url)).slice(0, 6);
  const pages = await Promise.all(
    usable.slice(0, READ_TOP).map((r) => readSite(r.url, { timeoutMs: 8000, maxChars: PAGE_CHARS, quiet: true }).catch(() => null)),
  );

  const sources = [];
  const add = (s) => sources.push({ n: sources.length + 1, ...s });
  for (const w of wiki) add({ kind: 'wiki', title: `${w.title} (Wikipedia)`, url: w.url, text: w.text });
  usable.forEach((r, i) => {
    const page = pages[i];
    const text = page && !page.error && !page.thin ? page.text : r.snippet;
    if (text) add({ kind: 'web', title: r.title || page?.title || r.url, url: r.url, text });
  });
  for (const n of news) add({ kind: 'news', title: `${n.title} (${n.source}, ${ago(n.at)})`, url: n.link, text: '' });

  logger.info(
    { query: q, web: usable.length, read: pages.filter((p) => p && !p.error).length, wiki: wiki.length, news: news.length, ms: Date.now() - started },
    'looked up',
  );
  cache.set(key, { at: Date.now(), sources });
  return sources;
}
