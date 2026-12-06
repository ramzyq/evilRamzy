/**
 * Keeps the bot up to date with Ghana and world headlines from free news
 * feeds (no keys), refreshed every 30 minutes and kept on disk so a restart
 * doesn't forget them. Also searches Google News for a specific topic.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { logger } from './logger.js';
import { decodeEntities } from './web.js';

const FILE = path.join(config.dataDir, 'news.json');
const REFRESH_MS = 30 * 60 * 1000;
const KEEP_MS = 48 * 60 * 60 * 1000;
const MAX_ITEMS = 300;
const TIMEOUT_MS = 15_000;
const SEARCH_CACHE_MS = 10 * 60 * 1000;
const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' };
const GN = 'hl=en-GH&gl=GH&ceid=GH:en';

export const FEEDS = [
  // Google News' Ghana front page mixes in general science/tech; a search for
  // Ghana stories from the last day stays on topic.
  { name: 'Google News Ghana', url: `https://news.google.com/rss/search?q=Ghana+when:1d&${GN}`, region: 'ghana' },
  { name: 'MyJoyOnline', url: 'https://www.myjoyonline.com/feed/', region: 'ghana' },
  { name: 'Graphic Online', url: 'https://www.graphic.com.gh/news.feed?type=rss', region: 'ghana' },
  { name: 'Google News World', url: `https://news.google.com/rss/headlines/section/topic/WORLD?${GN}`, region: 'world' },
  { name: 'BBC World', url: 'https://feeds.bbci.co.uk/news/world/rss.xml', region: 'world' },
  { name: 'BBC Africa', url: 'https://feeds.bbci.co.uk/news/world/africa/rss.xml', region: 'world' },
];

let items = []; // { title, source, link, at, region }
let updatedAt = 0;
let timer = null;
const searchCache = new Map(); // query -> { at, results }

const field = (block, tag) => {
  const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  if (!m) return '';
  return decodeEntities(m[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1'))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

/**
 * Items of an RSS feed. Google News titles end in " - Source"; that part
 * becomes the source so headlines read cleanly.
 */
export function parseFeed(xml, { name, region }) {
  const out = [];
  for (const [, block] of String(xml ?? '').matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    let title = field(block, 'title');
    let source = field(block, 'source') || name;
    const split = /^Google News/.test(name) ? title.match(/^(.*\S)\s+-\s+([^-]+)$/) : null;
    if (split) {
      title = split[1];
      source = split[2].trim();
    }
    const at = Date.parse(field(block, 'pubDate')) || Date.now();
    if (title) out.push({ title, source, link: field(block, 'link'), at, region });
  }
  return out;
}

const keyOf = (title) => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 80);

/** Newest first, one copy of each story, nothing older than two days. */
export function mergeItems(existing, incoming, now = Date.now()) {
  const seen = new Set();
  return [...incoming, ...existing]
    .filter((it) => now - it.at < KEEP_MS)
    .sort((a, b) => b.at - a.at)
    .filter((it) => {
      const k = keyOf(it.title);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, MAX_ITEMS);
}

async function fetchText(url) {
  const resp = await fetch(url, { headers: UA, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!resp.ok) throw new Error(`status ${resp.status}`);
  return resp.text();
}

function load() {
  try {
    const db = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    items = Array.isArray(db.items) ? db.items : [];
    updatedAt = Number(db.updatedAt) || 0;
  } catch {
    items = [];
  }
}

function save() {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify({ updatedAt, items }));
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    logger.warn({ err: err.message }, 'could not save news');
  }
}

export async function refresh() {
  const results = await Promise.allSettled(FEEDS.map(async (feed) => parseFeed(await fetchText(feed.url), feed)));
  const fresh = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  const failed = FEEDS.filter((_, i) => results[i].status === 'rejected').map((f) => f.name);
  if (fresh.length) {
    items = mergeItems(items, fresh);
    updatedAt = Date.now();
    save();
  }
  logger.info({ stories: items.length, failed: failed.length ? failed : undefined }, 'news refreshed');
}

export function startNews() {
  if (!config.news || timer) return;
  load();
  const run = () => refresh().catch((err) => logger.warn({ err: err.message }, 'news refresh failed'));
  if (Date.now() - updatedAt > REFRESH_MS / 2) void run();
  timer = setInterval(run, REFRESH_MS);
  timer.unref?.();
}

