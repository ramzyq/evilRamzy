/**
 * Baileys socket: link (QR or pairing code), persistent auth, reconnect with
 * backoff, sending, typing indicator and image download.
 *
 * The QR code is only ever rendered in the terminal. It is never put in a URL
 * for an online QR service: anyone holding that string can link the number.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import qrcode from 'qrcode-terminal';
import * as baileys from '@whiskeysockets/baileys';

import { config } from './config.js';
import { baileysLogger, logger } from './logger.js';
import { typingMs } from './pacing.js';
import { audioOf, jidDigits, quotedInfoOf, sleep, unwrapMessage, visualOf } from './util.js';

const makeWASocket = baileys.default ?? baileys.makeWASocket;
const {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} = baileys;

const MAX_BACKOFF_MS = 60_000;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_AUDIO_BYTES = 12 * 1024 * 1024; // ~10 minutes of voice note
export const MAX_AUDIO_SECONDS = 10 * 60;
const PAIRING_REFRESH_MS = 120_000;
// Messages sent this long before (re)connecting still get answered.
const STALE_GRACE_MS = 2 * 60_000;

// The bot's recently sent messages, by id, so it can answer resend requests
// from phones that couldn't decrypt them. Memory only; oldest dropped first.
const SENT_KEEP = 1000;
const sentMessages = new Map();

function rememberSent(msg) {
  if (!msg?.key?.id || !msg.message) return;
  sentMessages.set(msg.key.id, msg.message);
  if (sentMessages.size > SENT_KEEP) sentMessages.delete(sentMessages.keys().next().value);
}

let resetAuthPending = process.env.RESET_AUTH === 'true';

// Group events in the first seconds after connecting are WhatsApp syncing
// groups the bot is already in, not new invitations.
// Messages already answered, by chat + id, so a re-delivery isn't answered twice.
const HANDLED_KEEP = 2000;
const handled = new Set();

export function alreadyHandled(msg) {
  const id = msg?.key?.id;
  if (!id) return false;
  const key = `${msg.key.remoteJid}|${id}`;
  if (handled.has(key)) return true;
  handled.add(key);
  if (handled.size > HANDLED_KEEP) handled.delete(handled.values().next().value);
  return false;
}

const JOIN_SETTLE_MS = 20_000;

export function createWhatsApp({ onMessage, onJoinedGroup }) {
  let sock = null;
  let connected = false;
  let connectedAt = 0;
  let attempts = 0;
  let lastPairingAt = 0;

  const botNumbers = () =>
    [...new Set([sock?.user?.id, sock?.user?.lid].map(jidDigits).filter(Boolean))];

  async function offerLink(qr) {
    const pairing = config.loginMethod === 'pairing' && config.botNumber;
    if (!pairing) {
      logger.info('scan this QR with the BOT phone: WhatsApp > Linked devices > Link a device');
      qrcode.generate(qr, { small: true });
      return;
    }
    if (sock?.authState?.creds?.registered || Date.now() - lastPairingAt < PAIRING_REFRESH_MS) return;
    try {
      const code = await sock.requestPairingCode(config.botNumber);
      lastPairingAt = Date.now();
      process.stdout.write(
        `\n  PAIRING CODE: ${code?.match(/.{1,4}/g)?.join('-') ?? code}\n` +
          '  On the bot phone: Linked devices > Link a device > Link with phone number instead\n\n',
      );
    } catch (err) {
      logger.error({ err: err.message }, 'pairing code failed, showing QR instead');
      qrcode.generate(qr, { small: true });
    }
  }

  function reconnectLater(ms) {
    setTimeout(() => connect().catch((err) => logger.error({ err: err.message }, 'reconnect failed')), ms);
  }

  async function connect() {
    if (resetAuthPending) {
      resetAuthPending = false;
      fs.rmSync(config.authDir, { recursive: true, force: true });
      logger.warn('RESET_AUTH=true - wiped saved WhatsApp login');
    }
    fs.mkdirSync(config.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      logger: baileysLogger,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, baileysLogger) },
      browser: Browsers ? Browsers.macOS('Desktop') : undefined,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      // When someone's phone can't decrypt one of our messages it asks us to
      // resend it; without this they'd see "Waiting for this message" forever.
      getMessage: async (key) => sentMessages.get(key.id),
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) void offerLink(qr);

      if (connection === 'open') {
        connected = true;
        connectedAt = Date.now();
        attempts = 0;
        logger.info({ me: jidDigits(sock?.user?.id) }, 'whatsapp connected');
        return;
      }
      if (connection !== 'close') return;

      connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        logger.error('bot was logged out on the phone - wiping creds and offering a fresh link');
        fs.rmSync(config.authDir, { recursive: true, force: true });
        lastPairingAt = 0;
        reconnectLater(2000);
        return;
      }
      if (code === DisconnectReason.restartRequired) {
        // WhatsApp forces this right after a successful link.
        reconnectLater(0);
        return;
      }
      attempts += 1;
      const backoff = Math.min(2 ** attempts * 1000, MAX_BACKOFF_MS);
      logger.warn({ code, attempts, backoff }, 'connection closed, reconnecting');
      reconnectLater(backoff);
    });

    const joined = (groupJid, how) => {
      if (!onJoinedGroup || !groupJid?.endsWith('@g.us')) return;
      if (!connected || Date.now() - connectedAt < JOIN_SETTLE_MS) return;
      logger.info({ groupJid, how }, 'added to a group');
      Promise.resolve(onJoinedGroup(groupJid)).catch((err) => logger.error({ err: err.message }, 'join handler failed'));
    };

    // Added to a brand-new group, or joined via invite link.
    sock.ev.on('groups.upsert', (groups) => {
      for (const g of groups ?? []) joined(g.id, 'groups.upsert');
    });

    // Added to an existing group by an admin. Participants are JID strings in
    // older Baileys and objects in newer ones.
    sock.ev.on('group-participants.update', ({ id, participants, action }) => {
      if (action !== 'add') return;
      const mine = botNumbers();
      const added = (participants ?? []).map((p) => (typeof p === 'string' ? p : p?.id || p?.phoneNumber || ''));
      if (added.some((jid) => mine.includes(jidDigits(jid)))) joined(id, 'participants.add');
    });

    sock.ev.on('messages.upsert', async ({ type, messages }) => {
      // Our own sends arrive here too (as "append"): keep them for resend requests.
      for (const msg of messages ?? []) if (msg.key?.fromMe && msg.message) rememberSent(msg);
      for (const msg of messages ?? []) {
        if (msg.key?.fromMe) continue;
        // One line per incoming message, so "it didn't reply" can be told apart
        // from "it never got the message" (undecryptable, or replayed history).
        logger.info(
          { type, chatJid: msg.key?.remoteJid, id: msg.key?.id, readable: Boolean(msg.message), stub: msg.messageStubType || undefined },
          'message received',
        );
      }
      if (type !== 'notify') return; // skip history sync so old messages never replay
      for (const msg of messages ?? []) {
        if (msg.key?.fromMe || !msg.message) continue;
        // WhatsApp sometimes delivers one message twice (e.g. after repairing
        // a message it couldn't decrypt). Answer each message once.
        if (alreadyHandled(msg)) {
          logger.info({ chatJid: msg.key?.remoteJid, id: msg.key?.id }, 'duplicate delivery ignored');
          continue;
        }
        // After the PC slept, WhatsApp delivers hours of missed messages as
        // "notify". Answering them now would spam the group with stale replies.
        const sentAt = Number(msg.messageTimestamp ?? 0) * 1000;
        if (sentAt && sentAt < connectedAt - STALE_GRACE_MS) continue;
        try {
          await onMessage(msg);
        } catch (err) {
          logger.error({ err: err.message, stack: err.stack }, 'message handler failed');
        }
      }
    });
  }

  /** Show "typing..." right away (while the model thinks). Never blocks a reply. */
  function startTyping(jid) {
    if (!sock || !connected) return;
    sock.presenceSubscribe(jid)
      .then(() => sock.sendPresenceUpdate('composing', jid))
      .catch(() => {});
  }

  /** Blue ticks, like a person opening the chat. */
  async function markRead(msg) {
    try {
      if (msg?.key) await sock?.readMessages([msg.key]);
    } catch {
      // cosmetic
    }
  }

  async function react(msg, emoji) {
    if (!sock || !connected || !msg?.key || !emoji) return;
    try {
      await sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } });
    } catch (err) {
      logger.warn({ err: err.message }, 'reaction failed');
    }
  }

  /**
   * Send text after a typing pause sized to the message (people type ~6-9
   * chars a second on a phone; capped so long answers don't take forever).
   * `typing: false` sends immediately (command replies).
   */
  async function reply(jid, text, { quoted, mentions, typing = true } = {}) {
    if (!sock || !connected) return null;
    try {
      const ms = typing ? typingMs(text) : 0;
      if (ms > 0) {
        await sock.sendPresenceUpdate('composing', jid).catch(() => {});
        await sleep(ms);
        await sock.sendPresenceUpdate('paused', jid).catch(() => {});
      }
      return await sock.sendMessage(jid, { text, ...(mentions?.length ? { mentions } : {}) }, quoted ? { quoted } : {});
    } catch (err) {
      logger.error({ err: err.message }, 'send failed');
      return null;
    }
  }

  async function sendSticker(jid, buffer) {
    if (!sock || !connected || !buffer) return null;
    try {
      return await sock.sendMessage(jid, { sticker: buffer });
    } catch (err) {
      logger.error({ err: err.message }, 'sticker send failed');
      return null;
    }
  }

  /**
   * The sticker in this message, for the stash: { buffer, sha, animated }.
   * `sha` is WhatsApp's own file hash, so forwards of the same sticker match.
   */
  async function downloadSticker(msg) {
    const m = unwrapMessage(msg?.message);
    const st = m?.stickerMessage;
    if (!st) return null;
    try {
      const buffer = await downloadMediaMessage({ ...msg, message: m }, 'buffer', {}, {
        logger: baileysLogger,
        reuploadRequest: sock?.updateMediaMessage,
      });
      if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
      const raw = st.fileSha256;
      const sha = raw
        ? Buffer.from(typeof raw === 'string' ? Buffer.from(raw, 'base64') : raw).toString('base64')
        : createHash('sha256').update(buffer).digest('base64');
      return { buffer, sha, animated: Boolean(st.isAnimated) };
    } catch (err) {
      logger.warn({ err: err.message }, 'sticker download failed');
      return null;
    }
  }

  async function sendImage(jid, { buffer, mimetype = 'image/jpeg' }, { quoted, caption } = {}) {
    if (!sock || !connected || !buffer) return null;
    try {
      const content = { image: buffer, mimetype, ...(caption ? { caption } : {}) };
      return await sock.sendMessage(jid, content, quoted ? { quoted } : {});
    } catch (err) {
      logger.error({ err: err.message }, 'image send failed');
      return null;
    }
  }
  async function sendVoice(jid, { buffer, seconds }, { quoted } = {}) {
    if (!sock || !connected || !buffer) return null;
    try {
      await sock.sendPresenceUpdate('recording', jid).catch(() => {});
      await sleep(Math.min(4000, 800 + seconds * 120));
      await sock.sendPresenceUpdate('paused', jid).catch(() => {});
      return await sock.sendMessage(jid, { audio: buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds }, quoted ? { quoted } : {});
    } catch (err) {
      logger.error({ err: err.message }, 'voice note send failed');
      return null;
    }
  }
  async function sendDocument(jid, { buffer, fileName, mimetype = 'application/pdf' }, { quoted, caption } = {}) {
    if (!sock || !connected) return null;
    try {
      const content = { document: buffer, fileName, mimetype, ...(caption ? { caption } : {}) };
      return await sock.sendMessage(jid, content, quoted ? { quoted } : {});
    } catch (err) {
      logger.error({ err: err.message }, 'document send failed');
      return null;
    }
  }

  /**
   * The document attached to this message, or to the message it replies to:
   * { buffer, mimetype, fileName } | { error: 'too_big' } | null.
   */
  async function downloadDocument(msg, maxBytes = 20 * 1024 * 1024) {
    const own = unwrapMessage(msg?.message);
    const quoted = quotedInfoOf(msg);
    let target = null;
    let doc = null;
    if (own?.documentMessage) {
      doc = own.documentMessage;
      target = { ...msg, message: own };
    } else if (quoted?.unwrapped?.documentMessage) {
      doc = quoted.unwrapped.documentMessage;
      target = {
        key: { remoteJid: msg.key?.remoteJid, id: quoted.stanzaId, participant: quoted.participant },
        message: quoted.unwrapped,
      };
    }
    if (!doc) return null;
    const declared = Number(doc.fileLength ?? 0);
    if (declared > maxBytes) return { error: 'too_big' };
    try {
      const buffer = await downloadMediaMessage(target, 'buffer', {}, { logger: baileysLogger, reuploadRequest: sock?.updateMediaMessage });
      if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
      if (buffer.length > maxBytes) return { error: 'too_big' };
      return { buffer, mimetype: doc.mimetype || '', fileName: doc.fileName || doc.title || 'document' };
    } catch (err) {
      logger.warn({ err: err.message }, 'document download failed');
      return null;
    }
  }

  async function download(target, mimeType) {
    try {
      const buf = await downloadMediaMessage(target, 'buffer', {}, {
        logger: baileysLogger,
        reuploadRequest: sock?.updateMediaMessage,
      });
      if (!Buffer.isBuffer(buf) || !buf.length || buf.length > MAX_IMAGE_BYTES) return null;
      return { mimeType: mimeType || 'image/jpeg', base64: buf.toString('base64') };
    } catch (err) {
      logger.warn({ err: err.message }, 'image download failed');
      return null;
    }
  }

  /** Images on this message and/or the message it replies to. */
  /** The message this one replies to, as something downloadMediaMessage accepts. */
  function quotedTarget(msg, quoted) {
    return { key: { remoteJid: msg.key?.remoteJid, id: quoted.stanzaId, participant: quoted.participant }, message: quoted.unwrapped };
  }

  async function downloadBuffer(target, max) {
    try {
      const buf = await downloadMediaMessage(target, 'buffer', {}, {
        logger: baileysLogger,
        reuploadRequest: sock?.updateMediaMessage,
      });
      if (!Buffer.isBuffer(buf) || !buf.length || buf.length > max) return null;
      return buf;
    } catch (err) {
      logger.warn({ err: err.message }, 'media download failed');
      return null;
    }
  }

  /**
   * The voice note on this message, else on the one it replies to:
   * { mimeType, base64, seconds } | { error: 'too_long' } | null.
   */
  async function extractAudio(msg) {
    const own = unwrapMessage(msg.message);
    const quoted = quotedInfoOf(msg);
    const ownAudio = audioOf(own);
    const quotedAudio = quoted?.hasAudio ? audioOf(quoted.unwrapped) : null;
    const audio = ownAudio || quotedAudio;
    if (!audio) return null;
    if (audio.seconds > MAX_AUDIO_SECONDS) return { error: 'too_long' };
    const target = ownAudio ? { ...msg, message: own } : quotedTarget(msg, quoted);
    const buf = await downloadBuffer(target, MAX_AUDIO_BYTES);
    return buf ? { mimeType: audio.mimeType, base64: buf.toString('base64'), seconds: audio.seconds } : null;
  }

  /** Raw bytes of the picture on this message, else the one it replies to (for stickers). */
  async function imageBuffer(msg) {
    const own = unwrapMessage(msg.message);
    const quoted = quotedInfoOf(msg);
    if (own.imageMessage) return downloadBuffer({ ...msg, message: own }, MAX_IMAGE_BYTES * 2);
    if (quoted?.unwrapped?.imageMessage) return downloadBuffer(quotedTarget(msg, quoted), MAX_IMAGE_BYTES * 2);
    return null;
  }

  async function extractImages(msg) {
    const out = [];
    const quoted = quotedInfoOf(msg);
    if (quoted?.hasImage) {
      const img = await download(
        {
          key: { remoteJid: msg.key?.remoteJid, id: quoted.stanzaId, participant: quoted.participant },
          message: quoted.unwrapped,
        },
        visualOf(quoted.unwrapped)?.mimeType,
      );
      if (img) out.push(img);
    }
    const own = unwrapMessage(msg.message);
    const ownVisual = visualOf(own);
    if (ownVisual) {
      const img = await download({ ...msg, message: own }, ownVisual.mimeType);
      if (img) out.push(img);
    }
    return out;
  }

  return {
    connect, reply, react, markRead, startTyping, sendDocument, sendImage, downloadDocument, sendSticker, sendVoice, downloadSticker, extractImages, extractAudio, imageBuffer, botNumbers,
    isConnected: () => connected,
  };
}
