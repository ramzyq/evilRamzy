/**
 * The LLM side: builds the prompt from saved memory, calls Gemini (with
 * Google Search when allowed), and turns the raw output into what a person
 * would send: text bubbles, an optional reaction, and memory notes.
 */
import { config } from './config.js';
import { logger } from './logger.js';
import { addLore, loreFor, nameFor, recentLinesBy, remember, transcriptLines } from './memory.js';
import { BUBBLE_SPLIT, PASS_TOKEN, situationBrief, systemPrompt } from './persona.js';
import { store } from './store.js';
import { truncate } from './util.js';

export { nameFor, recentLinesBy, remember };

const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta/models';

function contextBlock(chatJid) {
  const out = [];
  const lore = loreFor(chatJid);
  out.push(
    lore.length
      ? `THINGS YOU REMEMBER about this chat:\n${lore.map((l) => `- ${l}`).join('\n')}`
      : 'THINGS YOU REMEMBER about this chat: nothing yet.',
  );
  const lines = transcriptLines(chatJid);
  out.push(
    lines.length
      ? `RECENT CHAT (oldest first):\n${lines.map((l) => `[${l.who}]: ${l.text}`).join('\n')}`
      : 'RECENT CHAT: (nothing before this)',
  );
  return out.join('\n\n');
}

/**
 * Harassment only blocks at the high end because roasting is the product.
 * Sexual content is loosened unless this person opted out; Google still
 * enforces its own non-configurable limits on top.
 */
function safetySettings(spicy) {
  return [
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: spicy ? 'BLOCK_ONLY_HIGH' : 'BLOCK_MEDIUM_AND_ABOVE' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
  ];
}

// --- Links --------------------------------------------------------------------

// Links from these hosts are never sent, whatever the search returns.
const BLOCKED_HOSTS = [
  'libgen', 'library.lol', 'z-lib', 'zlib', 'zlibrary', 'singlelogin', '1lib', 'b-ok', 'booksc',
  'annas-archive', 'pdfdrive', 'sci-hub', 'scihub', 'epdf.pub', 'dokumen.pub', 'ebin.pub',
  'vdoc.pub', 'pdfcoffee', 'oceanofpdf', 'ebookee', 'bookfrom.net', 'freepdfbook',
];

export function isBlockedUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return BLOCKED_HOSTS.some((b) => host.includes(b));
  } catch {
    return true;
  }
}

/** Grounding returns Google redirect URLs; follow one hop to the real address. */
async function resolveLink(uri) {
  if (!/grounding-api-redirect/.test(uri)) return uri;
  try {
    const resp = await fetch(uri, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5000) });
    return resp.headers.get('location') || uri;
  } catch {
    return uri;
  }
}

/** Real, filtered, de-duplicated source links from a grounded answer. */
export async function linksFrom(candidate, max = 3) {
  const chunks = candidate?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set();
  const out = [];
  for (const chunk of chunks) {
    if (!chunk.web?.uri) continue;
    const url = await resolveLink(chunk.web.uri);
    if (isBlockedUrl(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, title: chunk.web.title || new URL(url).hostname });
    if (out.length >= max) break;
  }
  return out;
}

// --- Request ------------------------------------------------------------------

export function buildRequest({ chatJid, situation, images = [], search = false }) {
  const parts = [{ text: `${contextBlock(chatJid)}\n\n${situationBrief(situation)}` }];
  for (const img of images) {
    parts.push({ inlineData: { mimeType: img.mimeType || 'image/jpeg', data: img.base64 } });
  }
  const generationConfig = {
    temperature: config.gemini.temperature,
    maxOutputTokens: config.gemini.maxOutputTokens,
  };
  // 2.5-series models "think" by default; a one-liner doesn't need it.
  if (/2\.5/.test(config.gemini.model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };

  const spicy = situation.spicy !== false && situation.flirt !== false;
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt() }] },
    contents: [{ role: 'user', parts }],
    generationConfig,
    safetySettings: safetySettings(spicy),
  };
  // The model decides on its own whether the turn actually needs a search.
  if (search && config.searchEnabled) body.tools = [{ google_search: {} }];
  return body;
}

