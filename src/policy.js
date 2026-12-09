/**
 * When is the bot allowed to talk? Rate limits for people, and probability +
 * cooldown gates for uninvited butt-ins and nemesis clap-backs.
 *
 * The nemesis cap matters: Steeze Smartbot answers anyone who replies to it, and
 * this bot replies to Steeze Smartbot, so without a hard cap the two would argue
 * forever and burn both API budgets.
 */
import { config } from './config.js';

// chaos level -> behaviour. 0 = only speaks when spoken to.
export const CHAOS = {
  0: { buttinChance: 0, buttinCooldownMs: Infinity, nemesisChance: 0, nemesisPerHour: 0 },
  1: { buttinChance: 0.02, buttinCooldownMs: 45 * 60_000, nemesisChance: 0.2, nemesisPerHour: 2 },
  2: { buttinChance: 0.05, buttinCooldownMs: 20 * 60_000, nemesisChance: 0.4, nemesisPerHour: 3 },
  3: { buttinChance: 0.1, buttinCooldownMs: 8 * 60_000, nemesisChance: 0.7, nemesisPerHour: 5 },
};

const NEMESIS_MIN_GAP_MS = 4 * 60_000;
const BUTTIN_MIN_CHARS = 12;
const ASSIST_CHANCE = 0.7;
const IMAGE_BUTTIN_MULTIPLIER = 3;
const ASSIST_COOLDOWN_MS = 5 * 60_000;

/** "anyone get the pdf for DCIT 301?" - a request to the group, not banter. */
export function asksGroup(text) {
  const t = String(text ?? '');
  return /\?/.test(t) || /\b(any ?one|any ?body|some ?one|some ?body|who get|who has|abeg|pls|please|plz|i need|i dey find)\b/i.test(t);
}

export function createPolicy({ random = Math.random, now = Date.now } = {}) {
  const userHits = new Map(); // userKey -> [timestamps]
  const warned = new Map(); // userKey -> window start when warned
  const lastButtin = new Map(); // chatJid -> ts
  const nemesisHits = new Map(); // chatJid -> [timestamps]
  const lastAssist = new Map(); // chatJid -> ts

  /**
   * Per-person rate limit for direct requests.
   * Returns 'ok' | 'warn' (first refusal: send one snarky line) | 'silent'.
   */
  function userAllowed(userKey, isAdmin, limit = config.userRateLimit) {
    if (isAdmin) return 'ok';
    const t = now();
    const hits = (userHits.get(userKey) ?? []).filter((x) => t - x < config.userRateWindowMs);
    if (hits.length < limit) {
      hits.push(t);
      userHits.set(userKey, hits);
      warned.delete(userKey);
      return 'ok';
    }
    userHits.set(userKey, hits);
    if (warned.has(userKey)) return 'silent';
    warned.set(userKey, t);
    return 'warn';
  }

  /** Pictures (memes, fits, screenshots) are worth reacting to more often than text. */
  function buttinAllowed(chatJid, chaos, text, { image = false } = {}) {
    const c = CHAOS[chaos] ?? CHAOS[2];
    if (!c.buttinChance) return false;
    if (!image && String(text ?? '').length < BUTTIN_MIN_CHARS) return false;
    const t = now();
    if (lastButtin.has(chatJid) && t - lastButtin.get(chatJid) < c.buttinCooldownMs) return false;
    const chance = image ? Math.min(1, c.buttinChance * IMAGE_BUTTIN_MULTIPLIER) : c.buttinChance;
    if (random() >= chance) return false;
    lastButtin.set(chatJid, t);
    return true;
  }

  /** `targetsUs`: the nemesis is replying to / mentioning this bot. */
  function nemesisAllowed(chatJid, chaos, targetsUs) {
    const c = CHAOS[chaos] ?? CHAOS[2];
    if (!c.nemesisPerHour) return false;
    const t = now();
    const hits = (nemesisHits.get(chatJid) ?? []).filter((x) => t - x < 60 * 60_000);
    nemesisHits.set(chatJid, hits);
    if (hits.length >= c.nemesisPerHour) return false;
    if (hits.length && t - hits[hits.length - 1] < NEMESIS_MIN_GAP_MS) return false;
    // When it talks back to us we usually answer; otherwise roll the dice.
    const chance = targetsUs ? Math.min(1, c.nemesisChance + 0.4) : c.nemesisChance;
    if (random() >= chance) return false;
    hits.push(t);
    return true;
  }

  /**
   * Someone asked the group for something findable ("anyone get the pdf for
   * X?") without tagging the bot. Jumping in is helpful, so this is more
   * generous than a butt-in, but still capped per group.
   */
  function assistAllowed(chatJid, chaos) {
    if (!chaos) return false;
    const t = now();
    if (lastAssist.has(chatJid) && t - lastAssist.get(chatJid) < ASSIST_COOLDOWN_MS) return false;
    if (random() >= ASSIST_CHANCE) return false;
    lastAssist.set(chatJid, t);
    return true;
  }

  return { userAllowed, buttinAllowed, nemesisAllowed, assistAllowed };
}
