/**
 * Read a web page for the bot: fetch it (public addresses only, checked on
 * every redirect), strip it down to readable text, and hand that to the model.
 * Works from a full link ("https://...") or a bare site name ("myjoyonline",
 * "ug.edu.gh"). No API key, no paid search: just the page itself.
 */
import { assertPublic, findLink } from './generator/fetchSource.js';
import { logger } from './logger.js';

const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 3 * 1024 * 1024;
export const MAX_PAGE_CHARS = 15_000;
const HEADERS = {
  // A normal browser UA: many sites refuse or strip pages for unknown bots.
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
  'accept-language': 'en-GB,en;q=0.9',
};

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...',
  rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', copy: '©', reg: '®', trade: '™', cedil: '¸', pound: '£', euro: '€',
};

export function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      try {
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      } catch {
        return m;
      }
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

function metaContent(html, names) {
  for (const name of names) {
    const re = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*>`, 'i');
    const tag = html.match(re)?.[0];
    const content = tag?.match(/content=["']([^"']*)["']/i)?.[1];
    if (content?.trim()) return decodeEntities(content).trim();
  }
  return '';
}

function toText(fragment) {
  return decodeEntities(
    fragment
      .replace(/<li[^>]*>/gi, '\n- ')
      .replace(/<(br|hr)\b[^>]*>/gi, '\n')
      .replace(/<\/?(p|div|section|article|main|h[1-6]|ul|ol|tr|table|blockquote|pre|header|footer|figure|figcaption|dl|dt|dd)\b[^>]*>/gi, '\n')
      .replace(/<\/t[dh]>/gi, ' | ')
      .replace(/<[^>]+>/g, ' '),
  )
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .filter((l) => l && l !== '-' && l !== '|')
    .filter((l, i, all) => all.indexOf(l) === i) // menus repeat; keep each line once
    .join('\n');
}

/**
 * Readable text of an HTML page: { title, description, text }. Prefers the
 * <article> / <main> part when it has real content, else the body without
 * navigation, headers, footers, sidebars and forms.
 */
export function htmlToText(html, maxChars = MAX_PAGE_CHARS) {
  const src = String(html ?? '');
  const title = decodeEntities(metaContent(src, ['og:title', 'twitter:title']) || src.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
    .replace(/\s+/g, ' ')
    .trim();
  const description = metaContent(src, ['description', 'og:description', 'twitter:description']);

  const cleaned = src
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|head)\b[\s\S]*?<\/\1>/gi, ' ');

  let text = '';
  for (const tag of ['article', 'main']) {
    const parts = [...cleaned.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi'))].map((m) => m[1]);
    const candidate = toText(parts.join('\n'));
    if (candidate.length > 500) {
      text = candidate;
      break;
    }
  }
  if (!text) {
    const body = cleaned.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? cleaned;
    text = toText(body.replace(/<(nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' '));
  }
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n[...page continues]`;
  return { title, description, text };
}

/**
 * The URLs to try for what someone typed: the link itself, a domain with
 * https:// added, or for a bare name ("myjoyonline") the usual endings.
 */
export function siteCandidates(input) {
  const raw = String(input ?? '').trim().replace(/[),.;!?]+$/, '');
  if (!raw) return [];
  if (/^https?:\/\//i.test(raw)) return [raw];
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(raw)) return [`https://${raw}`];
  const name = raw.toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (!name) return [];
  return [`https://${name}.com`, `https://www.${name}.com.gh`, `https://${name}.gh`, `https://${name}.org`];
}

async function fetchPage(startUrl, timeoutMs) {
  let url = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertPublic(url);
    const resp = await fetch(url, { headers: HEADERS, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
      url = new URL(resp.headers.get('location'), url).toString();
      continue;
    }
    // 999: LinkedIn's "no bots"; 429: too many requests. The page exists either way.
    if ([401, 403, 429, 999].includes(resp.status)) return { error: 'refused' };
    if (resp.status === 404 || resp.status === 410) return { error: 'not_found' };
    if (!resp.ok) return { error: 'download' };

    const type = (resp.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (type === 'application/pdf') return { error: 'pdf', url };
    if (type && !/^text\/(html|plain)$|xhtml|xml$/.test(type)) return { error: 'not_page' };

    const chunks = [];
    let size = 0;
    for await (const chunk of resp.body) {
      size += chunk.length;
      if (size > MAX_BYTES) break; // the start of a huge page is still useful
      chunks.push(chunk);
    }
    return { url, type, body: Buffer.concat(chunks).toString('utf8') };
  }
  return { error: 'download' };
}

/**
 * Fetch and read a site. Returns { url, title, description, text, thin } or
 * { error: 'bad_link' | 'blocked' | 'not_found' | 'refused' | 'pdf' | 'not_page' | 'download' }.
 * `quiet` skips logging (used when reading several search results at once).
 * `thin` means the page had almost no text (usually a site built entirely in
 * JavaScript), so only its title and description are known.
 */
export async function readSite(input, { timeoutMs = TIMEOUT_MS, maxChars = MAX_PAGE_CHARS, quiet = false } = {}) {
  const candidates = siteCandidates(input);
  if (!candidates.length) return { error: 'bad_link' };
  let last = { error: 'bad_link' };
  for (const candidate of candidates) {
    try {
      const page = await fetchPage(candidate, timeoutMs);
      if (page.error) {
        last = page;
        if (candidates.length === 1 || page.error === 'pdf') return page;
        continue;
      }
      const read = page.type === 'text/plain'
        ? { title: '', description: '', text: page.body.slice(0, maxChars) }
        : htmlToText(page.body, maxChars);
      if (!quiet) logger.info({ host: new URL(page.url).hostname, chars: read.text.length }, 'read a web page');
      return { url: page.url, ...read, thin: read.text.length < 200 };
    } catch (err) {
      if (err.code === 'blocked') return { error: 'blocked' };
      last = { error: err.code === 'bad_link' ? 'bad_link' : 'download' };
      // A bare name that doesn't resolve is normal ("name.gh" may not exist).
      if (candidates.length === 1 && !quiet) logger.warn({ err: err.message }, 'web page fetch failed');
    }
  }
  return last;
}

/** The page, as the model sees it. */
export function pageForPrompt(page) {
  return [
    `URL: ${page.url}`,
    page.title ? `TITLE: ${page.title}` : '',
    page.description ? `DESCRIPTION: ${page.description}` : '',
    page.thin
      ? '(the page has almost no readable text, it is probably built with javascript. only the title/description above are known.)'
      : `TEXT:\n${page.text}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Split "!read <site> [question]": the site is a link anywhere in it, else
 * the first word ("myjoyonline", "ug.edu.gh"). Falls back to a link in the
 * replied-to message, with everything typed as the question.
 */
export function readTarget(target, quotedText = '') {
  const t = String(target ?? '').trim();
  const link = findLink(t);
  if (link) return { site: link, question: t.replace(link, ' ').replace(/\s+/g, ' ').trim() };
  const quotedLink = findLink(quotedText);
  if (quotedLink && (!t || !/^[\w-]+(\.[\w-]+)+$/.test(t.split(/\s+/)[0]))) return { site: quotedLink, question: t };
  const [site = '', ...rest] = t.split(/\s+/);
  return { site, question: rest.join(' ') };
}
