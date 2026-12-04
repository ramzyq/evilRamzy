/**
 * The bot's sticker stash, built from stickers people send (in groups, and
 * ones admins DM it on purpose). Each sticker is saved once (by its WhatsApp
 * file hash), described by the model in a background queue, and offered to
 * the model as a short menu so it can reply with one.
 *
 *   $DATA_DIR/stickers/<id>.webp
 *   $DATA_DIR/stickers/index.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { logger } from './logger.js';

const DIR = path.join(config.dataDir, 'stickers');
const INDEX = path.join(DIR, 'index.json');
const MAX_STICKERS = 400;
const MAX_BYTES = 1024 * 1024;
const MENU_SIZE = 25;
const DESCRIBE_EVERY_MS = 20_000; // gentle on the free-tier rate limit
const DESCRIBE_PER_DAY = 150;
const MAX_DESCRIBE_FAILS = 2;

function load() {
  try {
    return JSON.parse(fs.readFileSync(INDEX, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn({ err: err.message }, 'sticker index unreadable, starting fresh');
    return { next: 1, items: [] };
  }
}

const db = load();
let describedToday = { day: '', count: 0 };

function save() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(`${INDEX}.tmp`, JSON.stringify(db, null, 1));
    fs.renameSync(`${INDEX}.tmp`, INDEX);
  } catch (err) {
    logger.error({ err: err.message }, 'could not save sticker index');
  }
}

const fileOf = (item) => path.join(DIR, `${item.id}.webp`);

function evictIfFull() {
  while (db.items.length > MAX_STICKERS) {
    // Least-used sticker that wasn't hand-picked by an admin goes first.
    const candidates = db.items.filter((s) => !s.fromAdmin);
    if (!candidates.length) break;
    const victim = [...candidates].sort((a, b) => a.uses - b.uses || a.addedAt - b.addedAt)[0];
    db.items = db.items.filter((s) => s !== victim);
    fs.rm(fileOf(victim), { force: true }, () => {});
  }
}

/**
 * Save a sticker if it's new. `sha` is WhatsApp's file hash (stable across
 * forwards). Returns the stored item, or null if skipped.
 */
export function addSticker({ sha, buffer, animated = false, fromAdmin = false }) {
  if (!sha || !Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_BYTES) return null;
  const existing = db.items.find((s) => s.sha === sha);
  if (existing) {
    if (fromAdmin && !existing.fromAdmin) {
      existing.fromAdmin = true; // an admin vouching for it protects it from eviction
      save();
    }
    return existing;
  }
  const item = { id: `s${db.next++}`, sha, desc: null, animated, fromAdmin, uses: 0, fails: 0, addedAt: Date.now() };
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(fileOf(item), buffer);
  } catch (err) {
    logger.error({ err: err.message }, 'could not save sticker file');
    return null;
  }
  db.items.push(item);
  evictIfFull();
  save();
  logger.info({ id: item.id, fromAdmin, total: db.items.length }, 'new sticker saved');
  return item;
}

export function stickerFile(id) {
  const item = db.items.find((s) => s.id === id && s.desc);
  if (!item) return null;
  try {
    return { buffer: fs.readFileSync(fileOf(item)), animated: item.animated };
  } catch {
    return null;
  }
}

// --- Editing (used by the local labelling page) --------------------------------

/** Every sticker, for the labelling page. */
export function listStickers() {
  return db.items.map(({ id, desc, animated, fromAdmin, uses, addedAt, labelledByHand }) => ({
    id, desc, animated, fromAdmin, uses, addedAt, labelledByHand: Boolean(labelledByHand),
  }));
}

/** Absolute path of a sticker's image, or null if there's no such sticker. */
export function stickerPath(id) {
  const item = db.items.find((s) => s.id === id);
  return item ? fileOf(item) : null;
}

/** Replace a label. A hand-written label also makes the sticker a favourite. */
export function relabelSticker(id, desc) {
  const item = db.items.find((s) => s.id === id);
  const clean = String(desc ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!item || !clean) return null;
  item.desc = clean;
  item.fails = 0;
  item.fromAdmin = true;
  item.labelledByHand = true;
  save();
  logger.info({ id, desc: clean }, 'sticker relabelled by hand');
  return item;
}

