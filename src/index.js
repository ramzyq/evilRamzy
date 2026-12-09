/**
 * Entry point: decides, for every incoming message, whether the bot speaks
 * and how (direct, dm, buttin, assist, nemesis, roast, find), then delivers
 * the reply the way a person would: read ticks, a pause, typing, maybe a
 * reaction, one to three texts, links, and a PDF when one was found.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, configProblems, redacted } from './config.js';
import { logger } from './logger.js';
import { createWhatsApp } from './whatsapp.js';
import { askJson, describeSticker, explain, nameFor, pickSticker, readPage, recentLinesBy, remember, splitForWhatsApp, think, toWhatsAppFormat, transcribe } from './brain.js';
import { due, dueGroups, observe, review } from './learning.js';
import * as commands from './commands.js';
import { fetchPdf, looksLikePdf } from './files.js';
import { startAdminServer } from './admin.js';
import { extractSource, MAX_INLINE_BYTES } from './generator/extract.js';
import { fetchLinkedSource, findLink } from './generator/fetchSource.js';
import { folderIdOf, folderSource } from './generator/folder.js';
import { MAX_PAGES_WITHOUT_RANGE, MAX_RANGE_PAGES, parsePages, pdfPageCount, slicePdf, withoutPages } from './generator/pages.js';
import { chapterRange, chapterStarts, parseChapters, withoutChapters } from './generator/chapters.js';
import { generateDocument } from './generator/generate.js';
import { renderDocument } from './generator/render.js';
import { parseRequest } from './generator/request.js';
import { acquireLock, releaseLock } from './lock.js';
import { newsText, startNews } from './news.js';
import { generateImage, imageGenEnabled, prepareImage, returnImageSlot, takeImageSlot, wantsImage } from './images.js';
import { pageForPrompt, readSite, readTarget } from './web.js';
import { cediText, liveForPrompt } from './live.js';
import { scoreText } from './football.js';
import { tipsResult } from './betting.js';
import { BOOK_ASK, CANCEL_ASK, cancelBooking, expireBookings, hasBooking, newlyStarted, queueBooking, rememberSlip } from './booking.js';
import { createQuiz, parseQuizArgs, QUIZ_SCHEMA, quizPrompt, validQuestions } from './quiz.js';
import { remindersCommand, setReminder, startReminders, wantsReminder } from './reminders.js';
import { toSticker, wantsSticker } from './stickermaker.js';
import { textToVoice, voiceEnabled, voiceStyleFrom, wantsVoiceReply } from './voice.js';
import { bubbleGapMs, noticeMs } from './pacing.js';
import { editLine, enforceRetention, flush as flushMemory, recentTextsBy } from './memory.js';
import { asksForPeerWork, GPA_ASK, PUSHBACK, introMessage, wantsCourseSlides, wantsLink } from './persona.js';
import * as library from './library.js';
import { linkMentions } from './mentions.js';
import { asksGroup, createPolicy } from './policy.js';
import { addSticker, markUsed, startDescriber, stickerFile } from './stickers.js';
import { store } from './store.js';
import {
  callsBotByName,
  contextInfoOf,
  hasAudio,
  hasImage,
  isGroupJid,
  jidDigits,
  messageText,
  mentionedJids,
  pick,
  PRIVATE_ASK,
  quotedInfoOf,
  randomBetween,
  visualKind,
  senderIdentifiers,
  sleep,
  unwrapMessage,
  editInfo,
  tinyEdit,
} from './util.js';

const IGNORED = (jid) => !jid || jid === 'status@broadcast' || jid.endsWith('@newsletter');

const RATE_LIMIT_LINES = [
  "give me small time, i'm catching up. talk to me in a few minutes 🙏",
  "you're keeping me busy 😅 give me a few minutes and i'm back",
  "one sec, let me catch my breath. try me again in a few minutes",
];

const FAILURE_LINES = {
  cap: "i'm out of data for the month. talk later",
  // Each says what actually happened (the bot used to blame its network for
  // a slow Gemini, and "too many of you" for a dropped connection).
  quota: 'too many people asking at once 😅 give me a minute',
  overloaded: 'too many people asking at once 😅 give me a minute',
  blocked: 'not saying that one 💀',
  timeout: 'my brain is lagging rn 😅 say that again in a bit',
  offline: 'my connection dropped 📵 try me again in a few minutes',
};

const ASKED_KINDS = ['direct', 'dm', 'roast', 'find'];

const RETRYABLE = ['timeout', 'overloaded', 'quota']; // worth one more try; offline isn't
const RETRY_AFTER_MS = 8000;
const UNINVITED_KINDS = ['assist', 'buttin'];

const policy = createPolicy();
const whatsapp = createWhatsApp({ onMessage, onJoinedGroup });

function isNemesis(msg, ids) {
  if (ids.some((d) => config.nemesisNumbers.includes(d))) return true;
  // Also match the display name, ignoring case, spaces, emoji and punctuation
  // ("Steeze SmartBot 🤖" counts). In groups WhatsApp often shows only an
  // opaque LID instead of the phone number, so the number alone can miss it.
  const squash = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const want = squash(config.nemesisName);
  return Boolean(want) && squash(msg.pushName).includes(want);
}

function authorName(chatJid, participantJid) {
  const d = jidDigits(participantJid);
  if (!d) return 'someone';
  if (whatsapp.botNumbers().includes(d)) return 'You';
  if (config.nemesisNumbers.includes(d)) return config.nemesisName;
  return nameFor(chatJid, d) || 'someone';
}

function addressesBot(msg, text) {
  const mine = whatsapp.botNumbers();
  if (mentionedJids(msg).some((j) => mine.includes(jidDigits(j)))) return true;
  const ctx = contextInfoOf(msg);
  if (ctx?.quotedMessage && mine.includes(jidDigits(ctx.participant))) return true;
  // "/ramzy" and friends are Steeze Smartbot's commands, not someone calling us.
  if (/^\s*\//.test(text)) return false;
  return callsBotByName(text, config.botAliases);
}

/** Flirting and 18+ are on by default; each person can switch off their own. */
function flagsFor(chatJid, ids) {
  const flirt = !store.flirtOptedOut(ids);
  const spicy = flirt && !store.spicyOptedOut(ids) && (!isGroupJid(chatJid) || store.groupSpicy(chatJid));
  return { flirt, spicy };
}

function gate(ids, speaker, isAdmin, chatJid = '') {
  const dm = Boolean(chatJid) && !isGroupJid(chatJid);
  return policy.userAllowed(`${dm ? 'dm' : 'group'}|${ids[0] ?? speaker}`, isAdmin, dm ? config.dmRateLimit : config.userRateLimit);
}

/**
 * Send a model result like a person: react, then 1-3 texts, maybe a sticker,
 * then links on their own, then the PDF itself if one was found.
 */
async function deliver({ chatJid, msg, result: full, kind, mention, quote = false }) {
  const inGroup = isGroupJid(chatJid);
  // Nobody asked: one message, no sticker, links but never a whole file.
  const uninvited = UNINVITED_KINDS.includes(kind);
  const result = uninvited
    ? { ...full, bubbles: full.bubbles.slice(0, 1), stickerWant: null, links: (full.links ?? []).map((l) => ({ ...l, pdf: null, noFile: true })) }
    : full;
  if (result.react) await whatsapp.react(msg, result.react);

  // The model asked for a sticker: pick the one that fits the finished reply,
  // in parallel with sending the text so it adds no delay.
  const stickerPick = result.stickerWant
    ? pickSticker({ chatJid, message: messageText(msg), reply: result.bubbles.join(' '), want: result.stickerWant })
    : null;

  // People quote-reply in busy groups, rarely in DMs.
  // A group message answered in DM is never quoted there (it lives in another chat).
  const situationFromGroup = !isGroupJid(chatJid) && isGroupJid(msg.key?.remoteJid ?? '');
  const quoteFirst = !situationFromGroup && (quote || kind === 'roast' || (inGroup ? Math.random() < 0.6 : Math.random() < 0.1));
  for (const [i, bubble] of result.bubbles.entries()) {
    // "@Tymer" written by the model becomes a real tag.
    const tagged = inGroup ? linkMentions(chatJid, bubble) : { text: bubble, mentions: [] };
    const text = i === 0 && mention ? `@${mention.digits} ${tagged.text}` : tagged.text;
    const mentions = [...(i === 0 && mention ? [mention.jid] : []), ...tagged.mentions.filter((j) => j !== mention?.jid)];
    await whatsapp.reply(chatJid, text, {
      quoted: i === 0 && quoteFirst ? msg : undefined,
      mentions: mentions.length ? mentions : undefined,
    });
    remember(chatJid, 'You', bubble, whatsapp.botNumbers());
    if (i < result.bubbles.length - 1) await sleep(bubbleGapMs());
  }

  // A betting slip / match breakdown: sent whole, in as many messages as it takes.
  for (const card of result.cards ?? []) {
    await sleep(bubbleGapMs());
    const messageIds = [];
    for (const part of splitForWhatsApp(toWhatsAppFormat(card.text))) {
      const sent = await whatsapp.reply(chatJid, part, { typing: false });
      messageIds.push(sent?.key?.id);
    }
    remember(chatJid, 'You', card.text, whatsapp.botNumbers());
    rememberSlip(chatJid, card.slip, { person: personOf(msg), messageIds });
  }

  const stickerId = stickerPick ? await stickerPick : null;
  const sticker = stickerId ? stickerFile(stickerId) : null;
  if (sticker) {
    if (result.bubbles.length) await sleep(bubbleGapMs());
    await whatsapp.sendSticker(chatJid, sticker.buffer);
    markUsed(stickerId, chatJid);
    remember(chatJid, 'You', '[sent a sticker]', whatsapp.botNumbers());
  }

  if (result.links?.length) {
    const linkText = result.links.map((l) => l.url).join('\n');
    await whatsapp.reply(chatJid, linkText, { typing: false });
    remember(chatJid, 'You', linkText, whatsapp.botNumbers());

    // Found an actual PDF? Send the file itself, not just the link.
    const pdfLink = result.links.find((l) => !l.noFile && (l.pdf || looksLikePdf(l.url)));
    if (pdfLink) {
      const pdf = await fetchPdf(pdfLink.pdf || pdfLink.url);
      if (pdf) {
        await whatsapp.sendDocument(chatJid, pdf);
        logger.info({ bytes: pdf.buffer.length }, 'sent pdf');
      }
    }
  }
}

