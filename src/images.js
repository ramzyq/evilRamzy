/**
 * Image generation for !image / "evilramzy draw me ...": Cloudflare Workers
 * AI (Flux schnell, free daily allowance). Before anything is drawn, Gemini
 * checks the request against the bot's limits and turns it into a good
 * English prompt (the request may be in pidgin or twi).
 */
import { config } from './config.js';
import { logger } from './logger.js';

const MODEL = '@cf/black-forest-labs/flux-1-schnell';
const TIMEOUT_MS = 60_000;

export const imageGenEnabled = () => Boolean(config.imageGen && config.cloudflare.accountId && config.cloudflare.apiToken);

// "draw me...", "generate an image of...", "make a logo for..." said in chat.
const DRAW_INTENT =
  /\b(draw|sketch|paint|illustrate)\b|\b(generate|create|make|design|produce|gimme|give me|send me|show me)\b.{0,30}\b(image|picture|pic|photo|drawing|art(work)?|illustration|logo|poster|flyer|wallpaper|portrait|cartoon|meme template)s?\b/i;

/** Does a chat message ask the bot to make a picture? */
export function wantsImage(text) {
  return DRAW_INTENT.test(String(text ?? ''));
}

// --- Daily cap (keeps the bot inside Cloudflare's free allowance) ---------------

let capDay = '';
let usedToday = 0;

/** Count one image against today's cap. False when the cap is reached. */
export function takeImageSlot(now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  if (day !== capDay) {
    capDay = day;
    usedToday = 0;
  }
  if (usedToday >= config.imageDailyLimit) return false;
  usedToday += 1;
  return true;
}

/** Give a slot back when nothing was made (refused or failed). */
export function returnImageSlot() {
  if (usedToday > 0) usedToday -= 1;
}

export function _resetImageCap() {
  capDay = '';
  usedToday = 0;
}

// --- Checking and writing the prompt --------------------------------------------

export const PROMPT_SCHEMA = {
  type: 'object',
  properties: {
    allowed: { type: 'boolean' },
    refusal: { type: 'string', description: 'if not allowed: a short, friendly, lowercase reply saying why. plain english unless the request itself was in pidgin or twi.' },
    prompt: { type: 'string', description: 'if allowed: the image prompt, in english.' },
  },
  required: ['allowed'],
};

/** What Gemini is asked before an image is made. */
export function promptCheckText(request) {
  return `someone in a ghanaian university whatsapp group asked a bot to make an image. their request (may be english, pidgin or twi):
"""
${String(request ?? '').slice(0, 1000)}
"""

decide if it's allowed, and if so write the prompt for an image model.

NOT allowed (allowed=false, with a short friendly refusal):
- nudity, sexual or sexualised content of anyone.
- anything involving minors in a sexual, violent or demeaning way.
- a realistic image of a real, identifiable person (a celebrity, politician, someone in the chat named by name). cartoons/caricatures of public figures doing something harmless are ok; nothing humiliating, sexual or deceptive.
- fake documents, ids, certificates, receipts, money, or anything made to deceive.
- graphic gore, hate symbols, or content mocking race, tribe, religion, disability, sexuality or gender.

allowed: everything else, including memes, jokes, fantasy, logos, posters, flyers, cartoons, scenery, food, animals, made-up characters.

if allowed: write one vivid english prompt (under 80 words) describing exactly what they asked for: the subject, setting, style (photo, cartoon, 3d, anime, flat illustration...), mood and colours. if they asked for text in the image (a flyer, a poster), include the exact words in quotes. ghanaian details (kente, trotro, jollof, accra streets) when the request suggests them.`;
}

/**
 * Check a request and write its prompt. `ask` is brain.askJson.
 * Returns { prompt } | { refusal } | { error: 'check' }.
 */
export async function prepareImage(request, ask) {
  const out = await ask(promptCheckText(request), PROMPT_SCHEMA, { maxOutputTokens: 400 });
  if (!out || typeof out.allowed !== 'boolean') return { error: 'check' };
  if (!out.allowed) return { refusal: String(out.refusal || "can't make that one").trim() };
  const prompt = String(out.prompt ?? '').trim();
  return prompt ? { prompt } : { error: 'check' };
}

// --- Making the image -------------------------------------------------------------

/**
 * Draw an image with Flux on Cloudflare Workers AI.
 * Returns { buffer, mimetype } | { error: 'auth' | 'quota' | 'blocked' | 'api' | 'timeout' }.
 */
export async function generateImage(prompt) {
  const { accountId, apiToken } = config.cloudflare;
  const started = Date.now();
  try {
    const resp = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${MODEL}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: String(prompt).slice(0, 2048), steps: 8 }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 || resp.status === 403) return { error: 'auth' };
    if (resp.status === 429) return { error: 'quota' };
    const message = JSON.stringify(data.errors ?? '');
    if (!resp.ok || !data.result?.image) {
      logger.warn({ status: resp.status, errors: message.slice(0, 300) }, 'image generation failed');
      if (/nsfw|safety|flagged/i.test(message)) return { error: 'blocked' };
      if (/neurons|daily|limit|quota/i.test(message)) return { error: 'quota' };
      return { error: 'api' };
    }
    const buffer = Buffer.from(data.result.image, 'base64');
    logger.info({ bytes: buffer.length, ms: Date.now() - started }, 'image generated');
    return { buffer, mimetype: 'image/jpeg' };
  } catch (err) {
    logger.warn({ err: err.message }, 'image generation failed');
    return { error: err.name === 'TimeoutError' ? 'timeout' : 'api' };
  }
}
