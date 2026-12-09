/**
 * The LLM side: builds the prompt from saved memory, calls Gemini, runs its
 * tools, and turns the raw output into what a person would send: text
 * bubbles, a reaction, a sticker, links, and memory notes.
 *
 * Finding things:
 *   - GOOGLE_SEARCH=true: Gemini's built-in Google Search (needs billing).
 *   - BOOK_SEARCH (default on): a free find_free_books tool backed by
 *     OpenStax + Open Library, used whenever Google Search isn't available.
 *   - WEB_SEARCH (default on): a look_up tool (search.js) for facts, people,
 *     places and recent events: Wikipedia, Google News, and the whole web when
 *     a Tavily key is set, reading the best pages.
 */
import { findFreeBooks } from './books.js';
import { cleanBubbleLinks, keepLiveLinks, normalizeUrl, URL_RE } from './linkcheck.js';
import { headlinesForPrompt, todayLine } from './news.js';
import { plainMath } from './mathtext.js';
import { FOOTBALL_TOOL, footballTool, leagueSlug as leagueish } from './football.js';
import { BETTING_TOOL, argsFromText, bettingTool } from './betting.js';
import { GPA_TOOL, gpaTool } from './gpa.js';
import { lookUp } from './search.js';
import { config } from './config.js';
import { logger } from './logger.js';
import { addLesson, addLore, lessonsList, loreFor, nameFor, recentLinesBy, remember, transcriptLines } from './memory.js';
import { BUBBLE_SPLIT, PASS_TOKEN, explainPrompt, looksLikeRequest, readPrompt, situationBrief, systemPrompt, wantsLink } from './persona.js';
import { profileFor, profileText } from './learning.js';
import { stickerCandidates } from './stickers.js';
import { store } from './store.js';
import { truncate } from './util.js';

export { nameFor, recentLinesBy, remember };

const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta/models';
const MAX_TOOL_ROUNDS = 2;

function contextBlock(chatJid) {
  const out = [];
  const lessons = lessonsList();
  if (lessons.length) {
    out.push(`LESSONS (mistakes you made before, corrected by people: get these right everywhere, don't repeat the old mistake):
${lessons.map((l) => `- ${l}`).join('\n')}`);
  }
  const lore = loreFor(chatJid);
  out.push(
    lore.length
      ? `THINGS YOU REMEMBER about this chat:\n${lore.map((l) => `- ${l}`).join('\n')}`
      : 'THINGS YOU REMEMBER about this chat: nothing yet.',
  );
  const style = profileText(profileFor(chatJid));
  if (style) out.push(`HOW THIS GROUP TEXTS (learned from their chat):\n${style}`);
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
export function safetySettings(spicy) {
  return [
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: spicy ? 'BLOCK_ONLY_HIGH' : 'BLOCK_MEDIUM_AND_ABOVE' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
  ];
}

// --- Links --------------------------------------------------------------------

// Links from these hosts are never sent, whatever a search returns.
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

/** Real, filtered, de-duplicated source links from a Google-grounded answer. */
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

// --- Tools ----------------------------------------------------------------------

const BOOK_TOOL = {
  name: 'find_free_books',
  description:
    'Search legal free textbooks and books: OpenStax (modern university textbooks with free PDFs) and public-domain ' +
    'books on Open Library / Internet Archive. Use whenever someone wants a textbook, book or its PDF. ' +
    'Returns numbered results; recommend the right ones with [[link:N]].',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Book title and/or subject and author, e.g. "calculus volume 1" or "calculus made easy thompson".' },
    },
    required: ['query'],
  },
};

const LOOKUP_TOOL = {
  name: 'look_up',
  description:
    "Look something up: searches Wikipedia, news and the web and reads the best pages. Use it whenever you're not sure of a " +
    'fact or it may have changed: people, places, schools, events, prices, results, dates, anything recent, and especially ' +
    'Ghana-specific or niche things (NOT football scores/results/fixtures: use the football tool). Returns numbered sources with their text; answer from them. only if they asked for a link ' +
    'or source, cite the one to send with [[link:N]].',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'A short, specific search query. Say what kind of thing it is, in the words a page about it would use: ' +
          'a musician -> "NAME songs artist" (or "NAME spotify"), a school -> "NAME school admission", a place -> "NAME town ghana". ' +
          'e.g. "KNUST 2026 admission cut off points".',
      },
      recent: { type: 'boolean', description: 'true for news and current events (what happened, latest, today, this week).' },
    },
    required: ['query'],
  },
};

const googleSearchUsable = (situation) => config.googleSearch && !situation.searchDown;
const lookUpUsable = (situation) => config.webSearch && !googleSearchUsable(situation);

function toolsFor(search, situation) {
  // GPA maths is never left to the model: the calculator is offered whenever
  // the message is about grades, search or no search.
  if (!search) return situation.gpaAsk ? [{ functionDeclarations: [GPA_TOOL] }] : undefined;
  if (googleSearchUsable(situation) && !situation.gpaAsk) return [{ google_search: {} }];
  const declarations = situation.gpaAsk ? [GPA_TOOL] : [];
  if (config.bookSearch) declarations.push(BOOK_TOOL);
  if (lookUpUsable(situation)) declarations.push(LOOKUP_TOOL);
  declarations.push(FOOTBALL_TOOL, BETTING_TOOL);
  return declarations.length ? [{ functionDeclarations: declarations }] : undefined;
}

// Kinds where someone is talking to the bot, so it gets the date and headlines.
const ASKED = ['direct', 'dm', 'assist', 'find'];

