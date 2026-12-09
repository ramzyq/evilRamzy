/**
 * Environment configuration. Every secret and phone number comes from the
 * environment; `redacted()` is the only view of this object that may be logged.
 */
import 'dotenv/config';
import path from 'node:path';

function str(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v.trim() === '' ? fallback : v.trim();
}

function int(name, fallback) {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) ? v : fallback;
}

function bool(name, fallback) {
  const v = str(name).toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
}

/** Digits only, so "+233 20 000 0000" and "233200000000" compare equal. */
export function normalizeNumber(value) {
  return String(value ?? '').replace(/\D/g, '');
}

function numberList(name) {
  return str(name).split(/[,\s;]+/).map(normalizeNumber).filter(Boolean);
}

function wordList(name, fallback) {
  return str(name, fallback)
    .split(/[,;]+/)
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
}

const dataDir = path.resolve(str('DATA_DIR', './data'));
const botName = str('BOT_NAME', 'evilRamzy');

export const config = {
  dataDir,
  authDir: path.join(dataDir, 'baileys_auth'),
  stateFile: path.join(dataDir, 'state.json'),

  botName,
  // Words that summon the bot without an @mention (case-insensitive, whole
  // word): "evilramzy what do you think?". Only the full name by default, so
  // talking about or to a real Ramzy never wakes it.
  botAliases: wordList('BOT_ALIASES', botName),
  creatorName: str('CREATOR_NAME'),
  // The creator's WhatsApp number(s) / LIDs: only messages from these are
  // treated as coming from them (a display name proves nothing).
  creatorNumbers: numberList('CREATOR_NUMBERS'),

  nemesisName: str('NEMESIS_NAME', 'Steeze Smartbot'),
  // The rival bot's number(s) and/or LID digits. Use !whois on one of its
  // messages to find what to put here.
  nemesisNumbers: numberList('NEMESIS_NUMBERS'),
  // How people ask the nemesis things; course slides are sent its way.
  nemesisAskCommand: str('NEMESIS_ASK_COMMAND', '/ask'),

  adminNumbers: numberList('ADMIN_NUMBERS'),
  commandPrefix: str('COMMAND_PREFIX', '!'),
  // Off by default: DMs are ignored and nothing from them is stored or sent
  // to Google. Admins can still drop stickers and use ! commands in DM.
  dmEnabled: bool('DM_ENABLED', false),
  // How much recent conversation is kept per chat (and sent with each reply).
  memoryLines: Math.max(2, int('MEMORY_LINES', 15)),
  memoryHours: Math.max(1, int('MEMORY_HOURS', 6)),
  defaultChaos: Math.min(3, Math.max(0, int('DEFAULT_CHAOS', 2))),
  // 0 off, 1 mild, 2 normal, 3 savage. Per chat with !roastmode.
  defaultRoast: Math.min(3, Math.max(0, int('DEFAULT_ROAST', 2))),

  loginMethod: str('LOGIN_METHOD', 'qr').toLowerCase() === 'pairing' ? 'pairing' : 'qr',
  botNumber: normalizeNumber(str('BOT_NUMBER')),

  gemini: {
    apiKey: str('GEMINI_API_KEY'),
    // Lite answers in ~1.5s; full 3.5 Flash was taking 50-60s on free-tier
    // keys when measured, so it's the backup rather than the default.
    model: str('GEMINI_MODEL', 'gemini-3.5-flash-lite'),
    // Raced against the main model when that one is slow or failing.
    fallbackModel: str('GEMINI_FALLBACK_MODEL', 'gemini-3.5-flash'),
    // If the first model hasn't answered after this long, ask the other too.
    hedgeMs: int('GEMINI_HEDGE_MS', 5000),
    temperature: Number.parseFloat(str('GEMINI_TEMPERATURE', '0.8')) || 0.8,
    maxOutputTokens: int('GEMINI_MAX_OUTPUT_TOKENS', 400),
    timeoutMs: 30_000,
  },

  // Gemini's built-in Google Search. Needs billing on the Google project:
  // new free-tier projects get no search quota at all.
  googleSearch: bool('GOOGLE_SEARCH', false),
  // Free legal book finder (OpenStax + public-domain Open Library), no key.
  bookSearch: bool('BOOK_SEARCH', true),
  // Look-ups the model can make by itself: Wikipedia and Google News (no key),
  // plus the whole web when TAVILY_API_KEY is set, reading the pages it finds.
  webSearch: bool('WEB_SEARCH', true),
  // Free key from tavily.com (1,000 searches a month) for general web search.
  tavilyKey: str('TAVILY_API_KEY', ''),
  // Making images (!image, "draw me ...") with Flux on Cloudflare Workers AI's
  // free daily allowance. Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.
  imageGen: bool('IMAGE_GEN', true),
  imageDailyLimit: int('IMAGE_DAILY_LIMIT', 100),
  cloudflare: {
    accountId: str('CLOUDFLARE_ACCOUNT_ID', ''),
    apiToken: str('CLOUDFLARE_API_TOKEN', ''),
  },
  // Voice-note replies (Gemini speech + ffmpeg): when someone asks for one,
  // and (VOICE_BACK) when someone sends the bot a voice note.
  voiceReplies: bool('VOICE_REPLIES', true),
  voiceBack: bool('VOICE_BACK', true),
  voiceName: str('VOICE_NAME', 'Puck'),
  // Keep up with Ghana and world headlines (free news feeds, every 30 min).
  news: bool('NEWS', true),
  // Largest PDF the bot downloads and sends as a file (OpenStax books are big).
  maxPdfMb: int('MAX_PDF_MB', 100),
  // Group file library: documents posted in groups, kept to find again.
  library: bool('LIBRARY', true),
  libraryMb: int('LIBRARY_MB', 2048),
  libraryMaxFileMb: int('LIBRARY_MAX_FILE_MB', 100),

  userRateLimit: int('USER_RATE_LIMIT', 30), // per person, per window, in groups
  dmRateLimit: int('DM_RATE_LIMIT', 120), // per person, per window, in DMs
  userRateWindowMs: int('USER_RATE_WINDOW_MIN', 10) * 60_000,
  monthlyTokenCap: int('MONTHLY_TOKEN_CAP', 3_000_000),
  maxReplyChars: int('MAX_REPLY_CHARS', 700),

  // Human-looking pauses before replying:
  //   off     - reply as soon as the model answers
  //   fast    - "typing..." shows at once, short pause (default)
  //   natural - realistic reading/typing time (slow: ~5-10s a message)
  replyDelays: ['off', 'fast', 'natural'].includes(str('REPLY_DELAYS', 'fast').toLowerCase())
    ? str('REPLY_DELAYS', 'fast').toLowerCase()
    : 'fast',

  // Local sticker labelling page (http://localhost:<port>). 0 turns it off.
  adminPort: int('ADMIN_PORT', 3939),

  logLevel: str('LOG_LEVEL', 'info'),
};

