/**
 * The group file library: every document posted in a group (slides, PDFs,
 * past questions, notes) is kept on this laptop so anyone can find it again
 * later with !files <words> or by asking "anyone get the dcit 201 slides?".
 *
 * Files live in data/library/<group>/, the index in data/library.json. Only
 * documents are kept (not photos, voice notes or videos), each up to
 * LIBRARY_MAX_FILE_MB, all groups together up to LIBRARY_MB: past that the
 * oldest files go first. Reposts of the same file are stored once.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { logger } from './logger.js';

const indexFile = () => path.join(config.dataDir, 'library.json');
const filesRoot = () => path.join(config.dataDir, 'library');

// Things nobody should be handed from a group chat.
const BLOCKED_EXT = /\.(exe|msi|bat|cmd|com|scr|vbs|js|jse|wsf|ps1|apk|xapk|jar|dll|lnk|reg|hta|sh)$/i;

let index = null; // { groups: { jid: { nextId, files: [entry] } } }

function load() {
  if (index) return index;
  try {
    index = JSON.parse(fs.readFileSync(indexFile(), 'utf8'));
    index.groups ??= {};
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn({ err: err.message }, 'library index unreadable, starting fresh');
    index = { groups: {} };
  }
  return index;
}

function save() {
  try {
    fs.mkdirSync(path.dirname(indexFile()), { recursive: true });
    const tmp = `${indexFile()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(index, null, 1));
    fs.renameSync(tmp, indexFile());
  } catch (err) {
    logger.error({ err: err.message }, 'could not save library index');
  }
}

function groupOf(jid) {
  const idx = load();
  idx.groups[jid] ??= { nextId: 1, files: [] };
  return idx.groups[jid];
}

const groupDir = (jid) => path.join(filesRoot(), crypto.createHash('sha1').update(jid).digest('hex').slice(0, 12));

// --- Words ----------------------------------------------------------------

// "DCIT 201", "dcit-201", "UGRC110" -> "dcit201"
const COURSE_CODE = /\b([a-z]{3,5})[\s\-_]?(\d{3})\b/gi;

export function courseCodes(text) {
  const out = new Set();
  for (const m of String(text ?? '').matchAll(COURSE_CODE)) out.add(`${m[1]}${m[2]}`.toLowerCase());
  return [...out];
}

const STOP = new Set(`a an the of for on in to and or with by from at is are be it its this that these those any anyone anybody
someone somebody who get got have has had get abeg pls please plz biko send sent drop share bring give gimme me us we i you u my our
your their them dey de dem make i'm im can could would should will do does did don't wey e na sef chale chaley charlie oo o ooh eii
herh paa kraa evilramzy file files pdf pdfs doc docx document documents copy soft softcopy version link`.split(/\s+/));

// Words that say what kind of file, matched loosely against the name and type.
const KINDS = {
  slides: /\b(slides?|ppts?x?|powerpoints?|lectures?|lec)\b/i,
  pq: /\b(pq|pqs|pasco|past ?q(uestions?)?|past ?papers?|exams?|quiz(zes)?|mid ?sems?|interim)\b/i,
  notes: /\b(notes?|handouts?|summary|summaries)\b/i,
  outline: /\b(course ?outline|outline|syllabus)\b/i,
  timetable: /\b(time ?table|schedule)\b/i,
  assignment: /\b(assignments?|homework|tutorials?|tut)\b/i,
};

function kindsOf(text) {
  return Object.entries(KINDS).filter(([, re]) => re.test(text)).map(([k]) => k);
}

/** Search terms: course codes, years and plain words, minus filler. */
export function terms(text) {
  const t = String(text ?? '').toLowerCase().replace(/@\d+/g, ' ');
  const codes = courseCodes(t);
  const rest = t.replace(COURSE_CODE, ' ');
  const words = (rest.match(/[a-z0-9+#]+/g) ?? [])
    .filter((w) => !STOP.has(w) && (w.length > 2 || /^\d+$/.test(w)))
    .filter((w) => !Object.values(KINDS).some((re) => re.test(w)));
  return { codes, words: [...new Set(words)], kinds: kindsOf(t) };
}

function haystack(f) {
  return `${f.name} ${f.caption ?? ''} ${f.context ?? ''}`.toLowerCase();
}

/** Score one file against search terms (0 = no match). */
function score(f, q) {
  const hay = haystack(f);
  const hayCodes = new Set(f.codes ?? []);
  let s = 0;
  let codeHit = false;
  for (const c of q.codes) {
    if (hayCodes.has(c)) {
      s += 10;
      codeHit = true;
    } else if (hayCodes.size) s -= 6; // a different course's file
  }
  if (q.codes.length && !codeHit) return 0;
  let wordHits = 0;
  for (const w of q.words) {
    if (new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(hay)) {
      s += /^\d{4}$/.test(w) ? 4 : 3;
      wordHits += 1;
    }
  }
  const fileKinds = new Set([...kindsOf(hay), ...(/presentation|powerpoint/i.test(f.mimetype ?? '') ? ['slides'] : [])]);
  for (const k of q.kinds) if (fileKinds.has(k)) s += 2;
  if (!codeHit && !wordHits) return 0;
  return s;
}

// --- Saving -----------------------------------------------------------------

/**
 * Should this message's document be kept? Returns the documentMessage or null.
 */
export function libraryDocument(message) {
  const doc = message?.documentMessage ?? message?.documentWithCaptionMessage?.message?.documentMessage;
  if (!doc) return null;
  const name = doc.fileName || doc.title || '';
  if (BLOCKED_EXT.test(name)) return null;
  if (Number(doc.fileLength ?? 0) > config.libraryMaxFileMb * 1024 * 1024) return null;
  return doc;
}

/**
 * Keep a downloaded document. `context` is what the sender said just before
 * (often "dcit 201 slides 👇" followed by the files). Returns the entry, or
 * null when it was a repeat or couldn't be stored.
 */
export function addFile({ chatJid, buffer, fileName, mimetype = '', caption = '', context = '', by = '', byIds = [], at = Date.now() }) {
  if (!buffer?.length) return null;
  const g = groupOf(chatJid);
  const sha = crypto.createHash('sha256').update(buffer).digest('hex');
  const dup = g.files.find((f) => f.sha === sha);
  if (dup) {
    // Same file again: keep any new words people used for it.
    const more = [caption, context].filter((x) => x && !haystack(dup).includes(x.toLowerCase())).join(' ');
    if (more) {
      dup.context = `${dup.context ?? ''} ${more}`.trim().slice(0, 400);
      dup.codes = [...new Set([...(dup.codes ?? []), ...courseCodes(more)])];
      save();
    }
    return null;
  }
  const id = g.nextId;
  const safe = String(fileName || 'file').replace(/[^\w.\- ()]+/g, '_').slice(0, 120) || 'file';
  const dir = groupDir(chatJid);
  const file = path.join(dir, `${id}-${safe}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, buffer);
  } catch (err) {
    logger.error({ err: err.message }, 'could not store library file');
    return null;
  }
  const entry = {
    id,
    name: String(fileName || safe).slice(0, 160),
    caption: String(caption ?? '').slice(0, 300),
    context: String(context ?? '').slice(0, 300),
    codes: courseCodes(`${fileName} ${caption} ${context}`),
    mimetype,
    bytes: buffer.length,
    sha,
    file: path.relative(config.dataDir, file),
    by,
    byIds,
    at,
  };
  g.nextId += 1;
  g.files.push(entry);
  prune();
  save();
  logger.info({ chatJid, id, name: entry.name, codes: entry.codes }, 'file added to library');
  return entry;
}

/** Drop the oldest files (across all groups) until under LIBRARY_MB. */
function prune() {
  const idx = load();
  const all = Object.entries(idx.groups).flatMap(([jid, g]) => g.files.map((f) => ({ jid, f })));
  let total = all.reduce((n, x) => n + (x.f.bytes ?? 0), 0);
  const cap = config.libraryMb * 1024 * 1024;
  if (total <= cap) return;
  all.sort((a, b) => a.f.at - b.f.at);
  for (const { jid, f } of all) {
    if (total <= cap) break;
    removeEntry(jid, f.id);
    total -= f.bytes ?? 0;
  }
}

function removeEntry(jid, id) {
  const g = groupOf(jid);
  const f = g.files.find((x) => x.id === id);
  if (!f) return null;
  g.files = g.files.filter((x) => x.id !== id);
  try {
    fs.rmSync(path.join(config.dataDir, f.file), { force: true });
  } catch (err) {
    logger.warn({ err: err.message }, 'could not delete library file');
  }
  return f;
}

// --- Finding ----------------------------------------------------------------

/** Best matches first: [{ ...entry, score }]. Newest first on ties. */
export function search(chatJid, query, max = 8) {
  const q = terms(query);
  if (!q.codes.length && !q.words.length) return [];
  return groupOf(chatJid).files
    .map((f) => ({ ...f, score: score(f, q) }))
    .filter((f) => f.score > 0)
    .sort((a, b) => b.score - a.score || b.at - a.at)
    .slice(0, max);
}

export function recent(chatJid, max = 10) {
  return [...groupOf(chatJid).files].sort((a, b) => b.at - a.at).slice(0, max);
}

export const fileCount = (chatJid) => groupOf(chatJid).files.length;

export function getFile(chatJid, id) {
  const f = groupOf(chatJid).files.find((x) => x.id === Number(id));
  if (!f) return null;
  try {
    return { entry: f, buffer: fs.readFileSync(path.join(config.dataDir, f.file)) };
  } catch {
    // The file went missing from disk: forget it.
    removeEntry(chatJid, f.id);
    save();
    return null;
  }
}

/** Delete one; only whoever posted it or an admin. 'gone' | 'not_yours' | 'ok'. */
export function deleteFile(chatJid, id, senderIds, isAdmin) {
  const f = groupOf(chatJid).files.find((x) => x.id === Number(id));
  if (!f) return 'gone';
  if (!isAdmin && !senderIds.some((d) => (f.byIds ?? []).includes(d))) return 'not_yours';
  removeEntry(chatJid, f.id);
  save();
  return 'ok';
}

const size = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}mb` : `${Math.max(1, Math.round(bytes / 1024))}kb`);

export function ago(at, now = Date.now()) {
  const days = Math.floor((now - at) / 86400000);
  if (days < 1) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days}d ago`;
  return new Date(at).toISOString().slice(0, 10);
}

/** "12. DCIT201 Lecture 3.pptx (2.1mb, kofi, 3d ago)" */
export function line(f) {
  return `${f.id}. ${f.name} (${size(f.bytes ?? 0)}${f.by ? `, ${f.by}` : ''}, ${ago(f.at)})`;
}

// --- Asking for a file in chat ------------------------------------------------

const FILE_WORDS = /\b(slides?|ppts?x?|powerpoints?|pdfs?|notes?|handouts?|pq|pqs|pasco|past ?q(uestions?)?|past ?papers?|course ?outline|outline|syllabus|time ?table|assignments?|materials?|docs?|documents?|files?|lecture ?\d*|tutorial ?sheets?)\b/i;
// Asking to be given the file, not asking about what's in it.
const ASKING = /\b(any(one|body) (get|has|have|got)|who (get|has|have|got|go fit)|some(one|body) (send|drop|share|get|has|have)|(you|u|una|y'?all) (get|have|got)|do (you|u) have|have (you|u) got|abeg|pls|please|plz|send|drop|share|resend|re-send|forward|post|upload|need (the|that|dis|this|those|these)|where (is|are|can i get|i fit get|dey)|bring)\b/i;

/** A message asking for a file that might be in the library. */
export function asksForFile(text) {
  const t = String(text ?? '');
  return FILE_WORDS.test(t) && ASKING.test(t);
}

/**
 * Library matches good enough to answer a chat request with, or []. A course
 * code match, or two or more words, counts as good enough.
 */
export function confidentMatches(chatJid, text) {
  const q = terms(text);
  return search(chatJid, text, 5).filter((f) => f.score >= (q.codes.length ? 10 : 6));
}

export function _resetLibrary() {
  index = null;
}