/** "book it": the chat's last slip goes to the booking queue (see booking.js). */
async function handleBooking({ msg, chatJid, speaker }) {
  // In a group: the slip they replied to, else their own last slip (never someone else's).
  const entry = queueBooking(chatJid, speaker, Date.now(), { person: personOf(msg), quotedId: contextInfoOf(msg)?.stanzaId ?? '' });
  const place = (n) => (n <= 1 ? 'you\'re next' : `you're ${n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`} in line`);
  const line = !entry
    ? (isGroupJid(chatJid)
      ? 'no slip of yours to book. reply "book bet" to the slip you want, or ask me for one first'
      : 'no slip to book yet. ask me for one first (e.g. "give me a 10 odds slip")')
    : entry.duplicate
      ? `already on it, ${entry.status === 'booking' ? 'booking it right now' : place(entry.position)}`
      : `booking it on sportybet ⏳ ${place(entry.position)}, the code will come here (${entry.picks.length} picks). "cancel booking" to stop it`;
  await whatsapp.reply(chatJid, line, { quoted: msg });
  remember(chatJid, 'You', line, whatsapp.botNumbers());
}

/** "cancel booking": out of the line, or (mid-booking) marked so no code is sent. */
async function handleCancelBooking({ msg, chatJid }) {
  const r = cancelBooking(chatJid);
  const line = r === 'removed' ? 'cancelled, it won\'t be booked 👍'
    : r === 'cancelling' ? 'cancelled 👍 it was being booked, no code will be sent'
      : 'nothing being booked for this chat';
  await whatsapp.reply(chatJid, line, { quoted: msg });
  remember(chatJid, 'You', line, whatsapp.botNumbers());
}

async function speak({ chatJid, msg, situation, withImages = false, search = false, mention, media = [] }) {
  // Read it, then take a moment before typing, like a person picking up the phone.
  void whatsapp.markRead(msg);
  // Someone asked: they see "typing..." while the model thinks. Uninvited
  // turns may end in silence, so no typing indicator for those.
  if (ASKED_KINDS.includes(situation.kind)) whatsapp.startTyping(chatJid);
  const images = [...(withImages ? await whatsapp.extractImages(msg) : []), ...media];
  const thinking = think({ chatJid, situation, images, search });
  await sleep(noticeMs(isGroupJid(chatJid)));
  let result = await thinking;
  // Gemini slow or busy: these spells usually pass within a minute, so try
  // once more (still "typing...") before telling anyone.
  if (!result.ok && !result.pass && RETRYABLE.includes(result.reason) && ASKED_KINDS.includes(situation.kind)) {
    logger.info({ reason: result.reason, kind: situation.kind }, 'reply failed, trying once more');
    await sleep(RETRY_AFTER_MS);
    if (ASKED_KINDS.includes(situation.kind)) whatsapp.startTyping(chatJid);
    result = await think({ chatJid, situation, images, search });
  }

  if (result.pass) {
    logger.debug({ chatJid, kind: situation.kind }, 'chose to stay quiet');
    return;
  }
  if (!result.ok) {
    logger.warn({ reason: result.reason, kind: situation.kind }, 'no reply');
    const line = FAILURE_LINES[result.reason];
    if (line && ASKED_KINDS.includes(situation.kind)) await whatsapp.reply(chatJid, line, { quoted: msg.key?.remoteJid === chatJid ? msg : undefined });
    return;
  }
  // Remember what was answered, so an edit of it can be answered again.
  if (['direct', 'dm'].includes(situation.kind)) noteAnswered(chatJid, msg, situation.text);
  if (situation.voiceReply && result.bubbles?.length) {
    const spoken = result.bubbles.join(' ');
    // Ghanaian accent unless they asked for another accent / way of saying it.
    const clip = await textToVoice(spoken, voiceStyleFrom(situation.text));
    if (!clip.error && (await whatsapp.sendVoice(chatJid, clip, { quoted: msg.key?.remoteJid === chatJid ? msg : undefined }))) {
      remember(chatJid, 'You', `[voice note] ${spoken}`, whatsapp.botNumbers());
      if (result.links?.length) await deliver({ chatJid, msg, result: { links: result.links, bubbles: [] }, kind: situation.kind });
      return;
    }
    logger.warn({ why: clip.error ?? 'send' }, 'voice reply fell back to text');
  }
  await deliver({ chatJid, msg, result, kind: situation.kind, mention, quote: Boolean(situation.edited) });
  if (UNINVITED_KINDS.includes(situation.kind)) lastUninvited.set(chatJid, { at: Date.now(), ids: senderIdentifiers(msg) });
}

// --- Edits ------------------------------------------------------------------------------

const answeredMsgs = new Map(); // "chat|message id" -> { at, text }: messages the bot answered
const ANSWERED_KEEP = 500;
const EDIT_WINDOW_MS = 15 * 60_000;

function noteAnswered(chatJid, msg, text) {
  const id = msg?.key?.id;
  if (!id) return;
  answeredMsgs.set(`${chatJid}|${id}`, { at: Date.now(), text: String(text ?? '') });
  if (answeredMsgs.size > ANSWERED_KEEP) answeredMsgs.delete(answeredMsgs.keys().next().value);
}

/**
 * Someone edited a message. Memory always gets the new text. If it's a
 * message the bot answered in the last 15 minutes and the meaning changed
 * (not a typo fix), the new version is answered, quoting it. Otherwise
 * nothing is said.
 */
async function handleEdit({ msg, chatJid, edit, ids, speaker, isAdmin, nemesis, inGroup }) {
  if (!edit.originalId || !edit.text) return;
  const old = editLine(chatJid, edit.originalId, edit.text);
  const key = `${chatJid}|${edit.originalId}`;
  const answered = answeredMsgs.get(key);
  if (nemesis || !answered || Date.now() - answered.at > EDIT_WINDOW_MS) return;
  if (store.isMuted(ids) || (inGroup && !store.groupEnabled(chatJid))) return;
  const before = answered.text || old || '';
  if (tinyEdit(before, edit.text) || edit.text.startsWith(config.commandPrefix)) {
    answered.text = edit.text;
    return;
  }
  const g = gate(ids, speaker, isAdmin, chatJid);
  if (g === 'warn') await whatsapp.reply(chatJid, pick(RATE_LIMIT_LINES), { quoted: msg });
  if (g !== 'ok') return;
  logger.info({ chatJid }, 'answering an edited message');
  // Reply to the original message (now showing the new text).
  const original = {
    key: { remoteJid: chatJid, id: edit.originalId, fromMe: false, ...(msg.key?.participant ? { participant: msg.key.participant } : {}) },
    message: edit.message,
  };
  const creator = ids.some((d) => config.creatorNumbers.includes(d));
  await speak({
    chatJid,
    msg: original,
    situation: {
      speaker, text: edit.text, quoted: null, visual: null, roastLevel: store.roastLevel(chatJid), creator, ...flagsFor(chatJid, ids),
      kind: inGroup ? 'direct' : 'dm', edited: before, gpaAsk: GPA_ASK.test(edit.text),
    },
    search: !wantsCourseSlides(edit.text),
  });
}

// --- Backing off -------------------------------------------------------------------------

const lastUninvited = new Map(); // chat -> { at, ids }: the bot's last uninvited reply, and to whom
const quietUntil = new Map(); // "chat|person" -> ts: no uninvited replies to them until then
const PUSHBACK_WINDOW_MS = 10 * 60_000;
const QUIET_MS = 60 * 60_000;
const BACK_OFF_LINES = ['my bad 😅', 'ok ok, my bad', 'noted, i go dey my lane 😅', 'sorry, i misread am'];

const quietKey = (chatJid, ids) => `${chatJid}|${ids[0] ?? ''}`;
const keptQuiet = (chatJid, ids) => (quietUntil.get(quietKey(chatJid, ids)) ?? 0) > Date.now();

/**
 * Someone pushed back right after the bot jumped in uninvited: say sorry once,
 * then stay out of their messages for an hour (unless they call it).
 */
async function backOff({ msg, chatJid, ids, text, quoted }) {
  const last = lastUninvited.get(chatJid);
  if (!last || Date.now() - last.at > PUSHBACK_WINDOW_MS || !PUSHBACK.test(text)) return false;
  const toThem = ids.some((d) => last.ids.includes(d));
  const atBot = whatsapp.botNumbers().includes(jidDigits(quoted?.participant ?? ''));
  if (!toThem && !atBot) return false;
  lastUninvited.delete(chatJid);
  quietUntil.set(quietKey(chatJid, ids), Date.now() + QUIET_MS);
  const line = pick(BACK_OFF_LINES);
  await whatsapp.reply(chatJid, line, { quoted: msg });
  remember(chatJid, 'You', line, whatsapp.botNumbers());
  return true;
}

async function onMessage(msg) {
  const chatJid = msg.key?.remoteJid;
  if (IGNORED(chatJid)) return;

  const text = messageText(msg);
  const quoted = quotedInfoOf(msg);
  const imageAttached = hasImage(msg) || Boolean(quoted?.hasImage);
  const ownAudio = hasAudio(msg);
  const ownDoc = unwrapMessage(msg.message)?.documentMessage ?? null;

  const ids = senderIdentifiers(msg);
  const inGroup = isGroupJid(chatJid);
  const nemesis = isNemesis(msg, ids);
  const speaker = nemesis ? config.nemesisName : (msg.pushName || 'someone').trim();
  const isAdmin = ids.some((d) => config.adminNumbers.includes(d));

  // --- DMs switched off -------------------------------------------------------
  // Nothing from a DM is stored, sent to Google or answered. Admins keep their
  // tools there (sticker drops and ! commands), handled without the model.
  const dmOff = !inGroup && !config.dmEnabled;
  if (dmOff) {
    if (!isAdmin) return;
    if (unwrapMessage(msg.message)?.stickerMessage) {
      const item = await collectSticker(msg, true);
      await whatsapp.react(msg, item ? '🔥' : '❌');
      return;
    }
    if (!text.startsWith(config.commandPrefix)) return;
    const result = commands.handle({ msg, chatJid, text, isAdmin, senderIds: ids });
    if (typeof result === 'string') await whatsapp.reply(chatJid, result, { quoted: msg, typing: false });
    else if (result) await whatsapp.reply(chatJid, 'DMs are off, use that one in a group', { quoted: msg, typing: false });
    return;
  }

  // --- An edit of an earlier message ------------------------------------------
  const edit = editInfo(msg);
  if (edit) {
    await handleEdit({ msg, chatJid, edit, ids, speaker, isAdmin, nemesis, inGroup });
    return;
  }

  // --- Sticker stash --------------------------------------------------------
  // Every sticker people send gets saved (animated ones too). Stickers an admin
  // DMs the bot are hand-picked additions: save, react, and don't chat back.
  if (unwrapMessage(msg.message)?.stickerMessage && !nemesis && !store.isMuted(ids)) {
    const adminDrop = isAdmin && !inGroup;
    const saving = collectSticker(msg, adminDrop);
    if (adminDrop) {
      const item = await saving;
      await whatsapp.react(msg, item ? '🔥' : '❌');
      return;
    }
  }
  // --- File library ---------------------------------------------------------
  // Documents posted in a group are kept so people can find them later
  // (Steeze Smartbot's uploads too). Downloaded in the background.
  if (inGroup && !store.isMuted(ids)) collectLibraryFile({ msg, chatJid, speaker, ids, text });
  if (inGroup && text) lastTextBy.set(`${chatJid}|${ids[0] ?? speaker}`, { text, at: Date.now() });

  // A file with no caption only matters in a DM (in groups it goes to the library).
  if (!text && !imageAttached && !ownAudio && !(ownDoc && !inGroup)) return;

  const visual = visualKind(msg); // 'image' | 'sticker' | null
  const asLine = visual
    ? `[sent ${visual === 'sticker' ? 'a sticker' : 'an image'}]${text ? ` ${text}` : ''}`
    : ownAudio ? `[sent a voice note]${text ? ` ${text}` : ''}`
      : ownDoc ? `[sent a file: ${ownDoc.fileName || ownDoc.title || 'document'}]${text ? ` ${text}` : ''}` : text;
  remember(chatJid, speaker, asLine, ids, msg.key?.id, inGroup && !nemesis ? senderJid(msg).replace(/:\d+@/, '@') : '');

  // --- A quiz is running: is this an answer? ----------------------------------
  const quiz = inGroup && !nemesis && text ? quizzes.get(chatJid) : null;
  if (quiz && !quiz.over && !store.isMuted(ids)) {
    const outcome = await quiz.answer({ text, personKey: ids[0] ?? speaker, name: speaker, msg });
    if (outcome === 'wrong') await whatsapp.react(msg, '❌');
    if (outcome) return;
  }

  // Learn how this group texts (not commands, the rival bot, muted or opted-out people).
  if (inGroup && text && !nemesis && !text.startsWith(config.commandPrefix) && store.groupEnabled(chatJid)
      && store.groupLearns(chatJid) && !store.isMuted(ids) && !store.learnOptedOut(ids)) {
    observe(chatJid, speaker, text);
    if (due(chatJid)) void reviewGroup(chatJid);
  }

  const quotedCtx = quoted
    ? {
        text: quoted.text || (quoted.hasImage ? `[${quoted.visualKind}]` : quoted.hasAudio ? '[voice note]' : ''),
        author: authorName(chatJid, quoted.participant),
        visual: quoted.visualKind,
      }
    : null;
  const creator = !nemesis && ids.some((d) => config.creatorNumbers.includes(d));
  const base = {
    speaker, text, quoted: quotedCtx, visual, roastLevel: store.roastLevel(chatJid), creator, ...flagsFor(chatJid, ids),
    liveOk: isAdmin || store.liveBets(chatJid), // live games in betting slips: the admin's call
  };

  // --- Commands (never from the nemesis) -----------------------------------
  if (!nemesis && text.startsWith(config.commandPrefix)) {
    if (inGroup && !store.groupEnabled(chatJid) && !isAdmin) return;
    if (store.isMuted(ids)) return;
    const result = commands.handle({ msg, chatJid, text, isAdmin, senderIds: ids });
    if (!result) return;
    if (typeof result === 'string') {
      await whatsapp.reply(chatJid, result, { quoted: msg, typing: false });
      return;
    }
    if (result.intro) await introduce(chatJid, { force: true });
    if (result.generate) {
      const g = gate(ids, speaker, isAdmin, chatJid);
      if (g === 'warn') await whatsapp.reply(chatJid, pick(RATE_LIMIT_LINES), { quoted: msg });
      if (g === 'ok') await handleGenerate({ msg, chatJid, ask: result.generate.ask, imageAttached, userKey: ids[0] ?? speaker });
    }
    if (result.explain) {
      const g = gate(ids, speaker, isAdmin, chatJid);
      if (g === 'warn') await whatsapp.reply(chatJid, pick(RATE_LIMIT_LINES), { quoted: msg });
      if (g === 'ok') await handleExplain({ msg, chatJid, topic: result.explain.topic, quoted, imageAttached });
    }
    if (result.read) {
      const g = gate(ids, speaker, isAdmin, chatJid);
      if (g === 'warn') await whatsapp.reply(chatJid, pick(RATE_LIMIT_LINES), { quoted: msg });
      if (g === 'ok') await handleRead({ msg, chatJid, ...result.read });
    }
    if (result.image) {
      const g = gate(ids, speaker, isAdmin, chatJid);
      if (g === 'warn') await whatsapp.reply(chatJid, pick(RATE_LIMIT_LINES), { quoted: msg });
      if (g === 'ok') await handleImage({ msg, chatJid, request: result.image.prompt });
    }
    if (result.news) await handleNews({ msg, chatJid, arg: result.news.arg });
    if (result.cedi || result.score || result.tips) {
      void whatsapp.markRead(msg);
      whatsapp.startTyping(chatJid);
      const tips = result.tips ? await tipsResult(result.tips.args, { allowLive: isAdmin || store.liveBets(chatJid) }) : null;
      const line = result.cedi ? await cediText(result.cedi.args) : tips ? tips.text : await scoreText(result.score.args);
      const sent = await whatsapp.reply(chatJid, line, { quoted: msg, typing: false });
      if (tips?.slip) rememberSlip(chatJid, tips.slip, { person: personOf(msg), messageIds: [sent?.key?.id] });
    }
    if (result.bookSlip) await handleBooking({ msg, chatJid, speaker });
    if (result.cancelBooking) await handleCancelBooking({ msg, chatJid });
    if (result.sendFile) await sendLibraryFile({ msg, chatJid, id: result.sendFile.id });
    if (result.gpa) {
      const g = gate(ids, speaker, isAdmin, chatJid);
      if (g === 'warn') await whatsapp.reply(chatJid, pick(RATE_LIMIT_LINES), { quoted: msg });
      if (g === 'ok') {
        await speak({ chatJid, msg, situation: { ...base, kind: inGroup ? 'direct' : 'dm', text: result.gpa.ask, gpaAsk: true } });
      }
    }
    if (result.leaderboard) await whatsapp.reply(chatJid, leaderboardText(chatJid), { quoted: msg, typing: false });
    if (result.stopQuiz) {
      const running = quizzes.get(chatJid);
      if (!running) await whatsapp.reply(chatJid, 'no quiz running', { quoted: msg, typing: false });
      else if (!isAdmin && running.starter !== (ids[0] ?? speaker)) await whatsapp.reply(chatJid, 'only whoever started it (or an admin) can stop it', { quoted: msg, typing: false });
      else await running.stop();
    }
    if (result.reminders) await whatsapp.reply(chatJid, remindersCommand(senderJid(msg), result.reminders.args), { quoted: msg, typing: false });
    if (result.quiz || result.remind || result.sticker || result.song || result.transcribe) {
      const g = gate(ids, speaker, isAdmin, chatJid);
      if (g === 'warn') await whatsapp.reply(chatJid, pick(RATE_LIMIT_LINES), { quoted: msg });
      if (g !== 'ok') return;
      if (result.quiz) await handleQuiz({ msg, chatJid, args: result.quiz.args, starter: ids[0] ?? speaker });
      if (result.remind) await handleRemind({ msg, chatJid, request: result.remind.request, speaker });
      if (result.sticker) await handleSticker({ msg, chatJid, prompt: result.sticker.prompt });
      if (result.transcribe) await handleTranscribe({ msg, chatJid });
      if (result.song) {
        const media = await voiceMedia(msg, chatJid);
        if (media === null) return;
        const description = result.song.description;
        if (!description && !media.length) {
          await whatsapp.reply(chatJid, `tell me some lyrics or describe it (${config.commandPrefix}song the one that goes "..."), or reply a voice note of someone singing it with ${config.commandPrefix}song`, { quoted: msg, typing: false });
          return;
        }
        await speak({
          chatJid,
          msg,
          situation: { ...base, kind: inGroup ? 'direct' : 'dm', text: description || 'what song is this?', songHunt: true, voice: media.length ? (ownAudio ? 'own' : 'quoted') : null },
          search: true,
          media,
        });
      }
    }
    if (result.roast) await handleRoast({ msg, chatJid, ids, isAdmin, speaker, text, targetJid: result.roast.targetJid });
    if (result.find) {
      const g = gate(ids, speaker, isAdmin, chatJid);
      if (g === 'warn') await whatsapp.reply(chatJid, pick(RATE_LIMIT_LINES), { quoted: msg });
      if (g !== 'ok') return;
      await speak({ chatJid, msg, situation: { ...base, kind: 'find', text: result.find.query }, search: true });
    }
    return;
  }

  if (inGroup && !store.groupEnabled(chatJid)) return;
  if (store.isMuted(ids)) return;
  const chaos = inGroup ? store.chaos(chatJid) : 0;

  // --- Answer to "which pages?" for a !generate job ----------------------------
  // "pages 20-80" / "chapters 1 and 2" (no command needed) continues the job.
  const genKey = ids[0] ?? speaker;
  if (!nemesis && text && hasPending(genKey, chatJid) && (parsePages(text) || parseChapters(text))) {
    await handleGenerate({ msg, chatJid, ask: text, imageAttached: false, userKey: genKey });
    return;
  }

  // --- The nemesis spoke ----------------------------------------------------
  if (nemesis) {
    if (!inGroup) return;
    if (!policy.nemesisAllowed(chatJid, chaos, addressesBot(msg, text))) return;
    await speak({ chatJid, msg, situation: { ...base, kind: 'nemesis' }, withImages: imageAttached });
    return;
  }

  // --- "who asked you": the bot butted in and got told off --------------------
  if (inGroup && text && (await backOff({ msg, chatJid, ids, text, quoted }))) return;

  // --- Someone talked to the bot -------------------------------------------
  const direct = !inGroup ? config.dmEnabled : addressesBot(msg, text);
  if (direct) {
    const g = gate(ids, speaker, isAdmin, chatJid);
    if (g === 'warn') await whatsapp.reply(chatJid, pick(RATE_LIMIT_LINES), { quoted: msg });
    if (g !== 'ok') return;
    // "remind me to ... friday 6pm": set it.
    if (wantsReminder(text)) {
      await handleRemind({ msg, chatJid, request: text, speaker });
      return;
    }
    // "book it" after a betting slip: queue it for a SportyBet booking code.
    if (CANCEL_ASK.test(text) && hasBooking(chatJid)) {
      await handleCancelBooking({ msg, chatJid });
      return;
    }
    if (BOOK_ASK.test(text)) { // never read as a new slip request; no slip -> "ask me for one first"
      await handleBooking({ msg, chatJid, speaker });
      return;
    }
    // "dm me" / "reply in my dm" in a group: the answer goes to their DMs.
    if (inGroup && config.dmEnabled && PRIVATE_ASK.test(text)) {
      const dm = personOf(msg);
      await whatsapp.reply(chatJid, 'check your dm 📩', { quoted: msg });
      await speak({
        chatJid: dm,
        msg,
        situation: { ...base, kind: 'dm', fromGroup: true, text },
        search: !wantsCourseSlides(text),
      });
      logger.info({ chatJid }, 'answered a group message in dm');
      return;
    }
    // "make this a sticker" on / replying to a picture.
    if (wantsSticker(text) && imageAttached) {
      await handleSticker({ msg, chatJid, prompt: '' });
      return;
    }
    // "anyone get the dcit 201 slides?": a file posted here before.
    if (inGroup && library.asksForFile(text) && (await answerFromLibrary({ msg, chatJid, text }))) return;
    // "draw me ..." / "make an image of ...": make the picture.
    if (imageGenEnabled() && wantsImage(text)) {
      await handleImage({ msg, chatJid, request: text });
      return;
    }
    // A link in the message (or the one it replies to) gets opened and read.
    const link = findLink(text) || findLink(quoted?.text);
    let linked = {};
    if (link) {
      whatsapp.startTyping(chatJid);
      linked = await linkedPage(link);
    }
    // A voice note (sent to the bot, or replied to while tagging it) gets listened to.
    const media = ownAudio || quoted?.hasAudio ? await voiceMedia(msg, chatJid) : [];
    if (media === null) return;
    const voice = media.length ? (ownAudio ? 'own' : 'quoted') : null;
    // A file sent to the bot (or replied to), or one sent in this DM a moment ago.
    const doc = ownDoc || quoted?.unwrapped?.documentMessage || !inGroup
      ? await documentFor(msg, `${chatJid}|${ids[0] ?? speaker}`, !inGroup)
      : null;
    const songHunt = SONG_ASK.test(text);
    const live = text ? await liveForPrompt(text) : '';
    // Answer out loud when asked to, or when they sent a voice note (VOICE_BACK).
    const voiceReply = voiceEnabled() && (wantsVoiceReply(text) || (voice === 'own' && config.voiceBack));
    await speak({
      chatJid,
      msg,
      situation: {
        ...base, ...linked, kind: inGroup ? 'direct' : 'dm', voice, songHunt, live, voiceReply,
        gpaAsk: gpaTalk(chatJid, text, quoted, ids) || TRANSCRIPT_FILE.test(doc?.name ?? ''),
        file: doc ? { name: doc.name, fresh: Boolean(doc.fresh), unreadable: Boolean(doc.unreadable) } : null,
      },
      withImages: imageAttached,
      media: [...media, ...(doc?.media ?? [])],
      // The model only searches when the message calls for it. Course slides
      // go to Steeze Smartbot, so no search tool for those.
      search: !wantsCourseSlides(text),
    });
    return;
  }

  if (!inGroup) return;

  // --- Someone asked the group for a file that was posted here before --------
  // Useful enough to answer untagged, except when the group set chaos 0.
  if (text && chaos > 0 && library.asksForFile(text) && asksGroup(text) && gate(ids, speaker, isAdmin, chatJid) === 'ok'
      && (await answerFromLibrary({ msg, chatJid, text }))) {
    return;
  }

  // --- Someone asked the group for something findable -----------------------
  // Told off recently: no uninvited replies to this person for a while.
  if (keptQuiet(chatJid, ids)) return;

  if (text && wantsLink(text) && asksGroup(text) && !asksForPeerWork(text) && policy.assistAllowed(chatJid, chaos)) {
    if (gate(ids, speaker, isAdmin, chatJid) !== 'ok') return;
    await speak({ chatJid, msg, situation: { ...base, kind: 'assist' }, search: !wantsCourseSlides(text) });
    return;
  }

  if (!text && !visual) return; // a voice note not meant for the bot

  // --- Lurking: maybe butt in uninvited ------------------------------------
  // A picture posted to the group (meme, fit, screenshot) gets a better shot.
  if (!store.isOptedOut(ids) && policy.buttinAllowed(chatJid, chaos, text, { image: Boolean(visual) })) {
    await speak({ chatJid, msg, situation: { ...base, kind: 'buttin' }, withImages: Boolean(visual) });
  }
}

async function handleRoast({ msg, chatJid, ids, isAdmin, speaker, text, targetJid }) {
  const targetDigits = jidDigits(targetJid);
  if (whatsapp.botNumbers().includes(targetDigits)) {
    await whatsapp.reply(chatJid, 'roast myself? i am the fire. fire no dey burn itself 🔥', { quoted: msg });
    return;
  }
  if (store.isOptedOut([targetDigits])) {
    await whatsapp.reply(chatJid, "that one opted out. i don't fight civilians 🕊️", { quoted: msg });
    return;
  }
  const g = gate(ids, speaker, isAdmin, chatJid);
  if (g === 'warn') await whatsapp.reply(chatJid, pick(RATE_LIMIT_LINES), { quoted: msg });
  if (g !== 'ok') return;

  const targetName = config.nemesisNumbers.includes(targetDigits)
    ? config.nemesisName
    : nameFor(chatJid, targetDigits) || `@${targetDigits}`;
  await speak({
    chatJid,
    msg,
    situation: {
      kind: 'roast',
      speaker,
      text,
      roastTarget: targetName,
      roastContext: recentLinesBy(chatJid, [targetDigits]),
      roastLevel: store.roastLevel(chatJid),
      // The roast lands on the target, so their opt-outs are what count.
      ...flagsFor(chatJid, [targetDigits]),
    },
    mention: { jid: targetJid, digits: targetDigits },
  });
}

// --- !generate ---------------------------------------------------------------

const MAX_SOURCE_BYTES = 60 * 1024 * 1024; // whole textbooks; cut to a page range before use

const GENERATE_ERRORS = {
  too_big: 'too big for me in one go. for a pdf, ask for a page range (e.g. "pages 40-90"); otherwise send a smaller file',
  folder: "that's a folder link. open the file itself in drive, copy its link (share → copy link) and send that",
  empty_folder: "that folder is empty, or nothing in it matches what you asked for",
  folder_unreadable: "couldn't read any file in that folder. they need to be pdf, pptx, docx or text, shared as \"anyone with the link\"",
  not_public: "i can't open that link. make sure it's the file itself and it's shared as \"anyone with the link\"",
  bad_link: "that link doesn't work for me, send a normal public link to the file",
  blocked_site: "i don't pull from that site",
  link_download: "couldn't download from that link, try again or send the file itself",
  range_too_big: 'that range is too big, keep it to 200 pages or less',
  legacy: "that's an old .ppt/.doc file. save it as .pptx/.docx or pdf and send again",
  unsupported: 'i can read pdf, powerpoint (.pptx), word (.docx), text files and pictures',
  empty: "couldn't find any text in that file. if it's scanned, send it as a pdf or pictures",
  unreadable: "couldn't open that file, it might be damaged. try exporting it as pdf",
  download: "couldn't download the file from whatsapp, send it again",
  too_long: 'that came out too long. ask for fewer questions/slides, or split the material',
  bad_output: 'the generation came out broken, try again (maybe with a simpler request)',
  busy: "i'm already making something for you, wait for that one first",
  cap: FAILURE_LINES.cap,
  quota: 'too many requests right now. try again in a minute',
  overloaded: 'too many requests right now. try again in a minute',
  offline: 'my connection dropped, try again in a few minutes',
  timeout: 'that took too long. try a smaller request',
  blocked: "can't make that one",
};

const KIND_NAMES = { quiz: 'quiz', exam: 'exam questions', flashcards: 'flashcards', notes: 'notes', slides: 'slides', custom: 'document' };
const generating = new Set(); // one job per person at a time

// "Which pages?" follow-ups: when a big PDF needs a range, the source is kept
// for a while so "pages 20-80" or "chapters 1 and 2" continues the same job.
const PENDING_MS = 15 * 60 * 1000;
const pendingGenerate = new Map(); // userKey -> { chatJid, file, ask, at }

function takePending(userKey, chatJid) {
  const p = pendingGenerate.get(userKey);
  if (!p || p.chatJid !== chatJid || Date.now() - p.at > PENDING_MS) return null;
  pendingGenerate.delete(userKey);
  return p;
}

function hasPending(userKey, chatJid) {
  const p = pendingGenerate.get(userKey);
  return Boolean(p && p.chatJid === chatJid && Date.now() - p.at <= PENDING_MS);
}

/**
 * !generate: read the source (a file on this message or the one replied to,
 * a link, a picture, a big PDF kept from an earlier "which pages?", or just
 * the topic), cut big PDFs to the pages / chapters asked for, generate
 * structured content, render it as pdf / docx / pptx and send it back.
 */
// --- Files sent to the bot --------------------------------------------------
// A PDF / Word / PowerPoint / text file sent to the bot is read with the
// message (a transcript, an assignment brief...). In a DM the last file stays
// attached for follow-ups for a few minutes, in memory only.
const lastDocBy = new Map(); // `${chat}|${person}` -> { media, name, at }
const DOC_FOLLOWUP_MS = 15 * 60 * 1000;
const TRANSCRIPT_FILE = /transcript|result|grade|gpa|slip/i;

async function documentFor(msg, key, followUps) {
  const file = await whatsapp.downloadDocument(msg, MAX_INLINE_BYTES);
  if (file && !file.error) {
    const src = await extractSource(file);
    if (src.error) return { media: [], name: file.fileName, unreadable: true, fresh: true };
    const media = src.parts.map((p) => (p.inlineData
      ? { mimeType: p.inlineData.mimeType, base64: p.inlineData.data }
      : { mimeType: 'text/plain', base64: Buffer.from(p.text, 'utf8').toString('base64') }));
    const doc = { media, name: file.fileName, at: Date.now() };
    if (followUps) lastDocBy.set(key, doc);
    return { ...doc, fresh: true };
  }
  if (file?.error === 'too_big') return { media: [], name: 'that file', unreadable: true, fresh: true };
  const kept = followUps ? lastDocBy.get(key) : null;
  if (kept && Date.now() - kept.at < DOC_FOLLOWUP_MS) return kept;
  if (kept) lastDocBy.delete(key);
  return null;
}

async function handleGenerate({ msg, chatJid, ask, imageAttached, userKey }) {
  if (generating.has(userKey)) {
    await whatsapp.reply(chatJid, GENERATE_ERRORS.busy, { quoted: msg, typing: false });
    return;
  }
  generating.add(userKey);
  const fail = (reason) => {
    logger.warn({ reason }, 'generate stopped');
    return whatsapp.reply(chatJid, GENERATE_ERRORS[reason] ?? 'something went wrong, try again', { quoted: msg, typing: false });
  };
  try {
    // A link in the request is a source too; pages / chapters pick part of a PDF.
    const link = findLink(ask);
    const pages = parsePages(ask);
    const chapters = pages ? null : parseChapters(ask);
    ask = withoutChapters(withoutPages(link ? ask.replace(link, ' ') : ask));
    logger.info({ hasLink: Boolean(link), pages, chapters, ask }, 'generate request');

    // Source material: an attached / replied document, else a linked one, else
    // a big PDF kept from an earlier "which pages?", else a picture, else none.
    let sourceParts = [];
    let sourceLabel = '';
    let file = await whatsapp.downloadDocument(msg, MAX_SOURCE_BYTES);
    if (file?.error) return void (await fail(file.error));
    let folder = null;
    let unitsPicked = false;
    if (!file && link && folderIdOf(link)) {
      // A Drive folder: open every file in it (or the weeks/lectures asked for).
      whatsapp.startTyping(chatJid);
      folder = await folderSource(link, ask, MAX_SOURCE_BYTES);
      if (folder.error) return void (await fail(folder.error));
      sourceParts = folder.parts;
      sourceLabel = folder.label;
      unitsPicked = folder.picked;
      if (folder.skipped.length) sourceLabel += ` (couldn't read ${folder.skipped.length})`;
    }
    if (!file && link && !folder) {
      file = await fetchLinkedSource(link, MAX_SOURCE_BYTES);
      if (file.error) return void (await fail(file.error === 'download' ? 'link_download' : file.error === 'blocked' ? 'blocked_site' : file.error));
    }
    if (!file && !imageAttached && (pages || chapters)) {
      const kept = takePending(userKey, chatJid);
      if (kept) {
        file = kept.file;
        ask = `${kept.ask} ${ask}`.trim();
      }
    }

    if (file) {
      // Big PDFs (whole textbooks): use the pages / chapters asked for, or ask which.
      if (file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.fileName)) {
        const total = await pdfPageCount(file.buffer).catch(() => null);
        let range = pages;
        let rangeLabel = pages ? `pages ${pages.from}-${pages.to}` : '';
        if (!range && chapters && total) {
          await whatsapp.reply(chatJid, `finding chapter${chapters.from === chapters.to ? ` ${chapters.from}` : `s ${chapters.from}-${chapters.to}`} in the book…`, { quoted: msg, typing: false });
          const found = chapterRange(await chapterStarts(file.buffer), total, chapters);
          logger.info({ chapters, found }, 'chapter lookup');
          if (found.error) {
            pendingGenerate.set(userKey, { chatJid, file, ask, at: Date.now() });
            await whatsapp.reply(chatJid, found.error === 'no_such_chapter'
              ? `couldn't find chapter ${chapters.from} in that book. send the pages instead, e.g. "pages 120-170"`
              : `couldn't work out where the chapters start in that pdf. send the pages instead, e.g. "pages 120-170" (pdf page numbers)`, { quoted: msg, typing: false });
            return;
          }
          range = found;
          rangeLabel = `chapter${chapters.from === chapters.to ? ` ${chapters.from}` : `s ${chapters.from}-${chapters.to}`}, pages ${found.from}-${found.to}`;
        }
        if (range) {
          if (range.to - range.from + 1 > MAX_RANGE_PAGES) return void (await fail('range_too_big'));
          const cut = await slicePdf(file.buffer, range.from, range.to);
          // Keep the real file name and type; the range goes in a separate label.
          file = { ...file, buffer: cut.buffer, mimetype: 'application/pdf', label: `${file.fileName}, ${rangeLabel}` };
        } else if (total && total > MAX_PAGES_WITHOUT_RANGE) {
          pendingGenerate.set(userKey, { chatJid, file, ask, at: Date.now() });
          logger.info({ total }, 'asked which pages');
          await whatsapp.reply(
            chatJid,
            `that book has ${total} pages, too much in one go. which part? reply with chapters or pages, e.g. "chapters 1 and 2" or "pages 120-170" (max ${MAX_RANGE_PAGES} pages)`,
            { quoted: msg, typing: false },
          );
          return;
        }
      }
      const src = await extractSource(file);
      if (src.error) return void (await fail(src.error));
      sourceParts = src.parts;
      sourceLabel = src.label;
    } else if (imageAttached && !folder) {
      const images = await whatsapp.extractImages(msg);
      sourceParts = images.map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.base64 } }));
      if (sourceParts.length) sourceLabel = 'your picture';
    }

    const request = { ...parseRequest(ask || (sourceParts.length ? 'summary notes' : '')), unitsPicked };
    if (!sourceParts.length && !ask) return void (await fail('unsupported'));
    logger.info({ kind: request.kind, format: request.format, count: request.count, source: sourceLabel || 'topic' }, 'generating');

    await whatsapp.reply(
      chatJid,
      `on it: ${request.count && ['quiz', 'exam'].includes(request.kind) ? `${request.count}-question ` : ''}${KIND_NAMES[request.kind]} as ${request.format}${sourceLabel ? ` from ${sourceLabel}` : ''}. give me a minute ⏳`,
      { quoted: msg, typing: false },
    );
    whatsapp.startTyping(chatJid);

    const started = Date.now();
    const result = await generateDocument({ request, sourceParts, sourceLabel });
    if (!result.ok) return void (await fail(result.reason));
    const out = await renderDocument(result.doc, request.format);
    await whatsapp.sendDocument(chatJid, out, { quoted: msg, caption: result.doc.title });
    logger.info({ kind: request.kind, format: request.format, bytes: out.buffer.length, ms: Date.now() - started }, 'generated document');
    remember(chatJid, 'You', `[sent a ${request.format}: ${result.doc.title}]`, whatsapp.botNumbers());
  } catch (err) {
    logger.error({ err: err.message, stack: err.stack }, 'generate failed');
    await fail('bad_output');
  } finally {
    generating.delete(userKey);
  }
}