export function removeSticker(id) {
  const item = db.items.find((s) => s.id === id);
  if (!item) return false;
  db.items = db.items.filter((s) => s !== item);
  fs.rm(fileOf(item), { force: true }, () => {});
  save();
  logger.info({ id }, 'sticker deleted by hand');
  return true;
}

// Per chat: which stickers were sent recently, so the same one isn't repeated.
const RECENT_WINDOW_MS = 3 * 60 * 60 * 1000;
const recentSends = new Map(); // chatJid -> [{ id, at }]

function recentIds(chatJid, now = Date.now()) {
  const list = (recentSends.get(chatJid) ?? []).filter((r) => now - r.at < RECENT_WINDOW_MS);
  recentSends.set(chatJid, list);
  return new Set(list.map((r) => r.id));
}

export function markUsed(id, chatJid = null) {
  const item = db.items.find((s) => s.id === id);
  if (item) {
    item.uses += 1;
    save();
  }
  if (chatJid) {
    const list = recentSends.get(chatJid) ?? [];
    list.push({ id, at: Date.now() });
    recentSends.set(chatJid, list.slice(-50));
  }
}

/**
 * How likely a sticker is to make the menu. Hand-labelled and admin-sent
 * stickers get a mild boost; every past use lowers the odds, so no sticker
 * can take over just by having been picked before.
 */
export function stickerWeight(s) {
  const boost = s.labelledByHand ? 1.5 : s.fromAdmin ? 1.2 : 1;
  return boost / (1 + s.uses);
}

/**
 * What the model sees for one reply: up to MENU_SIZE labelled stickers,
 * drawn at random (weighted, without replacement), leaving out whatever was
 * sent in this chat in the last few hours. A fresh mix every time, so the
 * model can't keep grabbing the same few.
 */
export function stickerMenu(chatJid = null, random = Math.random) {
  const skip = chatJid ? recentIds(chatJid) : new Set();
  const pool = db.items.filter((s) => s.desc && !skip.has(s.id));
  // Weighted sampling without replacement (Efraimidis-Spirakis): sort by u^(1/w).
  return pool
    .map((s) => ({ s, key: random() ** (1 / stickerWeight(s)) }))
    .sort((a, b) => b.key - a.key)
    .slice(0, MENU_SIZE)
    .map(({ s }) => ({ id: s.id, desc: s.desc }));
}

/** For tests. */
export function _resetRecent() {
  recentSends.clear();
}

export function stickerCounts() {
  return { total: db.items.length, described: db.items.filter((s) => s.desc).length };
}

/**
 * Describe the next waiting sticker (admin picks first). `describe(buffer,
 * animated)` returns a short text or null; after repeated failures the
 * sticker is dropped as unusable. Returns the item handled, or null.
 */
export async function describeNext(describe) {
  const today = new Date().toISOString().slice(0, 10);
  if (describedToday.day !== today) describedToday = { day: today, count: 0 };
  if (describedToday.count >= DESCRIBE_PER_DAY) return null;

  const next = db.items
    .filter((s) => !s.desc && s.fails < MAX_DESCRIBE_FAILS)
    .sort((a, b) => Number(b.fromAdmin) - Number(a.fromAdmin) || a.addedAt - b.addedAt)[0];
  if (!next) return null;

  describedToday.count += 1;
  const desc = await describe(fs.readFileSync(fileOf(next)), next.animated);
  if (desc) {
    next.desc = desc;
    logger.info({ id: next.id, desc }, 'sticker described');
  } else {
    next.fails += 1;
    if (next.fails >= MAX_DESCRIBE_FAILS) {
      db.items = db.items.filter((s) => s !== next);
      fs.rm(fileOf(next), { force: true }, () => {});
    }
  }
  save();
  return next;
}

/** Describe one waiting sticker every DESCRIBE_EVERY_MS (gentle on rate limits). */
export function startDescriber(describe) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await describeNext(describe);
    } catch (err) {
      logger.warn({ err: err.message }, 'sticker describe tick failed');
    } finally {
      busy = false;
    }
  }, DESCRIBE_EVERY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** For tests. */
export function _reset() {
  db.next = 1;
  db.items = [];
}
