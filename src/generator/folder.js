/**
 * Google Drive folder links for !generate: list the files in a public
 * folder (and its subfolders, one level down), pick the ones the request
 * is about ("weeks 1-5", "lectures 2 to 4"), download each and turn them
 * into one combined source.
 *
 * Public folders are listed through Drive's embedded folder view, which
 * needs no sign-in or API key. Only folders shared as "anyone with the
 * link" can be read.
 */
import { assertPublic, fetchLinkedSource } from './fetchSource.js';
import { extractSource, MAX_INLINE_BYTES } from './extract.js';
import { logger } from '../logger.js';

export const MAX_FOLDER_FILES = 15;
const LIST_TIMEOUT_MS = 30_000;
const UA = { 'user-agent': 'Mozilla/5.0 (evilRamzy study bot)' };

/** The folder id in a drive.google.com/drive/folders/<id> link, or null. */
export function folderIdOf(link) {
  try {
    const u = new URL(link);
    if (u.hostname.toLowerCase() !== 'drive.google.com') return null;
    return u.pathname.match(/\/folders\/([\w-]+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}

const decode = (s) => s
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

/** Entries in an embedded folder view page: [{ id, name, url, folder }]. */
export function parseFolderPage(html) {
  const entries = [];
  const blocks = String(html).split('<div class="flip-entry" ').slice(1);
  for (const block of blocks) {
    const href = block.match(/<a href="([^"]+)"/)?.[1];
    const name = block.match(/class="flip-entry-title">([^<]*)</)?.[1];
    if (!href || !name) continue;
    const url = decode(href);
    const folder = /\/drive\/(?:u\/\d+\/)?folders\//.test(url);
    const id = url.match(/\/(?:folders|file\/d|document\/d|presentation\/d|spreadsheets\/d)\/([\w-]+)/)?.[1];
    if (id) entries.push({ id, name: decode(name).trim(), url, folder });
  }
  return entries;
}

async function listOne(id) {
  const url = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(id)}`;
  await assertPublic(url);
  const resp = await fetch(url, { headers: UA, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  if (resp.status === 401 || resp.status === 403 || resp.status === 404) return null;
  if (!resp.ok) throw new Error(`folder list ${resp.status}`);
  return parseFolderPage(await resp.text());
}

/** Natural order: "Lecture 2" before "Lecture 10". */
const natural = (a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' });

/**
 * Every file in the folder, with subfolders opened one level down:
 * [{ id, name, url, path }] or null when the folder isn't public.
 */
export async function listDriveFolder(folderId) {
  const top = await listOne(folderId);
  if (!top) return null;
  const files = top.filter((e) => !e.folder).map((e) => ({ ...e, path: e.name }));
  for (const sub of top.filter((e) => e.folder).slice(0, 30)) {
    const inner = await listOne(sub.id).catch(() => null);
    for (const e of inner ?? []) if (!e.folder) files.push({ ...e, path: `${sub.name}/${e.name}` });
  }
  return files.sort(natural);
}

/**
 * Which numbered unit the request is about: "weeks 1-5", "lecture 3",
 * "lectures 2 to 4", "topics 1, 2 and 3" -> { word, from, to } or null.
 */
export function requestedUnits(text) {
  const t = String(text ?? '').toLowerCase();
  const m = t.match(/\b(weeks?|wks?|lectures?|lec|topics?|units?|modules?|sessions?)\s*(\d{1,2}(?:\s*(?:-|–|to|through|till|until|,|and|&)\s*(?:weeks?|wks?|lectures?|lec)?\s*\d{1,2})*)/);
  if (!m) return null;
  const kind = m[1].replace(/s$/, '').replace(/^wk$/, 'week').replace(/^lec$/, 'lecture');
  const nums = m[2].match(/\d{1,2}/g).map(Number);
  const a = Math.min(...nums);
  const b = Math.max(...nums);
  return { word: kind, from: Math.min(a, b), to: Math.max(a, b) };
}

/** The unit number a file or its folder is named with ("Week 3", "Lec_04", "L5"), or null. */
export function unitNumberOf(path, word) {
  const words = {
    week: '(?:week|wk|w)',
    lecture: '(?:lecture|lec|l)',
    topic: '(?:topic|t)',
    unit: '(?:unit|u)',
    module: '(?:module|mod|m)',
    session: '(?:session|s)',
  }[word] ?? word;
  const m = String(path).toLowerCase().match(new RegExp(`(?:^|[^a-z])${words}[\\s_.-]*0*(\\d{1,2})(?!\\d)`));
  return m ? Number(m[1]) : null;
}

/**
 * Keep the files the request names. A request for weeks 1-5 keeps files
 * named week 1..5 (or, if nothing is named by week, lecture 1..5).
 * Returns { files, picked } where picked says whether filtering happened.
 */
export function pickFiles(files, ask) {
  const want = requestedUnits(ask);
  if (!want) return { files, picked: false };
  const tries = [want.word, ...(want.word === 'week' ? ['lecture'] : want.word === 'lecture' ? ['week'] : [])];
  for (const word of tries) {
    const numbered = files.filter((f) => unitNumberOf(f.path, word) !== null);
    if (!numbered.length) continue;
    const kept = numbered.filter((f) => {
      const n = unitNumberOf(f.path, word);
      return n >= want.from && n <= want.to;
    });
    if (kept.length) return { files: kept, picked: true, want };
  }
  return { files, picked: false, want };
}

/**
 * Download and read every file in a Drive folder (the ones the request is
 * about). Returns { parts, label, used, skipped, picked } or { error }.
 */
export async function folderSource(link, ask, maxBytes) {
  const id = folderIdOf(link);
  if (!id) return { error: 'bad_link' };
  let all;
  try {
    all = await listDriveFolder(id);
  } catch (err) {
    logger.warn({ err: err.message }, 'drive folder list failed');
    return { error: 'link_download' };
  }
  if (!all) return { error: 'not_public' };
  if (!all.length) return { error: 'empty_folder' };

  const { files, picked, want } = pickFiles(all, ask);
  const parts = [];
  const used = [];
  const skipped = [];
  let inlineBytes = 0;
  for (const f of files) {
    if (used.length >= MAX_FOLDER_FILES) {
      skipped.push({ name: f.path, why: 'too many files' });
      continue;
    }
    const file = await fetchLinkedSource(f.url, maxBytes);
    if (file.error) {
      skipped.push({ name: f.path, why: file.error === 'too_big' ? 'too big' : "couldn't download" });
      continue;
    }
    const src = await extractSource({ ...file, fileName: file.fileName || f.name, label: f.path });
    if (src.error) {
      skipped.push({ name: f.path, why: src.error === 'legacy' ? 'old .ppt/.doc format' : "can't read that type" });
      continue;
    }
    const size = src.parts.reduce((n, p) => n + (p.inlineData ? Buffer.byteLength(p.inlineData.data, 'base64') : (p.text?.length ?? 0)), 0);
    if (inlineBytes + size > MAX_INLINE_BYTES) {
      skipped.push({ name: f.path, why: 'over the size limit for one go' });
      continue;
    }
    inlineBytes += size;
    parts.push({ text: `--- file ${used.length + 1}: "${f.path}" ---` }, ...src.parts);
    used.push(f.path);
  }
  logger.info({ listed: all.length, picked, used: used.length, skipped: skipped.length }, 'drive folder read');
  if (!used.length) return { error: skipped.length ? 'folder_unreadable' : 'empty_folder', skipped };
  const label = used.length === 1 ? used[0] : `${used.length} files in the folder`;
  return { parts, label, used, skipped, picked, want };
}