/** !explain: tutor mode, outside the chat persona. One or more messages, no stickers or jokes. */
async function handleExplain({ msg, chatJid, topic, quoted, imageAttached }) {
  void whatsapp.markRead(msg);
  whatsapp.startTyping(chatJid);
  const images = imageAttached ? await whatsapp.extractImages(msg) : [];
  const result = await explain({ chatJid, topic, quotedText: quoted?.text || '', images });
  if (!result.ok) {
    const line = FAILURE_LINES[result.reason] ?? "couldn't explain that one right now, try again in a bit";
    await whatsapp.reply(chatJid, line, { quoted: msg });
    return;
  }
  for (const [i, part] of result.messages.entries()) {
    await whatsapp.reply(chatJid, part, { quoted: i === 0 ? msg : undefined, typing: i === 0 });
  }
  // Keep the chat memory small: note what was explained, not the whole essay.
  const about = topic || quoted?.text || (images.length ? 'a picture' : 'something');
  remember(chatJid, 'You', `[explained: ${about.slice(0, 120)}]`, whatsapp.botNumbers());
}

// --- Reading websites -----------------------------------------------------------

const READ_ERRORS = {
  bad_link: "that doesn't look like a site i can open. send the full link (https://...) or the site's address",
  blocked: "i don't open that site",
  not_found: "that page doesn't exist (404). check the link",
  refused: "that site won't let me in (it blocks bots or needs a login)",
  pdf: `that's a pdf, not a web page. ${config.commandPrefix}generate summary notes <link> works for pdfs`,
  not_page: "that link is a file, not a web page, so i can't read it",
  download: "couldn't reach that site. it might be down, or the address is wrong",
};