// --- Request ------------------------------------------------------------------

/**
 * How to switch thinking off differs per model: most Flash models accept
 * thinkingBudget 0, some (e.g. 3.5 Flash-Lite) reject it but accept
 * thinkingLevel "minimal", and a few take neither. Start with the cheapest
 * and step down on a 400, remembering what worked for each model. Lite
 * models skip straight to "minimal" (measured: budget 0 is rejected).
 */
const THINKING_MODES = ['budget0', 'levelMinimal', 'levelLow', 'none'];
const thinkingMode = new Map(); // model -> index into THINKING_MODES

const initialThinkingMode = (model) => (/lite/i.test(model) ? 1 : 0);

function thinkingConfigFor(model) {
  switch (THINKING_MODES[thinkingMode.get(model) ?? initialThinkingMode(model)]) {
    case 'budget0':
      return { thinkingBudget: 0 };
    case 'levelMinimal':
      return { thinkingLevel: 'minimal' };
    case 'levelLow':
      return { thinkingLevel: 'low' };
    default:
      return null;
  }
}

function downgradeThinking(model) {
  const next = (thinkingMode.get(model) ?? initialThinkingMode(model)) + 1;
  if (next >= THINKING_MODES.length) return false;
  thinkingMode.set(model, next);
  return true;
}

export function generationConfigFor(model) {
  const generationConfig = {
    temperature: config.gemini.temperature,
    maxOutputTokens: config.gemini.maxOutputTokens,
  };
  const thinkingConfig = thinkingConfigFor(model);
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
  return generationConfig;
}

/**
 * Build a chat request. `extraContents` carries an in-progress tool exchange
 * (the model's function call and our function response).
 */
export function buildRequest({
  chatJid, situation, images = [], search = false, model = config.gemini.model, extraContents = [], toolsDone = false,
}) {
  const tools = toolsFor(search, situation);
  const asked = ASKED.includes(situation.kind);
  const brief = situationBrief({
    ...situation,
    webSearch: Boolean(search && googleSearchUsable(situation)),
    bookSearch: Boolean(search && !googleSearchUsable(situation) && config.bookSearch),
    lookUp: Boolean(search && lookUpUsable(situation)),
    today: todayLine(),
    headlines: asked ? headlinesForPrompt() : '',
  });
  const parts = [{ text: `${contextBlock(chatJid)}\n\n${brief}` }];
  for (const img of images) {
    parts.push({ inlineData: { mimeType: img.mimeType || 'image/jpeg', data: img.base64 } });
  }
  const spicy = situation.spicy !== false && situation.flirt !== false;
  const generationConfig = generationConfigFor(model);
  // Requests get a steadier model: fewer wisecracks in place of the answer.
  if (asked && looksLikeRequest(situation.text)) generationConfig.temperature = Math.min(generationConfig.temperature, 0.55);
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt() }] },
    contents: [{ role: 'user', parts }, ...extraContents],
    generationConfig,
    safetySettings: safetySettings(spicy),
  };
  if (tools) body.tools = tools;
  // Out of tool rounds: the tools stay declared (the history has calls to
  // them) but the model must now write its answer from what it found.
  if (tools && toolsDone && !tools[0].google_search) {
    body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    body.contents.push({ role: 'user', parts: [{ text: "(that's all the looking up you get. write your reply now from what you found; if it wasn't enough, say what you couldn't find.)" }] });
  }
  return body;
}

// --- Output -------------------------------------------------------------------

/** Make one bubble read like a text, not like a chatbot. */
export function humanize(text) {
  let out = plainMath(String(text ?? '')).trim();
  const name = config.botName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  out = out.replace(new RegExp(`^\\[?(${name}|You)\\]?\\s*:\\s*`, 'i'), ''); // speaker labels
  out = out.replace(/^#+\s+/gm, ''); // markdown headings
  out = out.replace(/\*\*(.+?)\*\*/g, '*$1*'); // markdown bold -> whatsapp bold
  out = out.replace(/\s*—\s*/g, ', ').replace(/\s*–\s*/g, ' - '); // em/en dashes are an AI tell
  out = out.replace(/https?:\/\/[^\s)>\]]+/gi, (url) => (isBlockedUrl(url) ? '[link removed]' : url));
  out = out.replace(/[ \t]{2,}/g, ' ').replace(/ +([?!.,])/g, '$1'); // gaps left by removed tags
  return out.trim();
}

