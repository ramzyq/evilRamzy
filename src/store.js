/**
 * Small JSON-file persistence: per-group settings, mute and opt-out lists,
 * and the monthly token counter. Writes are atomic (temp file + rename).
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { logger } from './logger.js';
import { monthKey } from './util.js';

const DEFAULTS = {
  groups: {}, // jid -> { enabled: bool, chaos: 0..3 }
  muted: [], // identifier digits the bot ignores entirely
  optedOut: [], // identifier digits the bot will not roast or flirt with
  noSpicy: [], // identifier digits that opted out of 18+ content (it's on by default)
  noFlirt: [], // identifier digits that opted out of flirting entirely
  introduced: [], // group JIDs the bot has already introduced itself in
  noLearn: [], // identifier digits whose messages are never used to learn a group's style
  usage: { month: monthKey(), tokens: 0, requests: 0 },
  quiz: {}, // group jid -> { week, scores: { personKey: { name, points } } }
  reminders: [], // { id, chatJid, userJid, name, what, at }
  library: {}, // group jid -> false when an admin switched the file library off
};

/** "2026-W49": quiz leaderboards start fresh every week (Monday, Ghana time = UTC). */
export function weekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(config.stateFile, 'utf8'));
    return { ...structuredClone(DEFAULTS), ...raw };
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn({ err: err.message }, 'state file unreadable, starting fresh');
    return structuredClone(DEFAULTS);
  }
}

const state = load();

function save() {
  try {
    fs.mkdirSync(path.dirname(config.stateFile), { recursive: true });
    const tmp = `${config.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, config.stateFile);
  } catch (err) {
    logger.error({ err: err.message }, 'could not save state');
  }
}

function group(jid) {
  return { enabled: true, chaos: config.defaultChaos, spicy: true, ...state.groups[jid] };
}

export const store = {
  groupEnabled: (jid) => group(jid).enabled !== false,
  chaos: (jid) => group(jid).chaos ?? config.defaultChaos,
  // Works for groups and DMs alike (settings are keyed by chat).
  roastLevel: (jid) => group(jid).roast ?? config.defaultRoast,

  setGroup(jid, patch) {
    state.groups[jid] = { ...group(jid), ...patch };
    save();
  },

  isMuted: (ids) => ids.some((d) => state.muted.includes(d)),
  isOptedOut: (ids) => ids.some((d) => state.optedOut.includes(d)),
  spicyOptedOut: (ids) => ids.some((d) => state.noSpicy.includes(d)),
  flirtOptedOut: (ids) => ids.some((d) => state.noFlirt.includes(d)),
  groupSpicy: (jid) => group(jid).spicy !== false,
  // Live (in-play) games in betting slips: off unless an admin turns them on for the chat.
  liveBets: (jid) => group(jid).liveBets === true,
  groupLearns: (jid) => group(jid).learn !== false,
  learnOptedOut: (ids) => ids.some((d) => state.noLearn.includes(d)),
  wasIntroduced: (jid) => state.introduced.includes(jid),
  markIntroduced(jid) {
    if (!state.introduced.includes(jid)) {
      state.introduced.push(jid);
      save();
    }
  },

  setListMembership(list, ids, member) {
    const set = new Set(state[list]);
    for (const d of ids) {
      if (member) set.add(d);
      else set.delete(d);
    }
    state[list] = [...set];
    save();
  },

  /** Roll the counter over at the start of each month. */
  usage() {
    if (state.usage.month !== monthKey()) {
      state.usage = { month: monthKey(), tokens: 0, requests: 0 };
      save();
    }
    return state.usage;
  },

  recordTokens(n) {
    const u = this.usage();
    u.tokens += n;
    u.requests += 1;
    save();
  },

  // --- quiz -----------------------------------------------------------------
  /** This week's board for a group, rolled over on a new week. */
  quizBoard(jid, now = new Date()) {
    const week = weekKey(now);
    if (state.quiz?.[jid]?.week !== week) {
      state.quiz = { ...(state.quiz ?? {}), [jid]: { week, scores: {} } };
    }
    return state.quiz[jid];
  },

  addQuizPoint(jid, personKey, name, now = new Date()) {
    const board = this.quizBoard(jid, now);
    const entry = board.scores[personKey] ?? { name, points: 0 };
    entry.name = name || entry.name;
    entry.points += 1;
    board.scores[personKey] = entry;
    save();
    return entry.points;
  },

  /** [{ name, points }] best first. */
  leaderboard(jid, now = new Date()) {
    return Object.values(this.quizBoard(jid, now).scores).sort((a, b) => b.points - a.points);
  },

  // --- reminders -------------------------------------------------------------
  addReminder(r) {
    state.reminders = [...(state.reminders ?? []), r];
    save();
  },
  remindersFor: (userJid) => (state.reminders ?? []).filter((r) => r.userJid === userJid).sort((a, b) => a.at - b.at),
  removeReminder(id) {
    const before = (state.reminders ?? []).length;
    state.reminders = (state.reminders ?? []).filter((r) => r.id !== id);
    if (state.reminders.length !== before) save();
    return state.reminders.length !== before;
  },
  dueReminders: (now = Date.now()) => (state.reminders ?? []).filter((r) => r.at <= now),

  // --- file library ---------------------------------------------------------
  libraryOn: (jid) => state.library?.[jid] !== false,
  setLibrary(jid, on) {
    state.library = { ...(state.library ?? {}) };
    if (on) delete state.library[jid];
    else state.library[jid] = false;
    save();
  },

  capReached() {
    return config.monthlyTokenCap > 0 && this.usage().tokens >= config.monthlyTokenCap;
  },
};
