/**
 * Page ranges for PDF sources: "pages 180-230", "page 12", "pp. 40 to 55",
 * "from page 10 to 30". Whole textbooks are too big for one free-tier
 * request, so large PDFs are cut down to the pages asked for.
 */
import { PDFDocument } from 'pdf-lib';

/** Above this many pages, the bot asks which pages to use. */
export const MAX_PAGES_WITHOUT_RANGE = 150;
/** The most pages one request may use, even with a range. */
export const MAX_RANGE_PAGES = 200;

/** { from, to } (1-based, inclusive) if the request names pages, else null. */
export function parsePages(text) {
  const t = String(text ?? '');
  const range = t.match(/\b(?:pages?|pp?\.?|pgs?\.?)\s*(\d{1,4})\s*(?:-|–|to|through|till|until)\s*(\d{1,4})\b/i)
    ?? t.match(/\bfrom\s+page\s+(\d{1,4})\s+(?:to|till|until)\s+(?:page\s+)?(\d{1,4})\b/i);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    return a && b ? { from: Math.min(a, b), to: Math.max(a, b) } : null;
  }
  const single = t.match(/\bpage\s+(\d{1,4})\b/i);
  return single ? { from: Number(single[1]), to: Number(single[1]) } : null;
}

/** The request text without the page range (so it doesn't confuse the count/kind parsing). */
export function withoutPages(text) {
  return String(text ?? '')
    .replace(/\b(?:pages?|pp?\.?|pgs?\.?)\s*\d{1,4}\s*(?:-|–|to|through|till|until)\s*\d{1,4}\b/gi, '')
    .replace(/\bfrom\s+page\s+\d{1,4}\s+(?:to|till|until)\s+(?:page\s+)?\d{1,4}\b/gi, '')
    .replace(/\bpage\s+\d{1,4}\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export async function pdfPageCount(buffer) {
  const doc = await PDFDocument.load(buffer, { ignoreEncryption: true, updateMetadata: false });
  return doc.getPageCount();
}

/** A new PDF with only pages from..to (clamped to the document). */
export async function slicePdf(buffer, from, to) {
  const src = await PDFDocument.load(buffer, { ignoreEncryption: true, updateMetadata: false });
  const total = src.getPageCount();
  const start = Math.max(1, Math.min(from, total));
  const end = Math.max(start, Math.min(to, total));
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, Array.from({ length: end - start + 1 }, (_, i) => start - 1 + i));
  for (const p of pages) out.addPage(p);
  return { buffer: Buffer.from(await out.save()), from: start, to: end, total };
}