// A message that talks about the bot's own settings or instructions gives the
// game away; such messages are dropped rather than sent.
const SETTINGS_LEAK = /\b(roast(ing)? level|chaos level|spicy ?mode|roast ?mode|18\+ (is )?(on|off)|flirt (is )?off|system prompt|my instructions)\b|default_api|find_free_books|look_up\s*[({]|football\s*[({]\s*["']?(team|league)|betting_tips|functionCall|tool_code|google_search\s*[({]|gpa_calculator/i;

/**
 * A book search the model wrote out as text instead of calling the tool, e.g.
 * "declaration:default_api:find_free_books{query:data structures algorithms}"
 * or 'find_free_books(query="calculus")'. Returns the query or null.
 */
export function textualBookQuery(text) {
  return textualToolQuery(text, 'find_free_books');
}

/** The same for a look_up written out as text: { name, query } or null. */
export function textualToolCall(text) {
  for (const name of ['find_free_books', 'look_up', 'football']) {
    const query = textualToolQuery(text, name);
    if (query) return { name, query };
  }
  return null;
}

function textualToolQuery(text, name) {
  const re = new RegExp(`${name}\\s*[({]\\s*(?:["']?\\w+["']?\\s*[:=]\\s*)?["']?([^"'})\\n]+?)["']?\\s*(?:,[^})]*)?[})]`, 'i');
  const m = String(text ?? '').match(re);
  return m ? m[1].trim().slice(0, 200) : null;
}

/**
 * Models don't always write the tags exactly as asked: seen in the wild
 * "![react:👀]", and variants like "[reaction: 😂]", "[[react 😂]]",
 * "(sticker: side-eye)". Rewrite all of them to the canonical [[kind:value]]
 * form so they're acted on instead of leaking into the chat as text.
 */
export function normalizeTags(text) {
  return String(text ?? '').replace(
    /!?(?:\[{1,2}|\()\s*(react(?:ion)?|sticker|remember|learn|link)\b\s*[:=]?\s*([^\[\]()]*?)\s*(?:\]{1,2}|\))/gi,
    (_, kind, value) => {
      const k = kind.toLowerCase().startsWith('react') ? 'react' : kind.toLowerCase();
      return `[[${k}:${value}]]`;
    },
  );
}

/** The first emoji in a string (with its modifiers), or null. */
export function firstEmoji(value) {
  const match = String(value ?? '').match(/\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*/u);
  return match ? match[0] : null;
}

/**
 * Split raw model output into what gets sent.
 * Returns { pass, bubbles, react, stickerWant, linkRefs, memos }.
 */
export function parseOutput(raw) {
  let text = normalizeTags(String(raw ?? ''));
  if (text.includes(PASS_TOKEN)) return { pass: true, bubbles: [], react: null, stickerWant: null, linkRefs: [], memos: [], lessons: [] };

  const lessons = [];
  text = text.replace(/\[\[\s*learn\s*:\s*([^\]]+?)\s*\]\]/gi, (_, note) => {
    lessons.push(note.trim());
    return '';
  });
  const memos = [];
  text = text.replace(/\[\[\s*remember\s*:\s*([^\]]+?)\s*\]\]/gi, (_, note) => {
    memos.push(note.trim());
    return '';
  });

  let react = null;
  text = text.replace(/\[\[\s*react\s*:\s*([^\]]*?)\s*\]\]/gi, (_, value) => {
    react ??= firstEmoji(value); // a word like "laugh" can't be a WhatsApp reaction
    return '';
  });

  // [[sticker: the reaction wanted]] - the actual sticker is picked afterwards
  // to match the finished reply (pickSticker).
  let stickerWant = null;
  text = text.replace(/\[\[\s*sticker\s*(?::\s*([^\]]*?))?\s*\]\]/gi, (_, want) => {
    stickerWant ??= (want ?? '').trim() || 'whatever fits the reply';
    return '';
  });

  const linkRefs = [];
  text = text.replace(/\[\[\s*link\s*:\s*(\d+)\s*\]\]/gi, (_, n) => {
    linkRefs.push(Number(n));
    return '';
  });

  // Leftover tags of any other kind never reach the chat, nor do empty
  // bracket scraps like "[][]" from half-written tags, nor tool calls the
  // model wrote out as text (the search itself is run separately).
  text = text
    .replace(/```(?:tool_code|tool_call|python)?[^`]*?(?:find_free_books|look_up|football|betting_tips|gpa_calculator|default_api|google_search)[\s\S]*?```/gi, '')
    .replace(/(?:declaration\s*:\s*)?(?:default_api\s*[:.]\s*)?(?:find_free_books|look_up|football|betting_tips)\s*[({][^})]*[})]/gi, '')
    .replace(/\[\[[^\]]*\]\]/g, '')
    .replace(/\[\s*\]/g, '');

  let total = 0;
  // The model is told to use "|||" but sometimes writes "||" (or "| | |"):
  // any run of two or more bars splits, so bars never reach the chat.
  const bubbles = text
    .split(BUBBLE_SPLIT_RE)
    .map((b) => b.replace(/^\s*\|\s*|\s*\|\s*$/g, ''))
    .map(humanize)
    .filter(Boolean)
    .filter((b) => !SETTINGS_LEAK.test(b))
    .slice(0, 3)
    .map((b) => {
      const room = Math.max(40, config.maxReplyChars - total);
      total += b.length;
      return truncate(b, room);
    });

  return { pass: false, bubbles, react, stickerWant, linkRefs, memos: memos.slice(0, 2), lessons: lessons.slice(0, 1) };
}

/** Pick the book results to attach: the ones the model cited, else the top two. */
export function chooseBookLinks(results, linkRefs) {
  const cited = linkRefs.map((n) => results[n - 1]).filter(Boolean);
  // Uncited books still go out (that's what was asked for); uncited look-up
  // sources don't: the answer itself is the point there.
  const chosen = cited.length ? cited : results.filter((r) => !r.web).slice(0, 2);
  return [...new Set(chosen)]
    .filter((b) => b.url && !isBlockedUrl(b.url))
    .slice(0, 3)
    .map((b) => ({ url: b.url, title: b.title, pdf: b.pdf && !isBlockedUrl(b.pdf) ? b.pdf : null }));
}

// "|||" as the model is told, plus the "||" / "| | |" it sometimes writes.
const BUBBLE_SPLIT_RE = /\s*\|(?:\s*\|)+\s*/;

// --- Calling Gemini -------------------------------------------------------------

/**
 * One generateContent call. `makeBody(model)` builds the request; `signal`
 * lets a race cancel the loser. Returns { data } or
 * { error: { status, message, retryable } }. A 400 caused by the thinking
 * setting is retried here with the next mode.
 */
async function callModel(model, makeBody, signal, timeoutMs = config.gemini.timeoutMs) {
  for (;;) {
    let resp;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      resp = await fetch(`${API_ROOT}/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': config.gemini.apiKey },
        body: JSON.stringify(makeBody(model)),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (err) {
      if (signal?.aborted) return { error: { status: 'cancelled', message: 'lost the race', retryable: false } };
      const timeout = err.name === 'TimeoutError' || err.name === 'AbortError';
      return { error: { status: timeout ? 'timeout' : 'network', message: err.cause?.code ?? err.message, retryable: true } };
    }
    const data = await resp.json().catch(() => ({}));
    if (resp.ok) return { data };

    const message = data?.error?.message ?? `HTTP ${resp.status}`;
    if (resp.status === 400 && /invalid argument|thinking/i.test(message) && downgradeThinking(model)) {
      logger.info({ model, mode: THINKING_MODES[thinkingMode.get(model)] }, 'model rejected thinking setting, retrying');
      continue;
    }
    // Overloaded (503), rate-limited (429), retired for new users (404) or a
    // server hiccup: worth trying the other model.
    const retryable = [404, 429, 500, 503, 504].includes(resp.status);
    return { error: { status: resp.status, message, retryable } };
  }
}

