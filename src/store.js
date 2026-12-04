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
};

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

  capReached() {
    return config.monthlyTokenCap > 0 && this.usage().tokens >= config.monthlyTokenCap;
  },
};
