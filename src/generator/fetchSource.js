/**
 * Fetch a source document from a link in a !generate request:
 *   - Google Drive file links (drive.google.com/file/d/<id>/..., open?id=)
 *   - Google Docs / Slides links (exported as PDF)
 *   - direct links to PDF / DOCX / PPTX / text files
 * Only public internet addresses are fetched: anything resolving to this
 * machine or a private network is refused (checked on every redirect), so a
 * link can't be used to poke at the laptop or the local network.
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import { isBlockedUrl } from '../brain.js';
import { logger } from '../logger.js';

const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 60_000;
const UA = { 'user-agent': 'Mozilla/5.0 (evilRamzy study bot)' };

/** The first http(s) link in a message, without trailing punctuation. */
export function findLink(text) {
  const m = String(text ?? '').match(/https?:\/\/[^\s<>"']+/i);
  return m ? m[0].replace(/[),.;!?]+$/, '') : null;
}

/** Rewrite share links into direct-download links where we know how. */
export function toDownloadUrl(link) {
  let u;
  try {
    u = new URL(link);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (host === 'drive.google.com') {
    if (u.pathname.includes('/folders/')) return { folder: true };
    const id = u.pathname.match(/\/file\/d\/([\w-]+)/)?.[1] ?? u.searchParams.get('id');
    return id ? { url: `https://drive.google.com/uc?export=download&id=${id}` } : null;
  }
  if (host === 'docs.google.com') {
    const m = u.pathname.match(/\/(document|presentation|spreadsheets)\/d\/([\w-]+)/);
    if (m) {
      const kind = { document: 'document', presentation: 'presentation', spreadsheets: 'spreadsheets' }[m[1]];
      return { url: `https://docs.google.com/${kind}/d/${m[2]}/export?format=pdf` };
    }
  }
  return { url: u.toString() };
}

/** Is this IP on a private, loopback, link-local or otherwise non-public range? */
export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}

export async function assertPublic(url) {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw Object.assign(new Error('bad protocol'), { code: 'bad_link' });
  if (isBlockedUrl(url)) throw Object.assign(new Error('blocked host'), { code: 'blocked' });
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) {
    throw Object.assign(new Error('private address'), { code: 'bad_link' });
  }
}

function fileNameFrom(resp, url) {
  const cd = resp.headers.get('content-disposition') ?? '';
  const star = cd.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const plain = cd.match(/filename="?([^";]+)"?/i)?.[1];
  const name = star ? decodeURIComponent(star) : plain;
  if (name) return name;
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || 'document');
  } catch {
    return 'document';
  }
}

/**
 * Download a link's document. Returns { buffer, mimetype, fileName } or
 * { error: 'bad_link' | 'folder' | 'not_public' | 'blocked' | 'too_big' | 'download' }.
 */
export async function fetchLinkedSource(link, maxBytes) {
  const target = toDownloadUrl(link);
  if (!target) return { error: 'bad_link' };
  if (target.folder) return { error: 'folder' };

  let url = target.url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      await assertPublic(url);
      const resp = await fetch(url, { headers: UA, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
        url = new URL(resp.headers.get('location'), url).toString();
        continue;
      }
      if (resp.status === 401 || resp.status === 403 || resp.status === 404) return { error: 'not_public' };
      if (!resp.ok) return { error: 'download' };

      const mimetype = (resp.headers.get('content-type') ?? '').split(';')[0].trim();
      // Google serves a sign-in or "can't scan for viruses" HTML page instead
      // of the file when it isn't shared publicly (or is very large).
      if (mimetype === 'text/html') return { error: 'not_public' };
      if (Number(resp.headers.get('content-length') ?? 0) > maxBytes) return { error: 'too_big' };

      const chunks = [];
      let size = 0;
      for await (const chunk of resp.body) {
        size += chunk.length;
        if (size > maxBytes) return { error: 'too_big' };
        chunks.push(chunk);
      }
      return { buffer: Buffer.concat(chunks), mimetype, fileName: fileNameFrom(resp, url) };
    }
    return { error: 'download' };
  } catch (err) {
    if (err.code === 'bad_link' || err.code === 'blocked') return { error: err.code };
    logger.warn({ err: err.message }, 'linked source download failed');
    return { error: 'download' };
  }
}