// --- Model health -------------------------------------------------------------
// A model that just failed or was slow starts second for a while, so one
// overloaded model doesn't add its delay to every reply.

const HEALTH_WINDOW_MS = 2 * 60 * 1000;
const health = new Map(); // model -> { badUntil }

function noteResult(model, { ok, ms }) {
  const slow = ok && ms > config.gemini.hedgeMs;
  if (!ok || slow) health.set(model, { badUntil: Date.now() + HEALTH_WINDOW_MS });
  else health.delete(model);
}

const isHealthy = (model) => (health.get(model)?.badUntil ?? 0) < Date.now();

/** Configured models, healthy ones first (main model first among equals). */
export function modelOrder() {
  const models = [config.gemini.model, config.gemini.fallbackModel].filter((m, i, all) => m && all.indexOf(m) === i);
  return [...models.filter(isHealthy), ...models.filter((m) => !isHealthy(m))];
}

/** For tests. */
export function _resetModelHealth() {
  health.clear();
  thinkingMode.clear();
}

/**
 * Ask the first model; if it fails, or hasn't answered within hedgeMs, ask
 * the second one too and take whichever answers first. The slower request
 * is cancelled. Errors only come back when no model could answer.
 *
 * Long jobs (document generation) pass a bigger timeoutMs, a hedgeMs that
 * effectively disables racing, and slowIsFine so a long answer doesn't mark
 * the model as unhealthy.
 */
export async function callWithFallback(
  makeBody,
  { timeoutMs = config.gemini.timeoutMs, hedgeMs = config.gemini.hedgeMs, slowIsFine = false } = {},
) {
  const [first, second] = modelOrder();

  return new Promise((resolve) => {
    let done = false;
    let running = 0;
    let secondStarted = !second;
    let lastError = null;
    const racers = [];

    const finish = (value, winner = null) => {
      if (done) return;
      done = true;
      clearTimeout(hedgeTimer);
      for (const r of racers) {
        // A model that was still thinking when the other one answered was too
        // slow: it goes second for a while.
        if (winner && r.model !== winner && !r.settled) noteResult(r.model, { ok: false });
        r.ctrl.abort();
      }
      resolve(value);
    };

    const start = (model) => {
      running += 1;
      const racer = { model, ctrl: new AbortController(), settled: false };
      racers.push(racer);
      const t0 = Date.now();
      callModel(model, makeBody, racer.ctrl.signal, timeoutMs).then((result) => {
        racer.settled = true;
        running -= 1;
        if (done) return;
        if (result.data) {
          noteResult(model, { ok: true, ms: slowIsFine ? 0 : Date.now() - t0 });
          if (model !== config.gemini.model) logger.info({ model, ms: Date.now() - t0 }, 'answered by the other model');
          finish({ data: result.data }, model);
          return;
        }
        lastError = result.error;
        noteResult(model, { ok: false });
        logger.error({ model, status: lastError.status, err: lastError.message }, 'gemini request failed');
        if (lastError.retryable && !secondStarted) {
          secondStarted = true;
          start(second);
        } else if (running === 0 && (secondStarted || !lastError.retryable)) {
          finish({ error: lastError });
        }
      });
    };

    const hedgeTimer = second
      ? setTimeout(() => {
          if (done || secondStarted) return;
          logger.info({ slow: first, also: second }, 'first model is slow, asking the other one too');
          secondStarted = true;
          start(second);
        }, hedgeMs)
      : null;

    start(first);
  });
}

export function reasonFor(status) {
  if (status === 429) return 'quota';
  if (status === 'timeout') return 'timeout';
  if (status === 503) return 'overloaded'; // Google: "high demand"
  if (status === 'network') return 'offline'; // couldn't reach Google at all
  return 'api';
}

/**
 * Run the function calls in a model turn. Returns [functionResponse parts,
 * linkable results]. `offset` continues the [[link:N]] numbering from
 * earlier rounds, so every number the model sees means one thing.
 */