/**
 * Latest headlines for a region ('ghana' | 'world' | undefined for both),
 * taken in turn from each source so one outlet doesn't fill the list.
 */
export function headlines({ region, limit = 10 } = {}) {
  const pool = items.filter((it) => !region || it.region === region);
  const bySource = new Map();
  for (const it of pool) {
    if (!bySource.has(it.source)) bySource.set(it.source, []);
    bySource.get(it.source).push(it);
  }
  const queues = [...bySource.values()];
  const out = [];
  for (let i = 0; out.length < limit && queues.some((q) => q.length > i); i += 1) {
    for (const q of queues) if (q[i] && out.length < limit) out.push(q[i]);
  }
  return out.sort((a, b) => b.at - a.at);
}

export const newsUpdatedAt = () => updatedAt;

/** Google News search for a topic, newest first. Never throws. */
export async function searchNews(query, limit = 8) {
  const q = String(query ?? '').trim().slice(0, 120);
  if (!q) return [];
  const hit = searchCache.get(q.toLowerCase());
  if (hit && Date.now() - hit.at < SEARCH_CACHE_MS) return hit.results.slice(0, limit);
  try {
    const xml = await fetchText(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&${GN}`);
    const results = parseFeed(xml, { name: 'Google News search', region: 'search' })
      .map((it) => {
        // Search results carry the outlet the same way as Google News feeds.
        const m = it.title.match(/^(.*\S)\s+-\s+([^-]+)$/);
        return m ? { ...it, title: m[1], source: m[2].trim() } : it;
      })
      .sort((a, b) => b.at - a.at);
    searchCache.set(q.toLowerCase(), { at: Date.now(), results });
    return results.slice(0, limit);
  } catch (err) {
    logger.warn({ err: err.message }, 'news search failed');
    return [];
  }
}

/** "3h ago" style age of a story. */
export function ago(at, now = Date.now()) {
  const mins = Math.max(0, Math.round((now - at) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Today in Ghana, e.g. "Sunday 6 December 2026, 9:14 AM". */
export function todayLine(now = new Date()) {
  return now.toLocaleString('en-GB', {
    timeZone: 'Africa/Accra', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
  }).replace(' at ', ', ');
}

/** Headlines the model gets as background when someone talks to it. */
export function headlinesForPrompt({ ghana = 10, world = 6 } = {}) {
  if (!config.news || !items.length) return '';
  const fmt = (it) => `- ${it.title} (${it.source}, ${ago(it.at)})`;
  const gh = headlines({ region: 'ghana', limit: ghana }).map(fmt);
  const wd = headlines({ region: 'world', limit: world }).map(fmt);
  return [gh.length ? `ghana:\n${gh.join('\n')}` : '', wd.length ? `world:\n${wd.join('\n')}` : ''].filter(Boolean).join('\n');
}

const bullet = (it) => `• ${it.title} _(${it.source}, ${ago(it.at)})_`;

/** !news, !news ghana, !news world, !news <topic>. Headlines only: no model call. */
export async function newsText(arg) {
  const a = String(arg ?? '').trim().toLowerCase();
  if (a && !['ghana', 'gh', 'world', 'international'].includes(a)) {
    const found = await searchNews(arg, 8);
    return found.length ? `*news: ${arg}*\n${found.map(bullet).join('\n')}` : `found no news on "${arg}"`;
  }
  if (!headlines({ limit: 1 }).length) await refresh().catch(() => {});
  const gh = ['ghana', 'gh'].includes(a);
  const world = ['world', 'international'].includes(a);
  const parts = [];
  if (!world) {
    const list = headlines({ region: 'ghana', limit: gh ? 10 : 6 });
    if (list.length) parts.push(`*ghana*\n${list.map(bullet).join('\n')}`);
  }
  if (!gh) {
    const list = headlines({ region: 'world', limit: world ? 10 : 4 });
    if (list.length) parts.push(`*world*\n${list.map(bullet).join('\n')}`);
  }
  return parts.length ? parts.join('\n\n') : "news isn't loading right now, try again in a bit";
}

/** For tests. */
export function _setItems(list, at = Date.now()) {
  items = list;
  updatedAt = at;
}
