/**
 * Personal reminders: "evilramzy remind me to submit the assignment friday
 * 6pm" or "!remind in 2 hours call mum". Gemini turns the wording into an
 * exact time (Ghana time = UTC); the reminder is saved and the bot tags the
 * person in the same chat when it's due. Reminders survive restarts; one
 * that came due while the bot was off is still sent if it's under 12 hours late.
 */
import { randomUUID } from 'node:crypto';
import { logger } from './logger.js';
import { todayLine } from './news.js';
import { store } from './store.js';

export const MAX_PER_PERSON = 10;
const MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
const LATE_SEND_MS = 2 * 60 * 1000; // later than this gets "(sorry, late)"
const DROP_AFTER_MS = 12 * 60 * 60 * 1000;
const CHECK_MS = 20_000;

const REMIND_INTENT = /\bremind\s+(me|us|him|her|them|@\d+)\b/i;

/** Does a chat message ask for a reminder? */
export function wantsReminder(text) {
  return REMIND_INTENT.test(String(text ?? ''));
}

export const REMINDER_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'false if no time was given or it is in the past' },
    at: { type: 'string', description: 'when to remind, ISO 8601 with Z, e.g. 2026-12-11T18:00:00Z' },
    what: { type: 'string', description: 'what to remind them about, short, second person ("submit the assignment")' },
    problem: { type: 'string', description: 'if not ok: a short lowercase question asking for what is missing' },
  },
  required: ['ok'],
};

export function reminderPrompt(request, now = new Date()) {
  return `a whatsapp bot was asked to set a reminder. right now it is ${todayLine(now)} in ghana (ghana time is UTC+0), i.e. ${now.toISOString()}.

the request:
"""
${String(request ?? '').slice(0, 500)}
"""

work out exactly when to remind them and what about.
- "tomorrow", "friday", "next week monday" mean the next such day. a day with no time -> 8:00 am that day. "tonight" -> 8 pm. "morning" -> 8 am, "afternoon" -> 2 pm, "evening" -> 6 pm.
- "in 20 mins", "in 2 hours" count from now.
- if there's no time or date at all, or the time is already past, ok=false with a short question asking when.
- what = the task itself, short, without the time ("call mum", "submit the DCIT 301 assignment").`;
}

/** Check the model's answer. Returns { at, what } or { problem }. */
export function validReminder(raw, now = Date.now()) {
  if (!raw) return { problem: "couldn't work that out, try again in a bit" };
  if (!raw.ok) return { problem: String(raw.problem || 'when should i remind you?').trim() };
  const at = Date.parse(String(raw.at ?? ''));
  const what = String(raw.what ?? '').trim();
  if (!Number.isFinite(at) || !what) return { problem: 'when should i remind you, and about what?' };
  if (at <= now) return { problem: "that time has already passed. when should i remind you?" };
  if (at - now > MAX_AHEAD_MS) return { problem: "that's too far ahead, keep it within a year" };
  return { at, what: what.slice(0, 300) };
}

/** "fri 11 dec, 6:00 pm" */
export function whenText(at) {
  return new Date(at)
    .toLocaleString('en-GB', { timeZone: 'Africa/Accra', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true })
    .toLowerCase()
    .replace(' at ', ', ');
}

/**
 * Set a reminder from someone's words. `ask` is brain.askJson.
 * Returns a line to reply with.
 */
export async function setReminder({ request, chatJid, userJid, name, ask, now = new Date() }) {
  if (store.remindersFor(userJid).length >= MAX_PER_PERSON) {
    return `you already have ${MAX_PER_PERSON} reminders. !reminders shows them, !reminders cancel <number> clears one`;
  }
  const parsed = validReminder(await ask(reminderPrompt(request, now), REMINDER_SCHEMA, { maxOutputTokens: 300 }), now.getTime());
  if (parsed.problem) return parsed.problem;
  store.addReminder({ id: randomUUID(), chatJid, userJid, name, what: parsed.what, at: parsed.at });
  logger.info({ chatJid, at: new Date(parsed.at).toISOString() }, 'reminder set');
  return `got it ⏰ i'll remind you to ${parsed.what} on ${whenText(parsed.at)}`;
}

/** "!reminders" / "!reminders cancel 2" for one person. */
export function remindersCommand(userJid, args) {
  const mine = store.remindersFor(userJid);
  const [sub, n] = String(args ?? '').trim().toLowerCase().split(/\s+/);
  if (['cancel', 'delete', 'remove', 'clear'].includes(sub)) {
    if (n === 'all') {
      for (const r of mine) store.removeReminder(r.id);
      return mine.length ? `cleared all ${mine.length} of your reminders` : "you don't have any reminders";
    }
    const r = mine[Number.parseInt(n ?? '', 10) - 1];
    if (!r) return 'which one? !reminders shows the numbers, then !reminders cancel <number>';
    store.removeReminder(r.id);
    return `cancelled: ${r.what}`;
  }
  if (!mine.length) return 'no reminders. say "evilramzy remind me to ... friday 6pm" to set one';
  return ['*your reminders*', ...mine.map((r, i) => `${i + 1}. ${r.what} - ${whenText(r.at)}`), '', '_!reminders cancel <number> to remove one_'].join('\n');
}

/**
 * Send what's due. `send(chatJid, text, mentions)` posts; returns false if
 * it couldn't (the reminder is kept and tried again).
 */
export async function sendDue(send, now = Date.now()) {
  for (const r of store.dueReminders(now)) {
    const late = now - r.at;
    if (late > DROP_AFTER_MS) {
      logger.warn({ chatJid: r.chatJid }, 'dropped a reminder that was over 12h late');
      store.removeReminder(r.id);
      continue;
    }
    const digits = String(r.userJid).split('@')[0].split(':')[0];
    const text = `⏰ @${digits} reminder: ${r.what}${late > LATE_SEND_MS ? ' (sorry, a bit late, i was offline)' : ''}`;
    if (await send(r.chatJid, text, [r.userJid])) store.removeReminder(r.id);
  }
}

let timer = null;
export function startReminders(send) {
  if (timer) return;
  timer = setInterval(() => sendDue(send).catch((err) => logger.warn({ err: err.message }, 'reminder check failed')), CHECK_MS);
  timer.unref?.();
}
