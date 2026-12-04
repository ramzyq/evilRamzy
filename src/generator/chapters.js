/**
 * "first 2 chapters", "chapter 5", "chapters 3-4" -> PDF page ranges.
 *
 * 1. The PDF's bookmarks (outline), when it has them: exact and free.
 * 2. Otherwise the table of contents: the first pages go to the model, which
 *    reads each chapter's printed start page and where chapter 1 actually
 *    starts in the file (front matter shifts printed numbers), giving the
 *    offset to map printed pages to PDF pages.
 * Results are cached per file for an hour, so a follow-up costs nothing.
 */
import { createHash } from 'node:crypto';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { callWithFallback, generationConfigFor, safetySettings } from '../brain.js';
import { logger } from '../logger.js';
import { store } from '../store.js';
import { slicePdf } from './pages.js';

const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const num = (s) => (/^\d+$/.test(s) ? Number(s) : WORDS[String(s).toLowerCase()] ?? null);
const NUM = '(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)';

/** { from, to } chapter numbers named in the request, or null. */
export function parseChapters(text) {
  const t = String(text ?? '');
  let m = t.match(new RegExp(`\\bfirst\\s+${NUM}\\s+chapters?\\b`, 'i'));
  if (m) return { from: 1, to: num(m[1]) };
  m = t.match(new RegExp(`\\b(?:chapters?|chaps?\\.?|ch\\.?)\\s*${NUM}\\s*(?:-|–|to|and|&|through)\\s*(?:chapter\\s*)?${NUM}\\b`, 'i'));
  if (m) return { from: Math.min(num(m[1]), num(m[2])), to: Math.max(num(m[1]), num(m[2])) };
  m = t.match(new RegExp(`\\b(?:chapter|chap\\.?|ch\\.?)\\s*${NUM}\\b`, 'i'));
  if (m) return { from: num(m[1]), to: num(m[1]) };
  return null;
}

/** The request without the chapter words. */
export function withoutChapters(text) {
  return String(text ?? '')
    .replace(new RegExp(`\\b(?:the\\s+)?first\\s+${NUM}\\s+chapters?(?:\\s+of\\s+(?:the|this)\\s+book)?\\b`, 'gi'), '')
    .replace(new RegExp(`\\b(?:chapters?|chaps?\\.?|ch\\.?)\\s*${NUM}(?:\\s*(?:-|–|to|and|&|through)\\s*(?:chapter\\s*)?${NUM})?\\b`, 'gi'), '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// --- 1. Bookmarks ---------------------------------------------------------------

const textOf = (o) => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : '');

function namedDestinations(doc) {
  const map = new Map();
  const old = doc.catalog.lookupMaybe(PDFName.of('Dests'), PDFDict);
  if (old) for (const [k, v] of old.entries()) map.set(k.decodeText(), v);
  const tree = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict)?.lookupMaybe(PDFName.of('Dests'), PDFDict);
  const walk = (node, depth) => {
    if (!node || depth > 20) return;
    const names = node.lookupMaybe(PDFName.of('Names'), PDFArray);
    if (names) for (let i = 0; i + 1 < names.size(); i += 2) map.set(textOf(names.lookup(i)), names.get(i + 1));
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids) for (let i = 0; i < kids.size(); i += 1) walk(kids.lookup(i, PDFDict), depth + 1);
  };
  walk(tree, 0);
  return map;
}

/** Flat list of bookmarks: { title, page (1-based), depth }. */
export function outlineEntries(doc) {
  const root = doc.catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict);
  if (!root) return [];
  const pageIndex = new Map(doc.getPages().map((p, i) => [p.ref.toString(), i + 1]));
  const named = namedDestinations(doc);
  const resolve = (dest) => {
    let d = dest && doc.context.lookup(dest);
    if (d instanceof PDFString || d instanceof PDFHexString) d = doc.context.lookup(named.get(d.decodeText()));
    else if (d instanceof PDFName) d = doc.context.lookup(named.get(d.decodeText()));
    if (d instanceof PDFDict) d = d.lookup(PDFName.of('D'));
    if (!(d instanceof PDFArray)) return null;
    return pageIndex.get(d.get(0).toString()) ?? null;
  };
  const out = [];
  let guard = 0;
  const walk = (item, depth) => {
    for (; item && guard < 20_000; item = item.lookupMaybe(PDFName.of('Next'), PDFDict)) {
      guard += 1;
      const action = item.lookupMaybe(PDFName.of('A'), PDFDict);
      const page = resolve(item.get(PDFName.of('Dest')) ?? action?.get(PDFName.of('D')));
      out.push({ title: textOf(item.lookup(PDFName.of('Title'))), page, depth });
      if (depth < 3) walk(item.lookupMaybe(PDFName.of('First'), PDFDict), depth + 1);
    }
  };
  walk(root.lookupMaybe(PDFName.of('First'), PDFDict), 0);
  return out.filter((e) => e.page);
}

