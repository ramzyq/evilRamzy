/**
 * What the bot remembers, per chat, saved to $DATA_DIR/memory.json so a
 * restart never wipes context:
 *   - transcript: the last MEMORY_LINES lines of conversation, at most
 *     MEMORY_HOURS old (defaults: 15 lines, 6 hours)
 *   - lore: long-lived inside jokes, nicknames, running bits and facts people
 *     shared, written by the model itself ([[remember: ...]]) or by !remember
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { logger } from './logger.js';
import { truncate } from './util.js';

const TRANSCRIPT_MAX = config.memoryLines;
const TRANSCRIPT_TTL_MS = config.memoryHours * 60 * 60 * 1000;
const LINE_MAX_CHARS = 400;
const LORE_MAX = 80;
const LORE_MAX_CHARS = 220;
const FILE = path.join(config.dataDir, 'memory.json');

function load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn({ err: err.message }, 'memory file unreadable, starting fresh');
    return { chats: {} };
  }
}

const db = load();
let saveTimer = null;

/**
 * Apply the current retention rules to what's already on disk: trim every
 * transcript to the window, and drop DM conversations entirely while DMs are
 * off. Runs once at startup, so shrinking the window takes effect at once.
 */
export function enforceRetention(now = Date.now()) {
  let changed = false;
  for (const [jid, c] of Object.entries(db.chats)) {
    if (!jid.endsWith('@g.us') && !config.dmEnabled) {
      delete db.chats[jid];
      changed = true;
      continue;
    }
    const kept = c.transcript.filter((l) => now - l.at < TRANSCRIPT_TTL_MS).slice(-TRANSCRIPT_MAX);
    if (kept.length !== c.transcript.length) {
      c.transcript = kept;
      changed = true;
    }
  }
  if (changed) flush();
  return changed;
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flush();
  }, 2000);
  saveTimer.unref?.();
}

export function flush() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(db));
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    logger.error({ err: err.message }, 'could not save memory');
  }
}

function chat(jid) {
  db.chats[jid] ??= { transcript: [], lore: [] };
  return db.chats[jid];
}

// --- Transcript -------------------------------------------------------------

export function remember(chatJid, who, text, ids = [], id = '', jid = '') {
  if (!text) return;
  const c = chat(chatJid);
  const now = Date.now();
  c.transcript = c.transcript.filter((l) => now - l.at < TRANSCRIPT_TTL_MS);
  c.transcript.push({ who, ids, text: truncate(String(text).replace(/\s+/g, ' '), LINE_MAX_CHARS), at: now, ...(id ? { id } : {}), ...(jid ? { jid } : {}) });
  c.transcript = c.transcript.slice(-TRANSCRIPT_MAX);
  scheduleSave();
}

/**
 * Someone edited a message: put the new text in place of the old line.
 * Returns the old text, or null when that message isn't in memory.
 */
export function editLine(chatJid, id, text) {
  const line = (db.chats[chatJid]?.transcript ?? []).find((l) => l.id && l.id === id);
  if (!line) return null;
  const old = line.text;
  line.text = truncate(String(text).replace(/\s+/g, ' '), LINE_MAX_CHARS);
  scheduleSave();
  return old;
}

/** Every line except the newest (which is restated as the message to answer). */
export function transcriptLines(chatJid) {
  return (db.chats[chatJid]?.transcript ?? []).slice(0, -1);
}

export function recentLinesBy(chatJid, ids, limit = 6) {
  return (db.chats[chatJid]?.transcript ?? [])
    .filter((l) => l.ids.some((d) => ids.includes(d)))
    .slice(-limit)
    .map((l) => `- "${l.text}"`)
    .join('\n');
}

/**
 * Recent lines (texts only) from these people, newest last, no older than
 * `withinMs`: for "back to this question"-style follow-ups.
 */
export function recentTextsBy(chatJid, ids, { limit = 4, withinMs = 15 * 60_000, now = Date.now() } = {}) {
  return (db.chats[chatJid]?.transcript ?? [])
    .filter((l) => l.ids.some((d) => ids.includes(d)) && now - (l.at ?? 0) <= withinMs)
    .slice(-limit)
    .map((l) => l.text);
}

/** People in this chat's recent memory: [{ name, jid }], newest name per person. */
export function peopleIn(chatJid) {
  const byJid = new Map();
  for (const l of db.chats[chatJid]?.transcript ?? []) {
    if (l.jid && l.who && l.who !== 'You') byJid.set(l.jid, l.who);
  }
  return [...byJid].map(([jid, name]) => ({ name, jid }));
}

export function nameFor(chatJid, digits) {
  const lines = db.chats[chatJid]?.transcript ?? [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].ids.includes(digits)) return lines[i].who;
  }
  return '';
}

// --- Lore (inside jokes) ----------------------------------------------------

const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Add a lore entry; near-duplicates are skipped. Returns true if added. */
export function addLore(chatJid, text, { pinned = false } = {}) {
  const clean = truncate(String(text ?? '').replace(/\s+/g, ' ').trim(), LORE_MAX_CHARS);
  if (clean.length < 4) return false;
  const c = chat(chatJid);
  const key = norm(clean);
  if (c.lore.some((l) => norm(l.text) === key || norm(l.text).includes(key) || key.includes(norm(l.text)))) {
    return false;
  }
  c.lore.push({ text: clean, at: Date.now(), pinned });
  // Over the cap: drop the oldest unpinned entry.
  while (c.lore.length > LORE_MAX) {
    const idx = c.lore.findIndex((l) => !l.pinned);
    if (idx === -1) break;
    c.lore.splice(idx, 1);
  }
  scheduleSave();
  return true;
}

// --- Lessons: corrections the bot learned, used in every chat ----------------

const LESSONS_MAX = 60;
const LESSON_MAX_CHARS = 240;

/**
 * Save a correction ("yɛnni hwee kraa, not yɛnni pa ara"). Lessons apply in
 * every chat, newest kept when over the cap. False when it's a repeat.
 */
export function addLesson(text, by = '') {
  const clean = truncate(String(text ?? '').replace(/\s+/g, ' ').trim(), LESSON_MAX_CHARS);
  if (clean.length < 6) return false;
  db.lessons ??= [];
  const key = norm(clean);
  if (db.lessons.some((l) => norm(l.text) === key || norm(l.text).includes(key) || key.includes(norm(l.text)))) return false;
  db.lessons.push({ text: clean, by: String(by).slice(0, 60), at: Date.now() });
  db.lessons = db.lessons.slice(-LESSONS_MAX);
  scheduleSave();
  return true;
}

export const lessonsList = () => (db.lessons ?? []).map((l) => l.text);

/** Remove lesson n (1-based, as !lessons numbers them). Returns its text or null. */
export function removeLesson(n) {
  const list = db.lessons ?? [];
  if (!Number.isInteger(n) || n < 1 || n > list.length) return null;
  const [gone] = list.splice(n - 1, 1);
  scheduleSave();
  return gone.text;
}

export function loreFor(chatJid) {
  return (db.chats[chatJid]?.lore ?? []).map((l) => l.text);
}

/** Remove by 1-based index. Returns the removed text or ''. */
export function forgetLore(chatJid, index) {
  const lore = db.chats[chatJid]?.lore ?? [];
  if (!(index >= 1 && index <= lore.length)) return '';
  const [removed] = lore.splice(index - 1, 1);
  scheduleSave();
  return removed.text;
}
