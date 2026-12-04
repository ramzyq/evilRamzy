/**
 * Fetch a PDF that search turned up, so it can be sent as a WhatsApp
 * document instead of just a link. Only real PDFs under a size limit, only
 * from hosts that pass the piracy blocklist (checked by the caller and again
 * after redirects here).
 */
import { config } from './config.js';
import { logger } from './logger.js';
import { isBlockedUrl } from './brain.js';

const maxBytes = () => config.maxPdfMb * 1024 * 1024;
const TIMEOUT_MS = 120_000; // big textbooks on slow links

export function looksLikePdf(url) {
  try {
    return /\.pdf$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

export function fileNameFor(url, fallback = 'document.pdf') {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    const clean = last.replace(/[^\w.\- ()]+/g, '_').slice(0, 100);
    return /\.pdf$/i.test(clean) ? clean : fallback;
  } catch {
    return fallback;
  }
}

/** Returns { buffer, fileName } or null. Never throws. */
export async function fetchPdf(url) {
  if (isBlockedUrl(url)) return null;
  try {
    const resp = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!resp.ok || isBlockedUrl(resp.url)) return null;
    const type = resp.headers.get('content-type') ?? '';
    if (!/application\/pdf/i.test(type)) return null;
    const declared = Number(resp.headers.get('content-length') ?? 0);
    if (declared > maxBytes()) return null;

    const chunks = [];
    let size = 0;
    for await (const chunk of resp.body) {
      size += chunk.length;
      if (size > maxBytes()) return null;
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') return null;
    return { buffer, fileName: fileNameFor(resp.url || url) };
  } catch (err) {
    logger.debug({ err: err.message }, 'pdf fetch failed');
    return null;
  }
}