// What the chat model is told when a link in the conversation won't open.
const LINK_ERROR_NOTES = {
  bad_link: 'not a valid link', blocked: 'a site you never open', not_found: 'the page does not exist (404)',
  refused: 'the site blocks bots or needs a login', pdf: `it's a pdf (they can use ${config.commandPrefix}generate with it)`,
  not_page: "it's a file, not a page", download: 'the site did not respond',
};

const CHAT_PAGE_CHARS = 8000; // a page shared in chat; !read gets the full page

/** Open a link shared in chat for the model: { page } or { pageError }. */
async function linkedPage(link) {
  const page = await readSite(link);
  if (page.error) return { pageError: LINK_ERROR_NOTES[page.error] ?? 'it would not open' };
  return { page: pageForPrompt({ ...page, text: page.text.slice(0, CHAT_PAGE_CHARS) }) };
}

async function handleRead({ msg, chatJid, target, quotedText }) {
  void whatsapp.markRead(msg);
  whatsapp.startTyping(chatJid);
  const { site, question } = readTarget(target, quotedText);
  const page = await readSite(site);
  if (page.error) {
    await whatsapp.reply(chatJid, READ_ERRORS[page.error] ?? READ_ERRORS.download, { quoted: msg });
    return;
  }
  const result = await readPage({ chatJid, page: pageForPrompt(page), question });
  if (!result.ok) {
    await whatsapp.reply(chatJid, FAILURE_LINES[result.reason] ?? "couldn't go through that page right now, try again in a bit", { quoted: msg });
    return;
  }
  for (const [i, part] of result.messages.entries()) {
    await whatsapp.reply(chatJid, part, { quoted: i === 0 ? msg : undefined, typing: i === 0 });
  }
  remember(chatJid, 'You', `[read ${page.url} for them${question ? `: ${question.slice(0, 100)}` : ''}]`, whatsapp.botNumbers());
}