/** Can the bot look anything up at all? */
config.searchEnabled = config.googleSearch || config.bookSearch || config.webSearch;

export function redacted() {
  return {
    dataDir: config.dataDir,
    botName: config.botName,
    aliases: config.botAliases,
    nemesis: config.nemesisName,
    nemesisIdsSet: config.nemesisNumbers.length,
    adminCount: config.adminNumbers.length,
    geminiConfigured: Boolean(config.gemini.apiKey),
    model: config.gemini.model,
    fallbackModel: config.gemini.fallbackModel,
    prefix: config.commandPrefix,
    dmEnabled: config.dmEnabled,
    defaultChaos: config.defaultChaos,
    googleSearch: config.googleSearch,
    bookSearch: config.bookSearch,
    webSearch: config.webSearch ? (config.tavilyKey ? 'web + wikipedia + news' : 'wikipedia + news (no TAVILY_API_KEY)') : false,
    news: config.news,
    library: config.library ? `${config.libraryMb} MB` : false,
    images: config.imageGen && Boolean(config.cloudflare.accountId && config.cloudflare.apiToken),
    loginMethod: config.loginMethod,
  };
}

export function configProblems() {
  const problems = [];
  if (!config.gemini.apiKey) problems.push('GEMINI_API_KEY is not set - the bot will have nothing to say.');
  if (!config.adminNumbers.length) problems.push('ADMIN_NUMBERS is empty - nobody can run admin commands.');
  if (!config.nemesisNumbers.length) {
    problems.push(`NEMESIS_NUMBERS is empty - ${config.nemesisName} will only be recognised by its display name.`);
  }
  if (config.loginMethod === 'pairing' && !config.botNumber) {
    problems.push('LOGIN_METHOD=pairing needs BOT_NUMBER - falling back to QR.');
  }
  return problems;
}