/** Chapter number -> start page, from bookmark titles like "Chapter 3 ..." or "3 Processes". */
export function chaptersFromOutline(entries) {
  const explicit = entries.filter((e) => /^\s*(?:chapter|chap\.?|ch\.?)\s*\d+\b/i.test(e.title));
  const numbered = explicit.length ? explicit : entries.filter((e) => /^\s*\d{1,2}(?:[\s.:]+)(?=\D)/.test(e.title) && !/^\s*\d+\.\d/.test(e.title));
  const starts = new Map();
  for (const e of numbered) {
    const n = Number(e.title.match(/\d+/)[0]);
    if (!starts.has(n)) starts.set(n, e.page);
  }
  return starts;
}

// --- 2. Table of contents via the model ------------------------------------------

const TOC_PAGES = 45;
const TOC_SCHEMA = {
  type: 'OBJECT',
  properties: {
    chapters: {
      type: 'ARRAY',
      items: { type: 'OBJECT', properties: { number: { type: 'INTEGER' }, title: { type: 'STRING' }, printed_start_page: { type: 'INTEGER' } }, required: ['number', 'printed_start_page'] },
    },
    chapter_one_file_page: { type: 'INTEGER', description: 'position (1-based) within the attached file of the page where chapter 1 begins, 0 if not included' },
  },
  required: ['chapters', 'chapter_one_file_page'],
};

async function chaptersFromToc(buffer) {
  const head = await slicePdf(buffer, 1, TOC_PAGES);
  const prompt = [
    `these are the first ${head.to} pages of a book (the whole book has ${head.total} pages).`,
    'from the table of contents, list every numbered chapter with its number, title and the printed page number where it starts.',
    'also give chapter_one_file_page: the position (1st, 2nd, ... page of THIS attached file) where chapter 1 actually begins, or 0 if chapter 1 is not in these pages.',
  ].join('\n');
  const { data } = await callWithFallback((model) => ({
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: head.buffer.toString('base64') } }, { text: prompt }] }],
    generationConfig: { ...generationConfigFor(model), temperature: 0, maxOutputTokens: 4000, responseMimeType: 'application/json', responseSchema: TOC_SCHEMA },
    safetySettings: safetySettings(false),
  }), { timeoutMs: 90_000, hedgeMs: 180_000, slowIsFine: true });
  if (!data) return null;
  store.recordTokens(data.usageMetadata?.totalTokenCount ?? 0);
  let parsed;
  try {
    parsed = JSON.parse((data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join(''));
  } catch {
    return null;
  }
  const chapters = (parsed.chapters ?? []).filter((c) => Number.isInteger(c.number) && Number.isInteger(c.printed_start_page) && c.printed_start_page > 0);
  const one = chapters.find((c) => c.number === 1);
  if (!one || !(parsed.chapter_one_file_page > 0)) return null;
  const offset = parsed.chapter_one_file_page - one.printed_start_page; // file page = printed page + offset
  const starts = new Map();
  for (const c of chapters) {
    const page = c.printed_start_page + offset;
    if (page >= 1 && page <= head.total && !starts.has(c.number)) starts.set(c.number, page);
  }
  logger.info({ chapters: starts.size, offset }, 'chapter pages read from the table of contents');
  return starts;
}

// --- Putting it together -------------------------------------------------------

const cache = new Map(); // sha256 of the file -> { at, starts }
const CACHE_MS = 60 * 60 * 1000;

/** Chapter start pages for a PDF (bookmarks first, then the contents page). */
export async function chapterStarts(buffer) {
  const key = createHash('sha256').update(buffer).digest('hex');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.starts;

  const doc = await PDFDocument.load(buffer, { ignoreEncryption: true, updateMetadata: false });
  let starts = chaptersFromOutline(outlineEntries(doc));
  if (starts.size < 2) starts = (await chaptersFromToc(buffer)) ?? new Map();
  cache.set(key, { at: Date.now(), starts });
  return starts;
}

/**
 * Page range covering chapters from..to: { from, to } PDF pages, or
 * { error: 'no_chapters' | 'no_such_chapter' }.
 */
export function chapterRange(starts, total, { from, to }) {
  if (!starts.size) return { error: 'no_chapters' };
  const first = starts.get(from);
  if (!first) return { error: 'no_such_chapter' };
  // The range ends just before the next chapter that starts after the last one asked for.
  const lastStart = starts.get(to) ?? first;
  const later = [...starts.values()].filter((p) => p > lastStart).sort((a, b) => a - b);
  const end = later.length ? later[0] - 1 : Math.min(total, lastStart + 80);
  return { from: first, to: Math.max(first, end) };
}