// --- Images ---------------------------------------------------------------------

const IMAGE_ERRORS = {
  check: "couldn't work out that picture right now, try again in a bit",
  auth: "my drawing account isn't working, tell the admin",
  quota: "i've drawn all i can for today, try again tomorrow",
  blocked: "can't draw that one",
  api: "the drawing didn't come out, try again",
  timeout: 'that took too long, try again',
};

/** !image / "draw me ...": check the request, draw it, send it. */
async function handleImage({ msg, chatJid, request }) {
  void whatsapp.markRead(msg);
  if (!takeImageSlot()) {
    await whatsapp.reply(chatJid, IMAGE_ERRORS.quota, { quoted: msg });
    return;
  }
  whatsapp.startTyping(chatJid);
  const prepared = await prepareImage(request, askJson);
  if (!prepared.prompt) {
    returnImageSlot();
    await whatsapp.reply(chatJid, prepared.refusal || IMAGE_ERRORS[prepared.error] || IMAGE_ERRORS.api, { quoted: msg });
    return;
  }
  const image = await generateImage(prepared.prompt);
  if (image.error) {
    if (image.error !== 'quota') returnImageSlot();
    await whatsapp.reply(chatJid, IMAGE_ERRORS[image.error] ?? IMAGE_ERRORS.api, { quoted: msg });
    return;
  }
  await whatsapp.sendImage(chatJid, image, { quoted: msg });
  remember(chatJid, 'You', `[sent an image: ${prepared.prompt.slice(0, 120)}]`, whatsapp.botNumbers());
}

