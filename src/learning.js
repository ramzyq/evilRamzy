/**
 * Learning how each group texts. Messages are buffered per group; every
 * REVIEW_LINES messages (or daily, once there's enough), the model reviews
 * the batch and updates a short STYLE PROFILE for that group: language mix,
 * tone, slang, emoji habits, topics, running jokes, what lands, what to avoid.
 * The raw batch is deleted as soon as it's reviewed; only the profile stays.
 * The profile goes into every reply in that group so the bot talks like it.
 *
 * Stored in $DATA_DIR/learning.json: { groups: { jid: { buffer, profile, reviewedAt } } }
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { logger } from './logger.js';
import { truncate } from './util.js';

const FILE = path.join(config.dataDir, 'learning.json');
export const REVIEW_LINES = 150; // review as soon as a group has this many new messages
const MIN_DAILY_LINES = 30; // ...or once a day, if at least this many came in
const DAY_MS = 24 * 60 * 60 * 1000;
const BUFFER_MAX = 300;
const LINE_MAX = 300;
const LIST_MAX = 10;

function load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn({ err: err.message }, 'learning file unreadable, starting fresh');
    return { groups: {} };
  }
}

const db = load();
let saveTimer = null;

function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(db));
      fs.renameSync(`${FILE}.tmp`, FILE);
    } catch (err) {
      logger.error({ err: err.message }, 'could not save learning data');
    }
  }, 2000);
  saveTimer.unref?.();
}

const group = (jid) => (db.groups[jid] ??= { buffer: [], profile: null, reviewedAt: 0 });

/** Record one group message for the next review. */
export function observe(chatJid, who, text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return;
  const g = group(chatJid);
  g.buffer.push({ who: truncate(who, 40), text: truncate(clean, LINE_MAX) });
  if (g.buffer.length > BUFFER_MAX) g.buffer = g.buffer.slice(-BUFFER_MAX);
  save();
}

/** Is this group due a review? */
export function due(chatJid, now = Date.now()) {
  const g = db.groups[chatJid];
  if (!g) return false;
  if (g.buffer.length >= REVIEW_LINES) return true;
  return g.buffer.length >= MIN_DAILY_LINES && now - (g.reviewedAt || 0) >= DAY_MS;
}

export const dueGroups = (now = Date.now()) => Object.keys(db.groups).filter((jid) => due(jid, now));

export function profileFor(chatJid) {
  return db.groups[chatJid]?.profile ?? null;
}

export function bufferSize(chatJid) {
  return db.groups[chatJid]?.buffer.length ?? 0;
}

/** Forget everything learned about a group (profile and pending messages). */
export function resetGroup(chatJid) {
  delete db.groups[chatJid];
  save();
}

/** Drop pending (unreviewed) messages, e.g. when learning is switched off. */
export function clearBuffer(chatJid) {
  if (db.groups[chatJid]) {
    db.groups[chatJid].buffer = [];
    save();
  }
}

// --- Review ----------------------------------------------------------------------

const S = { type: 'STRING' };
const LIST = { type: 'ARRAY', items: S };
export const PROFILE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    language_mix: S,
    tone: S,
    slang_and_phrases: LIST,
    emoji_and_punctuation: S,
    message_style: S,
    topics: LIST,
    running_jokes_and_nicknames: LIST,
    what_lands: LIST,
    avoid: LIST,
  },
  required: ['language_mix', 'tone', 'slang_and_phrases', 'message_style'],
};

export function reviewPrompt(previous, lines) {
  return [
    'you are studying how a ghanaian university whatsapp group texts, so a group member who is a bot can fit in naturally.',
    'below is the current style profile (may be empty) and a new batch of the group\'s messages. update the profile: keep what is still true, add what is new, drop what no longer shows up.',
    '',
    'describe PATTERNS, not individual messages:',
    '- language_mix: e.g. "mostly english with pidgin; twi for jokes and insults".',
    '- tone: the general vibe.',
    '- slang_and_phrases: short recurring words / expressions they actually use (max 10).',
    '- emoji_and_punctuation: which emoji, how much, caps, "lol"/"😂" habits.',
    '- message_style: length, double-texting, voice-note mentions, etc.',
    '- topics: what they talk about most (max 10).',
    '- running_jokes_and_nicknames: inside jokes and nicknames the group uses (max 10).',
    '- what_lands: kinds of replies / humour the group responds well to.',
    '- avoid: things that fall flat or upset people.',
    '',
    'rules:',
    '- only record things that actually appear in the messages (or the current profile). copy names, nicknames and phrases EXACTLY as written; never invent or "correct" a word.',
    '- running jokes: recurring bits about people or things (e.g. "Apedo and his promises", "Kofi always begging"), written so the joke is clear.',
    '- no phone numbers, passwords, grades, health, money troubles or private personal details. do not record insults or mean jokes about a specific person as something to copy.',
    '- short phrases only, no long quotes. keep every field brief.',
    '',
    `CURRENT PROFILE:\n${previous ? JSON.stringify(previous) : '(none yet)'}`,
    '',
    `NEW MESSAGES (${lines.length}):`,
    ...lines.map((l) => `[${l.who}]: ${l.text}`),
  ].join('\n');
}

function cleanProfile(p) {
  const s = (v, max = 220) => (typeof v === 'string' ? truncate(v.trim(), max) : '');
  const list = (v) => (Array.isArray(v) ? v.map((x) => s(x, 80)).filter(Boolean).slice(0, LIST_MAX) : []);
  return {
    language_mix: s(p?.language_mix),
    tone: s(p?.tone),
    slang_and_phrases: list(p?.slang_and_phrases),
    emoji_and_punctuation: s(p?.emoji_and_punctuation),
    message_style: s(p?.message_style),
    topics: list(p?.topics),
    running_jokes_and_nicknames: list(p?.running_jokes_and_nicknames),
    what_lands: list(p?.what_lands),
    avoid: list(p?.avoid),
  };
}

/**
 * Review a group's buffered messages with `ask(prompt, schema)` (returns
 * parsed JSON or null). On success the profile is updated and the raw
 * messages are deleted. Returns true if the profile changed.
 */
export async function review(chatJid, ask, now = Date.now()) {
  const g = db.groups[chatJid];
  if (!g?.buffer.length) return false;
  const batch = g.buffer.slice();
  const result = await ask(reviewPrompt(g.profile, batch), PROFILE_SCHEMA);
  if (!result) return false;
  g.profile = cleanProfile(result);
  // Only drop what was reviewed; messages that arrived meanwhile stay queued.
  g.buffer = g.buffer.slice(batch.length);
  g.reviewedAt = now;
  save();
  logger.info({ chatJid, lines: batch.length }, 'group style profile updated');
  return true;
}

/** The profile as compact text for prompts and for !style. */
export function profileText(profile) {
  if (!profile) return '';
  const rows = [
    ['language', profile.language_mix],
    ['tone', profile.tone],
    ['they say', profile.slang_and_phrases.join(', ')],
    ['emoji & punctuation', profile.emoji_and_punctuation],
    ['messages', profile.message_style],
    ['topics', profile.topics.join(', ')],
    ['running jokes & nicknames', profile.running_jokes_and_nicknames.join('; ')],
    ['lands well', profile.what_lands.join('; ')],
    ['avoid', profile.avoid.join('; ')],
  ];
  return rows.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n');
}

/** For tests. */
export function _reset() {
  db.groups = {};
}
