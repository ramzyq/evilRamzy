#!/usr/bin/env node
/**
 * The booking side of src/booking.js, for whoever books the slips by hand
 * (Ramzy's Claude Code session, with Claude in Chrome):
 *
 *   node scripts/booking.mjs next                 the next request (JSON), oldest first
 *   node scripts/booking.mjs start <id>           mark it as being booked (the chat hears "on it now")
 *   node scripts/booking.mjs check <id>           still wanted? (prints ok / cancelled / gone)
 *   node scripts/booking.mjs done <id> <CODE> [ODDS] [what moved]   send code, total odds, moved odds
 *   node scripts/booking.mjs fail <id> [reason]   tell the chat it couldn't be booked
 *
 * done never sends a code for a request that was cancelled meanwhile.
 * Messages go through data/outbox.json, which the running bot sends.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const QUEUE = path.join(dataDir, 'booking-queue.json');
const OUTBOX = path.join(dataDir, 'outbox.json');

const readJson = (file) => {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
const writeQueue = (items) => (items.length ? fs.writeFileSync(QUEUE, JSON.stringify(items, null, 2)) : fs.rmSync(QUEUE, { force: true }));
const send = (jid, text) => fs.writeFileSync(OUTBOX, JSON.stringify([...readJson(OUTBOX), { jid, text }]));

/** Finish an entry: drop it and restart the line's clock for everyone behind it. */
function finish(items, id) {
  const now = Date.now();
  writeQueue(items.filter((e) => e.id !== id).map((e) => (e.status === 'waiting' ? { ...e, waitFrom: now } : e)));
}

const [cmd, id, ...rest] = process.argv.slice(2);
const items = readJson(QUEUE);
const entry = items.find((e) => e.id === id);

switch (cmd) {
  case 'next': {
    const next = items.find((e) => e.status !== 'cancelled');
    console.log(next ? JSON.stringify(next, null, 2) : 'none');
    // Cancelled ones nobody is booking any more can just go.
    if (items.some((e) => e.status === 'cancelled' && e !== next)) {
      writeQueue(items.filter((e) => e.status !== 'cancelled'));
    }
    break;
  }
  case 'start':
    if (!entry || entry.status === 'cancelled') console.log(entry ? 'cancelled' : 'gone');
    else {
      writeQueue(items.map((e) => (e.id === id ? { ...e, status: 'booking', startedAt: Date.now() } : e)));
      console.log('started');
    }
    break;
  case 'check':
    console.log(!entry ? 'gone' : entry.status === 'cancelled' ? 'cancelled' : 'ok');
    break;
  case 'done': {
    const code = String(rest[0] ?? '').trim();
    if (!entry) {
      console.log('gone (expired or cancelled): not sent');
      break;
    }
    if (entry.status === 'cancelled') {
      finish(items, id);
      console.log('cancelled meanwhile: not sent');
      break;
    }
    if (!/^[A-Z0-9]{4,12}$/i.test(code)) {
      console.log('that does not look like a booking code: not sent');
      process.exitCode = 1;
      break;
    }
    // Just the code, the total odds SportyBet shows, and any odds that moved.
    const shown = Number(rest[1]);
    const total = Number.isFinite(shown) && shown > 1 ? shown : Number(entry.total);
    const moved = rest.slice(Number.isFinite(shown) && shown > 1 ? 2 : 1).join(' ').trim();
    send(entry.chatJid, [
      `booking code: *${code.toUpperCase()}*`,
      `total odds: ${total.toFixed(2)}`,
      ...(moved ? [`odds moved: ${moved}`] : []),
    ].join('\n'));
    finish(items, id);
    console.log('sent');
    break;
  }
  case 'fail': {
    if (!entry) {
      console.log('gone');
      break;
    }
    if (entry.status !== 'cancelled') {
      const reason = rest.join(' ').trim();
      send(entry.chatJid, `couldn't make the booking code this time 😕${reason ? ` (${reason})` : ''}. add the picks on sportybet yourself for now`);
    }
    finish(items, id);
    console.log('failed, chat told');
    break;
  }
  default:
    console.log('usage: next | start <id> | check <id> | done <id> <CODE> [ODDS] [what moved] | fail <id> [reason]');
}
