/**
 * SportyBet booking codes, by hand-off: the bot can't make them itself
 * (SportyBet blocks automated booking), so "book it" after a slip puts the
 * slip's exact selections into data/booking-queue.json. Ramzy's Claude Code
 * session watches that file, books the slip in his Chrome with SportyBet's
 * own "Book Bet" button, and drops the code into data/outbox.json, which the
 * bot sends to the chat. Nobody picks it up in time (session closed, PC
 * off): the request expires and the chat is told.
 *
 * Queue entry: { id, chatJid, by, at, status: 'waiting' | 'booking' | 'cancelled', startedAt?, announced?, total, picks: [...] }
 * One at a time, oldest first. scripts/booking.mjs is the other side's tool:
 * next / start / done / fail, and it never sends a code for a cancelled one.
 * pick: { home, away, kickoff, league, selection, odds, eventId, marketId, specifier, outcomeId, market, outcome }
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { logger } from './logger.js';

const QUEUE = () => path.join(config.dataDir, 'booking-queue.json');
const SLIP_TTL = 6 * 60 * 60_000; // "book it" works on a slip this recent
export const WAIT_MS = 20 * 60_000; // nothing being booked and not picked up by then: give up
export const BOOKING_MS = 45 * 60_000; // picked up, still no code by then: give up

// Slips by who asked for them: in a group, "book it" means *my* slip, and a
// reply to a slip message means *that* slip, whoever asked for it.
const lastSlips = new Map(); // `${chatJid}|${person}` and chatJid -> { picks, total, at }
const slipsByMessage = new Map(); // sent message id -> slip

/** "book it", "booking code", "give me the code", "load it on sporty"... */
// Not a bare "the code": people talk about code in a study group.
export const BOOK_ASK = /\b(book(ing)?\s*codes?|bookbet|book\s*(it|this|that|am|them|bets?|(my|the|this|that|ur|your)\s*(bets?|slip|games?|selections?|picks?))\b|(slip|sporty(bet)?)\s*code|code\s*for\s*(it|this|that|the\s*(slip|games?|bet))|load\s*(it|this|am)\s*(on|for|in)\s*sporty)/i;

/** Remember a slip sent in a chat: for the person who asked, and by the ids of the messages it went out in. */
export function rememberSlip(chatJid, slip, { person = '', messageIds = [] } = {}, now = Date.now()) {
  if (!slip?.picks?.length) return;
  const entry = { picks: slip.picks, total: slip.total, at: now };
  lastSlips.set(chatJid, entry);
  if (person) lastSlips.set(`${chatJid}|${person}`, entry);
  for (const id of messageIds) if (id) slipsByMessage.set(id, entry);
  for (const [id, e] of slipsByMessage) if (now - e.at > SLIP_TTL) slipsByMessage.delete(id);
}

/**
 * The slip "book it" means, if it's recent and bookable: the one replied to,
 * else this person's last one here, else (DMs, or nobody's own) the chat's last.
 */
export function freshSlip(chatJid, { person = '', quotedId = '' } = {}, now = Date.now()) {
  const s = (quotedId && slipsByMessage.get(quotedId))
    || (person && lastSlips.get(`${chatJid}|${person}`))
    || (!person || !chatJid.endsWith('@g.us') ? lastSlips.get(chatJid) : null);
  if (!s || now - s.at > SLIP_TTL) return null;
  const picks = s.picks.filter((p) => p.eventId && p.marketId && p.outcomeId);
  return picks.length ? { ...s, picks } : null;
}

export function readQueue() {
  try {
    const items = JSON.parse(fs.readFileSync(QUEUE(), 'utf8'));
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

function writeQueue(items) {
  if (items.length) fs.writeFileSync(QUEUE(), JSON.stringify(items, null, 2));
  else fs.rmSync(QUEUE(), { force: true });
}

/** Where an entry stands: 1 = next (or being booked). */
export function positionOf(entry, items = readQueue()) {
  const live = items.filter((e) => e.status !== 'cancelled');
  const i = live.findIndex((e) => e.id === entry.id);
  return i < 0 ? 0 : i + 1;
}

/** Put the chat's last slip in the queue: the entry with its place in line, or null (no slip). */
export function queueBooking(chatJid, by = '', now = Date.now(), which = {}) {
  const slip = freshSlip(chatJid, which, now);
  if (!slip) return null;
  const items = readQueue();
  const already = items.find((e) => e.chatJid === chatJid && e.slipAt === slip.at);
  if (already) return { ...already, duplicate: true, position: positionOf(already, items) };
  const entry = {
    id: `b${now.toString(36)}`,
    chatJid,
    by: String(by).slice(0, 60),
    at: now,
    slipAt: slip.at,
    status: 'waiting',
    total: slip.total,
    picks: slip.picks,
  };
  const next = [...items, entry];
  writeQueue(next);
  logger.info({ chatJid, picks: slip.picks.length }, 'booking queued');
  return { ...entry, position: positionOf(entry, next) };
}

/**
 * "cancel booking": 'removed' (not started, gone), 'cancelling' (being booked:
 * marked, so no code goes out), or null (nothing of this chat's in line).
 */
export function cancelBooking(chatJid) {
  const items = readQueue();
  const mine = items.filter((e) => e.chatJid === chatJid && e.status !== 'cancelled');
  if (!mine.length) return null;
  const booking = mine.some((e) => e.status === 'booking');
  writeQueue(items
    .filter((e) => !(e.chatJid === chatJid && e.status === 'waiting'))
    .map((e) => (e.chatJid === chatJid && e.status === 'booking' ? { ...e, status: 'cancelled' } : e)));
  logger.info({ chatJid, booking }, 'booking cancelled');
  return booking ? 'cancelling' : 'removed';
}

export const hasBooking = (chatJid) => readQueue().some((e) => e.chatJid === chatJid && e.status !== 'cancelled');

/** Entries that just started being booked (once each), so the chat hears "on it now". */
export function newlyStarted() {
  const items = readQueue();
  const fresh = items.filter((e) => e.status === 'booking' && !e.announced);
  if (fresh.length) writeQueue(items.map((e) => (fresh.includes(e) ? { ...e, announced: true } : e)));
  return fresh;
}

/**
 * Drop requests nobody finished in time; returns the ones whose chats should
 * be told. Waiting in line behind a booking in progress never counts against
 * anyone: the clock only runs for waiting ones when nothing is being booked.
 */
export function expireBookings(now = Date.now()) {
  const items = readQueue();
  if (!items.length) return [];
  const stuck = (e) => now - (e.startedAt ?? e.at) > BOOKING_MS;
  const busy = items.some((e) => e.status === 'booking' && !stuck(e));
  // waitFrom: reset each time a booking finishes, so the line's clock restarts.
  const expired = items.filter((e) => (e.status === 'waiting' ? !busy && now - (e.waitFrom ?? e.at) > WAIT_MS : stuck(e)));
  if (expired.length) {
    writeQueue(items.filter((e) => !expired.includes(e)));
    logger.warn({ expired: expired.length }, 'booking requests expired');
  }
  return expired.filter((e) => e.status !== 'cancelled');
}

/** Cancel words, only meaningful when this chat has something in line. */
export const CANCEL_ASK = /\b(cancel|stop|terminate|abort|forget|leave)\b.*\b(book(ing)?|code|slip|it|that)\b|^\s*(cancel|stop)\s*(it|pls|please)?\s*$/i;

export function _resetBooking() {
  lastSlips.clear();
  slipsByMessage.clear();
}
