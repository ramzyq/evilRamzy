/**
 * What the bot remembers, per chat, saved to $DATA_DIR/memory.json so a
 * restart never wipes context:
 *   - transcript: the last few dozen lines of conversation (48h)
 *   - lore: long-lived inside jokes, nicknames, running bits and facts people
 *     shared, written by the model itself ([[remember: ...]]) or by !remember
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { logger } from './logger.js';
import { truncate } from './util.js';

const TRANSCRIPT_MAX = 40;
const TRANSCRIPT_TTL_MS = 48 * 60 * 60 * 1000;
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

export function remember(chatJid, who, text, ids = []) {
  if (!text) return;
  const c = chat(chatJid);
  const now = Date.now();
  c.transcript = c.transcript.filter((l) => now - l.at < TRANSCRIPT_TTL_MS);
  c.transcript.push({ who, ids, text: truncate(String(text).replace(/\s+/g, ' '), LINE_MAX_CHARS), at: now });
  c.transcript = c.transcript.slice(-TRANSCRIPT_MAX);
  scheduleSave();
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