// --- Voice notes --------------------------------------------------------------------

const SONG_ASK = /\b(what('?s| is)|which|name of|find)\b.{0,20}\bsong\b|\bsong\b.{0,15}\b(name|title|called)\b|\bwhat song\b/i;

/**
 * The voice note on this message (or the one it replies to), ready for the
 * model: [] when there's none, null when there was one but it couldn't be
 * used (the person has been told why).
 */
async function voiceMedia(msg, chatJid) {
  const audio = await whatsapp.extractAudio(msg);
  if (!audio) return hasAudio(msg) || quotedInfoOf(msg)?.hasAudio ? (await couldntHear(msg, chatJid), null) : [];
  if (audio.error === 'too_long') {
    await whatsapp.reply(chatJid, "that voice note is too long for me, keep it under 10 minutes", { quoted: msg });
    return null;
  }
  return [{ mimeType: audio.mimeType, base64: audio.base64 }];
}

async function couldntHear(msg, chatJid) {
  await whatsapp.reply(chatJid, "couldn't download that voice note, send it again", { quoted: msg });
}

/** !transcribe: write out a voice note. */
async function handleTranscribe({ msg, chatJid }) {
  void whatsapp.markRead(msg);
  const audio = await whatsapp.extractAudio(msg);
  if (!audio) {
    await whatsapp.reply(chatJid, `reply a voice note with ${config.commandPrefix}transcribe and i'll write it out`, { quoted: msg, typing: false });
    return;
  }
  if (audio.error === 'too_long') {
    await whatsapp.reply(chatJid, 'too long for me, keep it under 10 minutes', { quoted: msg });
    return;
  }
  whatsapp.startTyping(chatJid);
  const result = await transcribe({ chatJid, audio });
  if (!result.ok) {
    await whatsapp.reply(chatJid, FAILURE_LINES[result.reason] ?? "couldn't make out that voice note, try again", { quoted: msg });
    return;
  }
  for (const [i, part] of result.messages.entries()) {
    await whatsapp.reply(chatJid, part, { quoted: i === 0 ? msg : undefined, typing: false });
  }
  remember(chatJid, 'You', `[transcribed a voice note: ${result.messages[0].slice(0, 150)}]`, whatsapp.botNumbers());
}

// --- Stickers ------------------------------------------------------------------------

/** "!sticker" / "make this a sticker": the picture becomes a sticker; or draw one. */
async function handleSticker({ msg, chatJid, prompt }) {
  void whatsapp.markRead(msg);
  let source = await whatsapp.imageBuffer(msg);
  if (!source && prompt && imageGenEnabled()) {
    if (!takeImageSlot()) {
      await whatsapp.reply(chatJid, IMAGE_ERRORS.quota, { quoted: msg });
      return;
    }
    whatsapp.startTyping(chatJid);
    const prepared = await prepareImage(`a sticker (simple, bold, clear outline, plain background): ${prompt}`, askJson);
    if (!prepared.prompt) {
      returnImageSlot();
      await whatsapp.reply(chatJid, prepared.refusal || IMAGE_ERRORS[prepared.error] || IMAGE_ERRORS.api, { quoted: msg });
      return;
    }
    const image = await generateImage(prepared.prompt);
    if (image.error) {
      if (image.error !== 'quota') returnImageSlot();
      await whatsapp.reply(chatJid, IMAGE_ERRORS[image.error] ?? IMAGE_ERRORS.api, { quoted: msg });
      return;
    }
    source = image.buffer;
  }
  if (!source) {
    const how = imageGenEnabled() ? ` or ${config.commandPrefix}sticker <idea> and i'll draw one` : '';
    await whatsapp.reply(chatJid, `reply a picture with ${config.commandPrefix}sticker (or send one with it as the caption)${how}`, { quoted: msg, typing: false });
    return;
  }
  try {
    const sticker = await toSticker(source);
    await whatsapp.sendSticker(chatJid, sticker);
    remember(chatJid, 'You', '[made a sticker]', whatsapp.botNumbers());
  } catch (err) {
    logger.warn({ err: err.message }, 'sticker making failed');
    await whatsapp.reply(chatJid, "couldn't turn that one into a sticker, try another picture", { quoted: msg });
  }
}

// --- Reminders -----------------------------------------------------------------------

function senderJid(msg) {
  return msg.key?.participant || msg.key?.remoteJid || '';
}

/** Who sent it, as one stable key (device suffix dropped). */
function personOf(msg) {
  return senderJid(msg).replace(/:\d+@/, '@');
}

async function handleRemind({ msg, chatJid, request, speaker }) {
  void whatsapp.markRead(msg);
  whatsapp.startTyping(chatJid);
  const line = await setReminder({ request, chatJid, userJid: senderJid(msg), name: speaker, ask: askJson });
  await whatsapp.reply(chatJid, line, { quoted: msg, typing: false });
  remember(chatJid, 'You', line, whatsapp.botNumbers());
}

// --- GPA ------------------------------------------------------------------------------

/**
 * Is this about GPA? The message itself, the one it replies to, or the last
 * few lines between this person and the bot ("back to this question").
 */
function gpaTalk(chatJid, text, quoted, ids) {
  if (GPA_ASK.test(text) || GPA_ASK.test(quoted?.text ?? '')) return true;
  return recentTextsBy(chatJid, [...ids, ...whatsapp.botNumbers()], { limit: 6 }).some((t) => GPA_ASK.test(t));
}

// --- File library ---------------------------------------------------------------------

const lastTextBy = new Map(); // "group|person" -> { text, at }: what they said just before a file
const CONTEXT_MS = 3 * 60_000;

function collectLibraryFile({ msg, chatJid, speaker, ids, text }) {
  if (!config.library || !store.libraryOn(chatJid) || !store.groupEnabled(chatJid)) return;
  const doc = library.libraryDocument(unwrapMessage(msg.message));
  if (!doc) return;
  const before = lastTextBy.get(`${chatJid}|${ids[0] ?? speaker}`);
  const context = before && Date.now() - before.at < CONTEXT_MS ? before.text : '';
  void (async () => {
    const file = await whatsapp.downloadDocument(msg, config.libraryMaxFileMb * 1024 * 1024);
    if (!file?.buffer) return;
    library.addFile({
      chatJid,
      buffer: file.buffer,
      fileName: file.fileName,
      mimetype: file.mimetype,
      caption: text,
      context,
      by: speaker,
      byIds: ids,
      at: Number(msg.messageTimestamp) * 1000 || Date.now(),
    });
  })().catch((err) => logger.warn({ err: err.message }, 'library save failed'));
}

async function sendLibraryFile({ msg, chatJid, id }) {
  const got = library.getFile(chatJid, id);
  if (!got) {
    await whatsapp.reply(chatJid, `no file ${id} here. ${config.commandPrefix}files to see what's saved`, { quoted: msg, typing: false });
    return;
  }
  void whatsapp.markRead(msg);
  const sent = await whatsapp.sendDocument(
    chatJid,
    { buffer: got.buffer, fileName: got.entry.name, mimetype: got.entry.mimetype || 'application/octet-stream' },
    { quoted: msg },
  );
  if (!sent) await whatsapp.reply(chatJid, "couldn't send it, try again in a bit", { quoted: msg, typing: false });
}

/**
 * Answer a request for a file from the library: the file itself when one
 * match stands out, a short numbered list when several fit. False when
 * nothing fits well enough (the normal reply then goes ahead).
 */
async function answerFromLibrary({ msg, chatJid, text }) {
  const matches = library.confidentMatches(chatJid, text);
  if (!matches.length) return false;
  const [best, next] = matches;
  if (!next || best.score > next.score) {
    void whatsapp.markRead(msg);
    whatsapp.startTyping(chatJid);
    const got = library.getFile(chatJid, best.id);
    if (!got) return false;
    const sent = await whatsapp.sendDocument(
      chatJid,
      { buffer: got.buffer, fileName: got.entry.name, mimetype: got.entry.mimetype || 'application/octet-stream' },
      { quoted: msg, caption: `this one? ${best.by ? `${best.by} posted it ` : 'posted here '}${library.ago(best.at)} (file ${best.id})` },
    );
    if (!sent) return false;
    remember(chatJid, 'You', `[sent the file "${best.name}" from the group files]`, whatsapp.botNumbers());
    return true;
  }
  const list = [`found these in the files posted here:`, ...matches.map(library.line), '', `${config.commandPrefix}file <number> and i send it`].join('\n');
  await whatsapp.reply(chatJid, list, { quoted: msg, typing: false });
  remember(chatJid, 'You', list, whatsapp.botNumbers());
  return true;
}

// --- Quizzes ---------------------------------------------------------------------------

const quizzes = new Map(); // group jid -> running quiz

async function handleQuiz({ msg, chatJid, args, starter }) {
  if (quizzes.get(chatJid) && !quizzes.get(chatJid).over) {
    await whatsapp.reply(chatJid, `a quiz is already running. ${config.commandPrefix}stopquiz to end it`, { quoted: msg, typing: false });
    return;
  }
  const { count, topic } = parseQuizArgs(args);
  void whatsapp.markRead(msg);
  whatsapp.startTyping(chatJid);
  const questions = validQuestions(await askJson(quizPrompt(topic, count), QUIZ_SCHEMA, { maxOutputTokens: 4000 })).slice(0, count);
  if (!questions.length) {
    await whatsapp.reply(chatJid, "couldn't set the questions right now, try again in a bit", { quoted: msg });
    return;
  }
  const quiz = createQuiz({
    questions,
    topic,
    send: (text, opts = {}) => whatsapp.reply(chatJid, text, { quoted: opts.quoted, typing: false }),
    award: (key, name) => store.addQuizPoint(chatJid, key, name),
    onEnd: () => quizzes.delete(chatJid),
  });
  quiz.starter = starter;
  quizzes.set(chatJid, quiz);
  await whatsapp.reply(chatJid, `quiz time 🧠 ${questions.length} question${questions.length > 1 ? 's' : ''}${topic ? ` on *${topic}*` : ''}, 45 seconds each. reply with the letter, first right answer gets the point. one try per question`, { quoted: msg, typing: false });
  await sleep(2500);
  await quiz.start();
}

function leaderboardText(chatJid) {
  const board = store.leaderboard(chatJid).slice(0, 10);
  if (!board.length) return `no quiz points this week yet. ${config.commandPrefix}quiz to start one`;
  return ['*quiz leaderboard this week* 🏆', ...board.map((e, i) => `${['🥇', '🥈', '🥉'][i] ?? `${i + 1}.`} ${e.name}: ${e.points}`)].join('\n');
}

// --- News -----------------------------------------------------------------------

async function handleNews({ msg, chatJid, arg }) {
  void whatsapp.markRead(msg);
  whatsapp.startTyping(chatJid);
  const text = await newsText(arg);
  await whatsapp.reply(chatJid, text, { quoted: msg });
  remember(chatJid, 'You', `[posted ${arg ? `news on ${arg}` : 'the latest headlines'}]`, whatsapp.botNumbers());
}

// --- Learning the group's style ------------------------------------------------

const reviewing = new Set();

/** Review one group's buffered messages into its style profile (one at a time per group). */
async function reviewGroup(chatJid) {
  if (reviewing.has(chatJid)) return;
  reviewing.add(chatJid);
  try {
    await review(chatJid, (prompt, schema) => askJson(prompt, schema));
  } catch (err) {
    logger.warn({ err: err.message }, 'style review failed');
  } finally {
    reviewing.delete(chatJid);
  }
}

/** Post the intro once per group (or again on !intro). */
async function introduce(chatJid, { force = false } = {}) {
  if (!force && store.wasIntroduced(chatJid)) return;
  if (!force) await sleep(randomBetween(3000, 7000)); // a person doesn't reply the instant they're added
  const text = introMessage();
  const sent = await whatsapp.reply(chatJid, text);
  if (sent) {
    store.markIntroduced(chatJid);
    remember(chatJid, 'You', text, whatsapp.botNumbers());
  }
}

async function onJoinedGroup(chatJid) {
  await introduce(chatJid);
}

async function collectSticker(msg, fromAdmin) {
  try {
    const sticker = await whatsapp.downloadSticker(msg);
    return sticker ? addSticker({ ...sticker, fromAdmin }) : null;
  } catch (err) {
    logger.warn({ err: err.message }, 'could not collect sticker');
    return null;
  }
}

async function main() {
  if (!acquireLock()) {
    logger.error('another copy of the bot is already running on this WhatsApp login - exiting');
    process.exit(3);
  }
  process.on('exit', releaseLock);
  logger.info(redacted(), `starting ${config.botName}`);
  if (enforceRetention()) logger.info({ lines: config.memoryLines, hours: config.memoryHours, dms: config.dmEnabled }, 'trimmed stored chat to the retention window');
  for (const problem of configProblems()) logger.warn(problem);
  await whatsapp.connect();
  startDescriber(describeSticker);
  startAdminServer();
  startNews();
  startReminders(async (jid, text, mentions) => Boolean(await whatsapp.reply(jid, text, { mentions, typing: false })));
  // Outbox: messages the admin drops into data/outbox.json ([{ jid, text }])
  // are sent once WhatsApp is up, then removed. A local file only.
  const outboxPath = path.join(config.dataDir, 'outbox.json');
  setInterval(async () => {
    if (!fs.existsSync(outboxPath)) return;
    let items;
    try {
      items = JSON.parse(fs.readFileSync(outboxPath, 'utf8'));
    } catch {
      return;
    }
    const left = [];
    for (const item of Array.isArray(items) ? items : []) {
      if (!item?.jid || !item?.text) continue;
      const sent = await whatsapp.reply(item.jid, String(item.text));
      if (sent) {
        remember(item.jid, 'You', String(item.text), whatsapp.botNumbers());
        logger.info({ chatJid: item.jid }, 'outbox message sent');
      } else left.push(item);
    }
    if (left.length) fs.writeFileSync(outboxPath, JSON.stringify(left));
    else fs.rmSync(outboxPath, { force: true });
  }, 5000).unref();
  // Booking requests nobody finished in time: tell the chat, don't leave them waiting.
  setInterval(async () => {
    for (const e of newlyStarted()) {
      const line = `on it now ⏳ booking your ${e.picks.length} picks`;
      await whatsapp.reply(e.chatJid, line, { typing: false });
      remember(e.chatJid, 'You', line, whatsapp.botNumbers());
    }
    for (const e of expireBookings()) {
      const line = "couldn't get the booking code this time 😕 add the picks on sportybet yourself for now";
      await whatsapp.reply(e.chatJid, line, { typing: false });
      remember(e.chatJid, 'You', line, whatsapp.botNumbers());
    }
  }, 10_000).unref();
  // Quiet groups still get a daily style review once enough messages came in.
  setInterval(() => {
    for (const jid of dueGroups()) if (store.groupLearns(jid)) void reviewGroup(jid);
  }, 60 * 60 * 1000).unref();
  const stop = (signal) => {
    logger.info({ signal }, 'shutting down');
    flushMemory();
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

main().catch((err) => {
  logger.error({ err: err.message, stack: err.stack }, 'fatal startup error');
  process.exit(1);
});