async function runTools(calls, offset0 = 0, situation = {}, cards = []) {
  const parts = [];
  const books = [];
  for (const call of calls) {
    let response;
    if (call.name === LOOKUP_TOOL.name) {
      const query = String(call.args?.query ?? '').slice(0, 200);
      const sources = query ? await lookUp(query, { recent: Boolean(call.args?.recent) }) : [];
      const offset = offset0 + books.length;
      // Google News links are long redirect pages, useless as a link in chat.
      books.push(...sources.map((s) => ({ url: /news\.google\.com/.test(s.url ?? '') ? '' : s.url, title: s.title, web: true })));
      response = {
        sources: sources.map((s) => ({ n: offset + s.n, kind: s.kind, title: s.title, ...(s.text ? { text: s.text } : {}) })),
        note: sources.length
          ? 'answer from these sources, in your own words and your usual style. prefer the newest for anything that changes. ' +
            "if they're about something else (a different person with the same name, say), look_up once more with different, more specific words " +
            "(e.g. add songs/artist/spotify for a musician). if still nothing, say you couldn't find it rather than guessing. " +
            "cite a source with [[link:n]] only if they asked for a link, a source or where to find it; otherwise no citations."
          : "nothing found. try once more with different, more specific words; if still nothing, say plainly you couldn't find it and ask for a detail " +
            "that would help (a song, where they heard of it). don't make anything up.",
      };
    } else if (call.name === FOOTBALL_TOOL.name) {
      response = await footballTool(call.args ?? {});
    } else if (call.name === BETTING_TOOL.name) {
      // Live games: only where the admin allowed them, or the admin is asking.
      // What they said wins over what the model passed: a league, live games, the odds.
      response = await bettingTool({ ...(call.args ?? {}), ...argsFromText(situation.text) }, { allowLive: Boolean(situation.liveOk) });
      // A slip is long and exact: it goes out as its own message, word for
      // word, instead of squeezed into (and cut off in) the chat reply.
      if (response.text) {
        cards.push({ text: `${response.text}\n\n_estimates, not guarantees. only stake what you can lose._`, slip: response.slip ?? null });
        response = {
          sent_separately: response.text,
          note: 'the text above is sent to them as its own message right after your reply, exactly as it is. do NOT list or repeat the picks. ' +
            'write one or two short lines in your usual style (e.g. what you looked at, the total odds or the standout pick), and say once, briefly, that nothing is guaranteed.',
        };
      }
    } else if (call.name === GPA_TOOL.name) {
      // Grades are personal: worked out and handed back, never logged or kept.
      response = gpaTool(call.args ?? {});
      logger.info('gpa calculated');
    } else if (call.name === BOOK_TOOL.name) {
      const query = String(call.args?.query ?? '').slice(0, 200);
      const found = query ? await findFreeBooks(query) : [];
      logger.info({ query, results: found.length }, 'book search');
      const offset = offset0 + books.length;
      books.push(...found);
      response = {
        results: found.map((b, i) => ({ n: offset + i + 1, title: b.title, source: b.source, has_pdf: Boolean(b.pdf) })),
        note: found.length
          ? 'cite the ones you recommend with [[link:n]]; the links (and the pdf when there is one) are sent for you.'
          : 'nothing legal and free found. say so, suggest the library or a free alternative textbook on the subject.',
      };
    } else {
      response = { error: `unknown tool ${call.name}` };
    }
    parts.push({ functionResponse: { name: call.name, ...(call.id ? { id: call.id } : {}), response } });
  }
  return [parts, books];
}

/**
 * Ask the model. Resolves to one of:
 *   { ok: true, bubbles, react, sticker, links, cards } | { pass: true } | { ok: false, reason }
 * (cards: long tool output, e.g. a betting slip, to send as it is after the bubbles)
 * Memory notes are saved here, so callers never see them.
 */
