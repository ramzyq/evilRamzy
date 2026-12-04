/**
 * Free, legal book finder that needs no API key or billing:
 *   - OpenStax: ~130 openly licensed university textbooks, each with a PDF.
 *     The catalog is fetched once and cached; matching is done locally.
 *   - Open Library: only books whose full scan is public (public domain),
 *     hosted on archive.org.
 * Broad Internet Archive search is deliberately not used: it is full of
 * user-uploaded copies of copyrighted textbooks.
 */
import { logger } from './logger.js';

const UA = { 'user-agent': 'evilramzy-bot/1.0 (+https://github.com/ramzyq/evilRamzy)' };
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 12_000;

let openstaxCatalog = null; // { at, books: [{ title, url, pdf }] }

const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'for', 'to', 'in', 'on', 'pdf', 'book', 'textbook', 'free', 'copy', 'edition', 'ed', 'openstax', 'vol', 'volume']);

export function tokens(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\bvol(ume)?\.?\s*(\d)/g, 'v$2') // "volume 1" / "vol. 1" -> "v1"
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((t) => t && !STOP.has(t));
}

// Words that appear in many titles and say nothing about the subject.
const GENERIC = new Set([
  'introduction', 'introductory', 'intro', 'principles', 'fundamentals', 'basic', 'basics', 'elementary',
  'university', 'college', 'concepts', 'essentials', 'foundations', 'guide', 'course', 'first', 'applied',
  '2e', '3e', '4e',
]);

const stem = (w) => w.replace(/(ies)$/, 'y').replace(/(?<!s)s$/, '');
const isVolume = (w) => /^v\d$/.test(w);

/**
 * How well a title matches a query, 0..1. Every subject word in the query
 * must appear in the title (generic words like "introduction" don't count),
 * and asking for volume 1 rules out volume 2.
 */
export function matchScore(query, title) {
  const q = tokens(query);
  const subject = q.filter((w) => !GENERIC.has(w) && !isVolume(w)).map(stem);
  if (!subject.length) return 0;
  const t = tokens(title);
  const tStems = new Set(t.map(stem));
  const hits = subject.filter((w) => tStems.has(w)).length;
  if (hits === 0) return 0;
  let score = hits / subject.length;
  const vq = q.find(isVolume);
  if (vq && t.some(isVolume) && !t.includes(vq)) score = 0; // asked for vol 1, this is vol 2
  return score;
}

async function getJson(url) {
  const resp = await fetch(url, { headers: { ...UA, accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

async function openstaxBooks() {
  if (openstaxCatalog && Date.now() - openstaxCatalog.at < CATALOG_TTL_MS) return openstaxCatalog.books;
  const data = await getJson(
    'https://openstax.org/apps/cms/api/v2/pages/?type=books.Book&fields=title,book_state,high_resolution_pdf_url&limit=500',
  );
  const books = (data.items ?? [])
    .filter((b) => b.book_state === 'live' || b.book_state === 'new_edition_available')
    .map((b) => ({
      title: b.title,
      url: b.meta?.html_url || `https://openstax.org/details/books/${b.meta?.slug}`,
      pdf: b.high_resolution_pdf_url || null,
    }));
  openstaxCatalog = { at: Date.now(), books };
  return books;
}

async function searchOpenstax(query) {
  const books = await openstaxBooks();
  return books
    .map((b) => ({ ...b, score: matchScore(query, b.title) }))
    .filter((b) => b.score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ score, ...b }) => ({ ...b, source: 'OpenStax (free, openly licensed)' }));
}

async function searchOpenLibrary(query) {
  const params = new URLSearchParams({
    q: query,
    public_scan_b: 'true',
    fields: 'title,author_name,first_publish_year,ebook_access,ia',
    limit: '5',
  });
  const data = await getJson(`https://openlibrary.org/search.json?${params}`);
  return (data.docs ?? [])
    .filter((d) => d.ebook_access === 'public' && d.ia?.length)
    .filter((d) => matchScore(query, `${d.title} ${(d.author_name ?? []).join(' ')}`) >= 0.5)
    .slice(0, 3)
    .map((d) => ({
      title: [d.title, d.author_name?.[0] ? `by ${d.author_name[0]}` : '', d.first_publish_year ? `(${d.first_publish_year})` : '']
        .filter(Boolean)
        .join(' '),
      url: `https://archive.org/details/${d.ia[0]}`,
      pdf: `https://archive.org/download/${d.ia[0]}/${d.ia[0]}.pdf`,
      source: 'Open Library / Internet Archive (public domain)',
    }));
}

/**
 * Search both sources. Never throws; a source that fails is just skipped.
 * Returns up to 5 results, OpenStax first (modern university textbooks).
 */
export async function findFreeBooks(query) {
  const [os, ol] = await Promise.allSettled([searchOpenstax(query), searchOpenLibrary(query)]);
  for (const r of [os, ol]) if (r.status === 'rejected') logger.warn({ err: r.reason?.message }, 'book source failed');
  return [...(os.value ?? []), ...(ol.value ?? [])].slice(0, 5);
}

/** For tests: preload the OpenStax catalog instead of fetching it. */
export function _setOpenstaxCatalog(books) {
  openstaxCatalog = { at: Date.now(), books };
}
