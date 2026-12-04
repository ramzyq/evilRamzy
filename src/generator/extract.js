/**
 * Turn a file someone sent into something the model can read:
 *   - PDF and images: passed through as-is (Gemini reads them natively,
 *     including scanned slides and handwriting)
 *   - .pptx / .docx: text pulled out of the Office XML, slide by slide
 *   - .txt / .md / .csv etc.: the text itself
 * Returns { parts: [...Gemini parts], label } or { error }.
 */
import JSZip from 'jszip';

export const MAX_INLINE_BYTES = 15 * 1024 * 1024; // Gemini's inline request limit is ~20 MB
const MAX_TEXT_CHARS = 200_000;

const MIME = {
  pdf: 'application/pdf',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

/** Text of one Office XML part: <*:t> runs, one line per paragraph. */
function xmlText(xml, paraTag, textTag) {
  const paras = xml.split(new RegExp(`</${paraTag}>`));
  const textRe = new RegExp(`<${textTag}(?:\\s[^>]*)?>([^<]*)</${textTag}>`, 'g');
  return paras
    .map((p) => [...p.matchAll(textRe)].map((m) => decodeXml(m[1])).join(''))
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

export async function pptxText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const slideNo = (name) => Number(name.match(/slide(\d+)\.xml$/)?.[1] ?? 0);
  const slides = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => slideNo(a) - slideNo(b));
  const out = [];
  for (const name of slides) {
    const text = xmlText(await zip.file(name).async('string'), 'a:p', 'a:t');
    const notesFile = zip.file(`ppt/notesSlides/notesSlide${slideNo(name)}.xml`);
    // Notes pages carry a slide-number placeholder; a bare number isn't a note.
    const rawNotes = notesFile ? xmlText(await notesFile.async('string'), 'a:p', 'a:t') : '';
    const notes = rawNotes.split('\n').filter((l) => !/^\d+$/.test(l.trim())).join('\n');
    out.push(`--- slide ${slideNo(name)} ---\n${text}${notes ? `\n(speaker notes: ${notes})` : ''}`);
  }
  return out.join('\n\n');
}

export async function docxText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const doc = zip.file('word/document.xml');
  if (!doc) return '';
  return xmlText(await doc.async('string'), 'w:p', 'w:t');
}

function typeOf({ mimetype = '', fileName = '', buffer }) {
  const name = fileName.toLowerCase();
  // The bytes are the most reliable signal: Drive and other hosts often send
  // a generic "application/octet-stream", and names get suffixes.
  if (buffer?.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (mimetype === MIME.pdf || name.endsWith('.pdf')) return 'pdf';
  if (mimetype === MIME.pptx || name.endsWith('.pptx')) return 'pptx';
  if (mimetype === MIME.docx || name.endsWith('.docx')) return 'docx';
  if (mimetype.startsWith('image/')) return 'image';
  if (mimetype.startsWith('text/') || /\.(txt|md|csv|json|tex|html?)$/.test(name)) return 'text';
  if (/\.(ppt|doc)$/.test(name) || /ms-powerpoint|msword/.test(mimetype)) return 'legacy';
  return 'unknown';
}

export async function extractSource(file) {
  const kind = typeOf(file);
  const label = file.label || file.fileName || kind; // label: e.g. "book.pdf, chapters 1-2"
  try {
    switch (kind) {
      case 'pdf':
      case 'image':
        if (file.buffer.length > MAX_INLINE_BYTES) return { error: 'too_big' };
        return {
          label,
          parts: [{ inlineData: { mimeType: kind === 'pdf' ? MIME.pdf : file.mimetype, data: file.buffer.toString('base64') } }],
        };
      case 'pptx':
      case 'docx':
      case 'text': {
        const text = kind === 'pptx' ? await pptxText(file.buffer) : kind === 'docx' ? await docxText(file.buffer) : file.buffer.toString('utf8');
        if (!text.trim()) return { error: 'empty' };
        return { label, parts: [{ text: `source document "${label}":\n${text.slice(0, MAX_TEXT_CHARS)}` }] };
      }
      case 'legacy':
        return { error: 'legacy' }; // old .ppt/.doc binary formats
      default:
        return { error: 'unsupported' };
    }
  } catch {
    return { error: 'unreadable' };
  }
}