export async function think({ chatJid, situation, images = [], search = false }) {
  if (!config.gemini.apiKey) return { ok: false, reason: 'no_key' };
  if (store.capReached()) return { ok: false, reason: 'cap' };

  let sit = situation;
  const extraContents = [];
  const bookResults = [];
  const cards = []; // tool texts sent as they are (betting slips)
  let data;

  for (let round = 0; ; round += 1) {
    const allowTools = round < MAX_TOOL_ROUNDS;
    let result = await callWithFallback((model) =>
      buildRequest({ chatJid, situation: sit, images, search: search && (allowTools || extraContents.length > 0), model, extraContents, toolsDone: !allowTools }),
    );

    // Google Search has its own quota (none on new free-tier projects). Fall
    // back to the free book tool instead of going silent.
    if (!result.data && search && googleSearchUsable(sit) && result.error?.status === 429) {
      logger.warn('google search quota exhausted or unavailable, using free book search instead');
      sit = { ...sit, searchDown: true };
      result = await callWithFallback((model) =>
        buildRequest({ chatJid, situation: sit, images, search: search && (allowTools || extraContents.length > 0), model, extraContents, toolsDone: !allowTools }),
      );
    }
    if (!result.data) return { ok: false, reason: reasonFor(result.error?.status) };
    data = result.data;
    store.recordTokens(data.usageMetadata?.totalTokenCount ?? 0);

    const content = data.candidates?.[0]?.content;
    const calls = (content?.parts ?? []).filter((p) => p.functionCall).map((p) => p.functionCall);

    // Light models sometimes *write* the tool call as text instead of making
    // it ("declaration:default_api:find_free_books{query:...}"). Run it anyway
    // and give the results back as a normal message, so the reply is real.
    if (!calls.length && allowTools && search) {
      const text = (content?.parts ?? []).map((p) => p.text ?? '').join('');
      const written = textualToolCall(text);
      if (written?.name === LOOKUP_TOOL.name && lookUpUsable(sit)) {
        logger.warn({ query: written.query }, 'model wrote the look-up as text, running it for real');
        const [responseParts, found] = await runTools([{ name: LOOKUP_TOOL.name, args: { query: written.query } }], bookResults.length);
        bookResults.push(...found);
        const { sources = [], note = '' } = responseParts[0].functionResponse.response;
        const listing = sources.length
          ? sources.map((s) => `${s.n}. ${s.title}${s.text ? `\n${s.text}` : ''}`).join('\n\n')
          : 'nothing found.';
        extraContents.push(
          { role: 'model', parts: [{ text: `(looked up "${written.query}")` }] },
          {
            role: 'user',
            parts: [{ text: `look-up results for "${written.query}":\n${listing}\n\n${note}\nnow write your actual reply to the person. never write tool calls or code-like text.` }],
          },
        );
        continue;
      }
      if (written?.name === FOOTBALL_TOOL.name) {
        logger.warn({ team: written.query }, 'model wrote the football call as text, running it for real');
        const res = await footballTool(leagueish(written.query) ? { league: written.query } : { team: written.query });
        extraContents.push(
          { role: 'model', parts: [{ text: `(checked football: ${written.query})` }] },
          { role: 'user', parts: [{ text: `football data:\n${res.text ?? res.error}\n${res.note ?? ''}\nnow write your actual reply to the person. never write tool calls or code-like text.` }] },
        );
        continue;
      }
      const query = written?.name === BOOK_TOOL.name && config.bookSearch ? written.query : null;
      if (query) {
        logger.warn({ query }, 'model wrote the book search as text, running it for real');
        const offset = bookResults.length;
        const [, books] = await runTools([{ name: BOOK_TOOL.name, args: { query } }], offset);
        bookResults.push(...books);
        const listing = books.length
          ? books.map((b, i) => `${offset + i + 1}. ${b.title} (${b.source})${b.pdf ? ' [pdf]' : ''}`).join('\n')
          : 'nothing legal and free found.';
        extraContents.push(
          { role: 'model', parts: [{ text: `(searched free books for "${query}")` }] },
          {
            role: 'user',
            parts: [{
              text: `book search results for "${query}":\n${listing}\n\nnow write your actual reply to the person. ` +
                'cite the ones you recommend with [[link:n]] (links and pdfs are sent for you). ' +
                "if nothing fits, recommend well-known books on it by name and say they're not free. never write tool calls or code-like text.",
            }],
          },
        );
        continue;
      }
    }
    if (!calls.length || !allowTools) break;

    // Echo the model's turn back unchanged (it may carry thought signatures),
    // then answer its calls.
    const [responseParts, books] = await runTools(calls, bookResults.length, sit, cards);
    bookResults.push(...books);
    extraContents.push(content, { role: 'user', parts: responseParts });
  }

  const candidate = data.candidates?.[0];
  if (data.promptFeedback?.blockReason || candidate?.finishReason === 'SAFETY') {
    return { ok: false, reason: 'blocked' };
  }
  const raw = (candidate?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
  if (!raw) return { ok: false, reason: 'empty' };

  const out = parseOutput(raw);
  for (const lesson of out.lessons) {
    if (addLesson(lesson, sit.speaker)) logger.info({ lesson }, 'learned a correction');
  }
  for (const memo of out.memos) {
    if (addLore(chatJid, memo)) logger.info({ chatJid }, 'remembered something new');
  }
  if (out.pass) return { pass: true };

  // Links only go out when the message asked for one (or it was !find / !book).
  const linkWanted = situation.kind === 'find' || wantsLink(situation.text);
  const found = bookResults.length ? chooseBookLinks(bookResults, out.linkRefs) : await linksFrom(candidate);
  // Links may only come from somewhere real (results, a page read, the chat),
  // and every one is opened first: made-up and dead links never go out.
  const allowed = new Set(
    [
      ...bookResults.map((r) => r.url),
      ...found.map((l) => l.url),
      ...[situation.text, situation.quoted?.text, situation.page].flatMap((t) => String(t ?? '').match(URL_RE) ?? []),
    ]
      .filter(Boolean)
      .map(normalizeUrl),
  );
  const bubbles = await cleanBubbleLinks(out.bubbles, allowed);
  const links = linkWanted ? await keepLiveLinks(found) : [];
  if (links.length) logger.info({ links: links.length }, 'answer comes with links');
  if (!bubbles.length && !out.react && !out.stickerWant && !links.length && !cards.length) return { ok: false, reason: 'empty' };
  return { ok: true, bubbles, react: out.react, stickerWant: out.stickerWant, links, cards };
}

/**
 * Step two of a sticker reply: with the reply already written, choose the
 * sticker from the whole stash whose label best fits what was said, the
 * message being answered and the reaction the model asked for. Returns a
 * sticker id or null when nothing fits well. Never throws.
 */
export async function pickSticker({ chatJid, message = '', reply = '', want = '' }) {
  try {
    const candidates = stickerCandidates(chatJid, `${want} ${reply} ${message}`);
    if (!candidates.length || !config.gemini.apiKey || store.capReached()) return null;

    const prompt = [
      'you choose a whatsapp sticker to send right after a reply in a ghanaian group chat.',
      '',
      `message being answered: "${truncate(message || '(none)', 300)}"`,
      `the reply that was just sent: "${truncate(reply || '(no text, the sticker is the whole reply)', 400)}"`,
      `reaction wanted: "${truncate(want, 120)}"`,
      '',
      'stickers (id: label):',
      ...candidates.map((c) => `${c.id}: ${c.desc}${c.uses >= 3 ? ' (already sent a lot)' : ''}`),
      '',
      'pick the ONE sticker whose label best matches the meaning and vibe of the reply and the reaction wanted.',
      '- a label about a specific person or inside joke only fits if that person or joke is in the message or the reply.',
      '- prefer stickers not marked "already sent a lot" unless one is clearly the perfect fit.',
      '- if none genuinely fits, answer NONE. a wrong sticker is worse than no sticker.',
      'answer with only the id (like s12) or NONE.',
    ].join('\n');

    const { data } = await callWithFallback((model) => ({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { ...generationConfigFor(model), temperature: 0.2, maxOutputTokens: 20 },
    }));
    if (!data) return null;
    store.recordTokens(data.usageMetadata?.totalTokenCount ?? 0);
    const answer = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
    const id = answer.match(/\bs\d+\b/i)?.[0]?.toLowerCase();
    const chosen = id && candidates.some((c) => c.id === id) ? id : null;
    logger.info({ want, chosen: chosen ?? 'none' }, 'sticker picked');
    return chosen;
  } catch (err) {
    logger.warn({ err: err.message }, 'sticker pick failed');
    return null;
  }
}

// --- !explain ---------------------------------------------------------------------

const EXPLAIN_MAX_TOKENS = 2500;
const WHATSAPP_CHUNK = 3000; // characters per message; long explanations are split

/** Markdown the model may still use -> WhatsApp formatting. Code blocks are left alone. */
export function toWhatsAppFormat(text) {
  return plainMath(String(text ?? ''))
    .split(/(```[\s\S]*?```)/g)
    .map((part, i) => {
      if (i % 2 === 1) return part; // inside a code block
      return part
        .replace(/^#{1,6}\s+(.+)$/gm, '*$1*') // headings -> bold line
        .replace(/\*\*(.+?)\*\*/g, '*$1*') // **bold** -> *bold*
        .replace(/__(.+?)__/g, '_$1_')
        .replace(/^(\s*)[-*]\s+/gm, '$1• '); // "- item" / "* item" -> "• item"
    })
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Split a long text into WhatsApp-sized messages at paragraph (then line) breaks. */
export function splitForWhatsApp(text, max = WHATSAPP_CHUNK) {
  const out = [];
  let current = '';
  const push = () => {
    if (current.trim()) out.push(current.trim());
    current = '';
  };
  for (const para of String(text ?? '').split(/\n\n/)) {
    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length <= max) {
      current = candidate;
      continue;
    }
    push();
    if (para.length <= max) {
      current = para;
      continue;
    }
    // One huge paragraph: split by lines, then hard-wrap as a last resort.
    for (const line of para.split('\n')) {
      const next = current ? `${current}\n${line}` : line;
      if (next.length <= max) current = next;
      else {
        push();
        for (let i = 0; i < line.length; i += max) {
          current = line.slice(i, i + max);
          if (current.length === max) push();
        }
      }
    }
  }
  push();
  return out;
}

/**
 * !explain: answer as a tutor, outside the group-chat persona. `topic` is
 * what they typed after !explain, `quotedText` the message they replied to,
 * `images` any picture on the message or the one replied to.
 * Returns { ok: true, messages } or { ok: false, reason }.
 */
export async function explain({ chatJid, topic = '', quotedText = '', images = [] }) {
  if (!config.gemini.apiKey) return { ok: false, reason: 'no_key' };
  if (store.capReached()) return { ok: false, reason: 'cap' };

  const ask = [
    topic ? `explain this: ${topic}` : 'explain this.',
    quotedText ? `\nthe message it's about:\n"""\n${truncate(quotedText, 4000)}\n"""` : '',
    images.length ? '\n(the image attached is part of what to explain.)' : '',
  ].join('');
  const parts = [{ text: ask }];
  for (const img of images) parts.push({ inlineData: { mimeType: img.mimeType || 'image/jpeg', data: img.base64 } });

  const { data, error } = await callWithFallback((model) => ({
    systemInstruction: { parts: [{ text: explainPrompt() }] },
    contents: [{ role: 'user', parts }],
    generationConfig: { ...generationConfigFor(model), temperature: 0.3, maxOutputTokens: EXPLAIN_MAX_TOKENS },
    safetySettings: safetySettings(false),
  }));
  if (!data) return { ok: false, reason: reasonFor(error?.status) };
  store.recordTokens(data.usageMetadata?.totalTokenCount ?? 0);

  const candidate = data.candidates?.[0];
  if (data.promptFeedback?.blockReason || candidate?.finishReason === 'SAFETY') return { ok: false, reason: 'blocked' };
  const raw = (candidate?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
  if (!raw) return { ok: false, reason: 'empty' };

  let text = toWhatsAppFormat(raw);
  if (candidate?.finishReason === 'MAX_TOKENS') text += '\n\n_(cut off, it was getting long. ask about a specific part for more)_';
  logger.info({ chatJid, chars: text.length }, 'explained');
  return { ok: true, messages: splitForWhatsApp(text) };
}

/**
 * !transcribe: what a voice note says, word for word, plus a short summary
 * when it's long. `audio` is { mimeType, base64 }. Same result shape as explain().
 */
export async function transcribe({ chatJid, audio }) {
  if (!config.gemini.apiKey) return { ok: false, reason: 'no_key' };
  if (store.capReached()) return { ok: false, reason: 'cap' };
  const ask = `transcribe this voice note for a whatsapp group.
- write exactly what is said, in the language it's said in (english, twi, pidgin, ga, ewe...). keep it readable: fix "um"s and false starts, never change the meaning.
- if it's not english, add an english translation after it, starting with "*in english:*".
- if it's longer than about a minute, add "*summary:*" with 2-4 short bullet points at the end.
- if parts are unclear write [unclear]. if there's no speech (music, silence) say what you hear in one line.
plain text, whatsapp formatting (*bold*), no preamble.`;
  const { data, error } = await callWithFallback((model) => ({
    contents: [{ role: 'user', parts: [{ text: ask }, { inlineData: { mimeType: audio.mimeType || 'audio/ogg', data: audio.base64 } }] }],
    generationConfig: { ...generationConfigFor(model), temperature: 0.1, maxOutputTokens: EXPLAIN_MAX_TOKENS },
    safetySettings: safetySettings(false),
  }), { timeoutMs: 120_000, hedgeMs: 240_000, slowIsFine: true });
  if (!data) return { ok: false, reason: reasonFor(error?.status) };
  store.recordTokens(data.usageMetadata?.totalTokenCount ?? 0);
  const candidate = data.candidates?.[0];
  if (data.promptFeedback?.blockReason || candidate?.finishReason === 'SAFETY') return { ok: false, reason: 'blocked' };
  const raw = (candidate?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
  if (!raw) return { ok: false, reason: 'empty' };
  logger.info({ chatJid, chars: raw.length }, 'transcribed a voice note');
  return { ok: true, messages: splitForWhatsApp(toWhatsAppFormat(raw)) };
}

/**
 * !read: a rundown of a web page (or the answer to a question about it).
 * `page` is web.pageForPrompt() text. Same result shape as explain().
 */
export async function readPage({ chatJid, page, question = '' }) {
  if (!config.gemini.apiKey) return { ok: false, reason: 'no_key' };
  if (store.capReached()) return { ok: false, reason: 'cap' };

  const ask = `${question ? `their question: ${question}` : 'they want a rundown of this page.'}

THE PAGE:
"""
${page}
"""`;
  const { data, error } = await callWithFallback((model) => ({
    systemInstruction: { parts: [{ text: readPrompt() }] },
    contents: [{ role: 'user', parts: [{ text: ask }] }],
    generationConfig: { ...generationConfigFor(model), temperature: 0.3, maxOutputTokens: EXPLAIN_MAX_TOKENS },
    safetySettings: safetySettings(false),
  }));
  if (!data) return { ok: false, reason: reasonFor(error?.status) };
  store.recordTokens(data.usageMetadata?.totalTokenCount ?? 0);

  const candidate = data.candidates?.[0];
  if (data.promptFeedback?.blockReason || candidate?.finishReason === 'SAFETY') return { ok: false, reason: 'blocked' };
  const raw = (candidate?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
  if (!raw) return { ok: false, reason: 'empty' };
  const text = toWhatsAppFormat(raw);
  logger.info({ chatJid, chars: text.length }, 'read page summarised');
  return { ok: true, messages: splitForWhatsApp(text) };
}

// --- Stickers -------------------------------------------------------------------

const STICKER_PROMPT =
  'this is a whatsapp sticker. describe it in at most 12 words for a ghanaian group chat: what it shows plus the ' +
  'vibe and when someone would send it (e.g. "crying-laughing skeleton, for when something is too funny"). ' +
  'lowercase, no quotes. if it has text, include the text.';

/**
 * Describe a sticker for the stash. Uses the fallback (lighter) model first
 * to save the main model's quota. Returns text or null.
 */
export async function describeSticker(buffer, animated = false) {
  if (!config.gemini.apiKey) return null;
  const makeBody = (model) => ({
    contents: [{ role: 'user', parts: [{ text: STICKER_PROMPT }, { inlineData: { mimeType: 'image/webp', data: buffer.toString('base64') } }] }],
    generationConfig: { ...generationConfigFor(model), temperature: 0.3, maxOutputTokens: 60 },
  });
  const models = modelOrder();
  for (const model of models) {
    const { data, error } = await callModel(model, makeBody);
    if (data) {
      store.recordTokens(data.usageMetadata?.totalTokenCount ?? 0);
      const text = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
      const clean = text.replace(/^["'\s]+|["'\s.]+$/g, '').toLowerCase();
      return clean ? truncate(clean, 120) : null;
    }
    logger.warn({ model, status: error?.status, animated }, 'sticker describe failed');
    if (!error?.retryable) return null;
  }
  return null;
}

// --- Learning ---------------------------------------------------------------------

/**
 * One structured request (prompt + JSON schema) for background jobs like the
 * group style review. Returns parsed JSON or null; never throws.
 */
export async function askJson(prompt, schema, { maxOutputTokens = 2000 } = {}) {
  if (!config.gemini.apiKey || store.capReached()) return null;
  const { data, error } = await callWithFallback((model) => ({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { ...generationConfigFor(model), temperature: 0.2, maxOutputTokens, responseMimeType: 'application/json', responseSchema: schema },
    safetySettings: safetySettings(false),
  }), { timeoutMs: 90_000, hedgeMs: 180_000, slowIsFine: true });
  if (!data) {
    logger.warn({ status: error?.status }, 'background request failed');
    return null;
  }
  store.recordTokens(data.usageMetadata?.totalTokenCount ?? 0);
  try {
    return JSON.parse((data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join(''));
  } catch {
    return null;
  }
}