// --- Output -------------------------------------------------------------------

/** Make one bubble read like a text, not like a chatbot. */
export function humanize(text) {
  let out = String(text ?? '').trim();
  const name = config.botName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  out = out.replace(new RegExp(`^\\[?(${name}|You)\\]?\\s*:\\s*`, 'i'), ''); // speaker labels
  out = out.replace(/^#+\s+/gm, ''); // markdown headings
  out = out.replace(/\*\*(.+?)\*\*/g, '*$1*'); // markdown bold -> whatsapp bold
  out = out.replace(/\s*—\s*/g, ', ').replace(/\s*–\s*/g, ' - '); // em/en dashes are an AI tell
  out = out.replace(/https?:\/\/[^\s)>\]]+/gi, (url) => (isBlockedUrl(url) ? '[link removed]' : url));
  return out.trim();
}

/**
 * Split raw model output into what gets sent.
 * Returns { pass, bubbles: string[], react: string|null, memos: string[] }.
 */
export function parseOutput(raw) {
  let text = String(raw ?? '');
  if (text.includes(PASS_TOKEN)) return { pass: true, bubbles: [], react: null, memos: [] };

  const memos = [];
  text = text.replace(/\[\[\s*remember\s*:\s*([^\]]+?)\s*\]\]/gi, (_, note) => {
    memos.push(note.trim());
    return '';
  });

  let react = null;
  text = text.replace(/\[\[\s*react\s*:\s*([^\]]+?)\s*\]\]/gi, (_, emoji) => {
    react ??= [...emoji.trim()].slice(0, 2).join('');
    return '';
  });

  // Leftover tags of any other kind never reach the chat.
  text = text.replace(/\[\[[^\]]*\]\]/g, '');

  let total = 0;
  const bubbles = text
    .split(BUBBLE_SPLIT)
    .map(humanize)
    .filter(Boolean)
    .slice(0, 3)
    .map((b) => {
      const room = Math.max(40, config.maxReplyChars - total);
      total += b.length;
      return truncate(b, room);
    });

  return { pass: false, bubbles, react, memos: memos.slice(0, 2) };
}

/**
 * Ask the model. Resolves to one of:
 *   { ok: true, bubbles, react, links } | { pass: true } | { ok: false, reason }
 * Memory notes are saved here, so callers never see them.
 */
export async function think({ chatJid, situation, images = [], search = false }) {
  if (!config.gemini.apiKey) return { ok: false, reason: 'no_key' };
  if (store.capReached()) return { ok: false, reason: 'cap' };

  try {
    const resp = await fetch(`${API_ROOT}/${encodeURIComponent(config.gemini.model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': config.gemini.apiKey },
      body: JSON.stringify(buildRequest({ chatJid, situation, images, search })),
      signal: AbortSignal.timeout(config.gemini.timeoutMs),
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      logger.error({ status: resp.status, err: data?.error?.message }, 'gemini request failed');
      return { ok: false, reason: resp.status === 429 ? 'quota' : 'api' };
    }
    store.recordTokens(data.usageMetadata?.totalTokenCount ?? 0);

    const candidate = data.candidates?.[0];
    if (data.promptFeedback?.blockReason || candidate?.finishReason === 'SAFETY') {
      return { ok: false, reason: 'blocked' };
    }
    const raw = (candidate?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
    if (!raw) return { ok: false, reason: 'empty' };

    const out = parseOutput(raw);
    for (const memo of out.memos) {
      if (addLore(chatJid, memo)) logger.info({ chatJid }, 'remembered something new');
    }
    if (out.pass) return { pass: true };

    const links = await linksFrom(candidate);
    if (links.length) logger.info({ links: links.length }, 'answer grounded with web results');
    if (!out.bubbles.length && !out.react && !links.length) return { ok: false, reason: 'empty' };
    return { ok: true, bubbles: out.bubbles, react: out.react, links };
  } catch (err) {
    const reason = err.name === 'TimeoutError' || err.name === 'AbortError' ? 'timeout' : 'network';
    logger.error({ err: err.message, reason }, 'gemini call errored');
    return { ok: false, reason };
  }
}
