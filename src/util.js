/** WhatsApp message helpers: JIDs, unwrapping, text, quotes, mentions. */
import { normalizeNumber } from './config.js';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function randomBetween(min, max) {
  return Math.floor(min + Math.random() * (max - min + 1));
}

export function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

export function isGroupJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@g.us');
}

/** "233200000000:12@s.whatsapp.net" -> "233200000000" */
export function jidDigits(jid) {
  if (!jid) return '';
  return normalizeNumber(String(jid).split('@')[0].split(':')[0]);
}

/**
 * Every identifier WhatsApp may have used for a message's sender. WhatsApp is
 * moving from phone-number JIDs to opaque LIDs, and Baileys exposes the phone
 * form in different fields, so matching compares against the whole set.
 */
export function senderIdentifiers(msg) {
  const key = msg?.key ?? {};
  const candidates = [
    key.participant,
    key.participantAlt,
    key.participantPn,
    key.senderPn,
    key.remoteJidAlt,
    isGroupJid(key.remoteJid) ? null : key.remoteJid,
    msg?.participant,
  ];
  const out = new Set();
  for (const c of candidates) {
    const d = jidDigits(c);
    if (d) out.add(d);
  }
  return [...out];
}

export function senderJid(msg) {
  const key = msg?.key ?? {};
  return key.participant || key.participantAlt || key.remoteJid || '';
}

/** Peel off ephemeral / view-once / edited wrappers. */
export function unwrapMessage(m) {
  let curr = m;
  for (let i = 0; i < 8 && curr && typeof curr === 'object'; i += 1) {
    const next =
      curr.ephemeralMessage?.message ||
      curr.viewOnceMessage?.message ||
      curr.viewOnceMessageV2?.message ||
      curr.viewOnceMessageV2Extension?.message ||
      curr.documentWithCaptionMessage?.message ||
      curr.editedMessage?.message?.protocolMessage?.editedMessage;
    if (!next) break;
    curr = next;
  }
  return curr || {};
}

export function messageText(msg) {
  const m = unwrapMessage(msg?.message ?? msg);
  return String(
    m.conversation ||
      m.extendedTextMessage?.text ||
      m.imageMessage?.caption ||
      m.videoMessage?.caption ||
      m.documentMessage?.caption ||
      '',
  ).trim();
}

/**
 * An edit of an earlier message: { originalId, message, text } or null.
 * WhatsApp sends it as a protocol message (type 14, MESSAGE_EDIT), sometimes
 * wrapped in editedMessage, pointing at the original message's id.
 */
export function editInfo(msg) {
  const m = msg?.message ?? {};
  const proto = m.protocolMessage ?? m.editedMessage?.message?.protocolMessage;
  if (!proto || Number(proto.type) !== 14 || !proto.editedMessage) return null;
  const message = unwrapMessage(proto.editedMessage);
  return { originalId: proto.key?.id ?? '', message, text: messageText({ message }) };
}

/** Lowercase letters and digits only: "Hiii!" and "hiii" are the same text. */
const bare = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** A typo fix or punctuation change rather than a new meaning. */
export function tinyEdit(before, after) {
  const a = bare(before);
  const b = bare(after);
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 3) return false;
  // Edit distance (two rows), small strings only.
  if (a.length > 400 || b.length > 400) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  const dist = prev[b.length];
  return dist <= 2 && dist <= Math.max(a.length, b.length) * 0.15;
}

export function contextInfoOf(msg) {
  const m = unwrapMessage(msg?.message ?? msg);
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    null
  );
}

/**
 * The picture in an already-unwrapped message: a photo, or a still sticker
 * (animated stickers are skipped). Returns { kind, node, mimeType } or null.
 */
export function visualOf(m) {
  if (m?.imageMessage) return { kind: 'image', node: m.imageMessage, mimeType: m.imageMessage.mimetype || 'image/jpeg' };
  if (m?.stickerMessage && !m.stickerMessage.isAnimated) {
    return { kind: 'sticker', node: m.stickerMessage, mimeType: 'image/webp' };
  }
  return null;
}

/** The voice note / audio in an already-unwrapped message, or null. */
export function audioOf(m) {
  const a = m?.audioMessage;
  if (!a) return null;
  return { node: a, mimeType: String(a.mimetype || 'audio/ogg').split(';')[0], seconds: Number(a.seconds) || 0, voiceNote: Boolean(a.ptt) };
}

export function hasAudio(msg) {
  return Boolean(audioOf(unwrapMessage(msg?.message ?? msg)));
}

export function hasImage(msg) {
  return Boolean(visualOf(unwrapMessage(msg?.message ?? msg)));
}

/** "image" | "sticker" | null for the message itself. */
export function visualKind(msg) {
  return visualOf(unwrapMessage(msg?.message ?? msg))?.kind ?? null;
}

/** Details of the message this one replies to, or null. */
export function quotedInfoOf(msg) {
  const ctx = contextInfoOf(msg);
  if (!ctx?.quotedMessage) return null;
  const unwrapped = unwrapMessage(ctx.quotedMessage);
  return {
    text: messageText({ message: unwrapped }),
    hasImage: Boolean(visualOf(unwrapped)),
    hasAudio: Boolean(audioOf(unwrapped)),
    visualKind: visualOf(unwrapped)?.kind ?? null,
    participant: ctx.participant || '',
    stanzaId: ctx.stanzaId || '',
    unwrapped,
  };
}

export function mentionedJids(msg) {
  return contextInfoOf(msg)?.mentionedJid ?? [];
}

export function truncate(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function monthKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** Does `text` contain any alias as a whole word (case-insensitive)? */
export function callsBotByName(text, aliases) {
  const lower = String(text ?? '').toLowerCase();
  return aliases.some((alias) => {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u').test(lower);
  });
}

/** "dm me", "reply in my dm", "send it to my inbox", "tell me privately". */
export const PRIVATE_ASK = /\b((reply|answer|send|text|message|tell|respond|drop)\s+(me\s+)?(it\s+|that\s+|this\s+)?(in|to|via|through|on|inside)\s+(my\s+)?(dm|dms|inbox|pm|private)|(dm|pm|inbox)\s+me|(in|to|into)\s+my\s+(dm|dms|inbox)|privately|in\s+private)\b/i;
