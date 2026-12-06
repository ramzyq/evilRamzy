/**
 * Live facts the model can't know on its own, from free sources without keys:
 *   - exchange rates (open.er-api.com, updated daily): "!cedi", "!cedi 50 usd"
 *   - football (TheSportsDB's free test key): "!score", "!score kotoko"
 * The same facts go into the chat prompt when someone asks about the cedi or
 * the Black Stars, so a normal question gets the real numbers.
 * Anything else live (dumsor schedules, fuel prices) goes through look_up.
 */
import { logger } from './logger.js';

const RATES_URL = 'https://open.er-api.com/v6/latest/USD';
const SPORTS = 'https://www.thesportsdb.com/api/v1/json/123';
const RATES_MS = 60 * 60 * 1000;
const SPORTS_MS = 10 * 60 * 1000;

const cache = new Map(); // key -> { at, value }

async function cached(key, ms, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.value;
  const value = await load();
  if (value) cache.set(key, { at: Date.now(), value });
  return value;
}

async function getJson(url) {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(12_000), headers: { accept: 'application/json' } });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (err) {
    logger.warn({ host: new URL(url).hostname, err: err.message }, 'live data fetch failed');
    return null;
  }
}

// --- Exchange rates -----------------------------------------------------------

const NAMES = {
  cedi: 'GHS', cedis: 'GHS', ghc: 'GHS', ghs: 'GHS', gh: 'GHS',
  dollar: 'USD', dollars: 'USD', usd: 'USD', $: 'USD',
  euro: 'EUR', euros: 'EUR', eur: 'EUR', '€': 'EUR',
  pound: 'GBP', pounds: 'GBP', gbp: 'GBP', '£': 'GBP',
  naira: 'NGN', ngn: 'NGN', cfa: 'XOF', xof: 'XOF', yuan: 'CNY', rmb: 'CNY', cny: 'CNY',
  rand: 'ZAR', zar: 'ZAR', cad: 'CAD', aed: 'AED', dirham: 'AED', yen: 'JPY', jpy: 'JPY',
};

/** "usd", "Dollars", "eur" -> ISO code, or the input upper-cased if it looks like one. */
export function currencyCode(word) {
  const w = String(word ?? '').trim().toLowerCase();
  if (NAMES[w]) return NAMES[w];
  return /^[a-z]{3}$/.test(w) ? w.toUpperCase() : null;
}

/** { rates: { GHS: 11.89, ... } (per 1 USD), updated } | null */
export function getRates() {
  return cached('rates', RATES_MS, async () => {
    const r = await getJson(RATES_URL);
    if (r?.result !== 'success' || !r.rates?.GHS) return null;
    return { rates: r.rates, updated: r.time_last_update_utc ?? '' };
  });
}

/** Convert with a rates table (per 1 USD). null if a currency is unknown. */
export function convert(amount, from, to, rates) {
  if (!rates?.[from] || !rates?.[to]) return null;
  return (amount / rates[from]) * rates[to];
}

const money = (n) => (n >= 100 ? n.toLocaleString('en-US', { maximumFractionDigits: 0 }) : n.toLocaleString('en-US', { maximumFractionDigits: 2 }));

/** "!cedi", "!cedi 50 usd", "!cedi 500 ghs eur". */
export async function cediText(args = '') {
  const data = await getRates();
  if (!data) return "couldn't get the rates right now, try again in a bit";
  const { rates } = data;
  const words = String(args).trim().toLowerCase().replace(/,/g, '').split(/\s+/).filter(Boolean);
  const amount = words.length && /^\d+(\.\d+)?$/.test(words[0]) ? Number(words.shift()) : null;
  const codes = words.filter((w) => w !== 'to' && w !== 'in').map(currencyCode);
  if (codes.some((c) => !c || !rates[c])) return "don't know that currency. try usd, eur, gbp, ngn, cfa, cny";

  if (amount !== null || codes.length) {
    const from = codes[0] ?? 'USD';
    const to = codes[1] ?? (from === 'GHS' ? 'USD' : 'GHS');
    const n = amount ?? 1;
    return `${money(n)} ${from} = *${money(convert(n, from, to, rates))} ${to}*\n_daily rate, banks and forex bureaus differ a bit_`;
  }
  const lines = ['USD', 'EUR', 'GBP', 'NGN', 'XOF', 'CNY'].map((c) => {
    const ghs = convert(1, c, 'GHS', rates);
    return c === 'NGN' || c === 'XOF' ? `1,000 ${c} = GH₵${money(ghs * 1000)}` : `1 ${c} = GH₵${money(ghs)}`;
  });
  return ['*cedi today* 💵', ...lines, '', '_!cedi 50 usd to convert. daily rate, forex bureaus differ a bit_'].join('\n');
}

const RATE_TALK = /\b(cedis?|ghs|gh₵|dollars?|usd|euros?|pounds?|naira|exchange rate|forex|rate)\b/i;
const RATE_ASK = /\b(rate|how much|convert|worth|exchange|price of|value|today|now)\b/i;

/** A short rates line for the chat prompt when someone asks about money. */
export async function ratesForPrompt(text) {
  const t = String(text ?? '');
  if (!RATE_TALK.test(t) || !RATE_ASK.test(t)) return '';
  const data = await getRates();
  if (!data) return '';
  const r = data.rates;
  const per = (c) => money(convert(1, c, 'GHS', r));
  return `exchange rates today (open.er-api.com, ${data.updated.slice(0, 16)}): 1 USD = GH₵${per('USD')}, 1 EUR = GH₵${per('EUR')}, 1 GBP = GH₵${per('GBP')}, 1,000 NGN = GH₵${money(convert(1000, 'NGN', 'GHS', r))}. daily mid-market rate; bureaus differ a bit.`;
}

// --- Football -------------------------------------------------------------------

const TEAM_ALIASES = { 'black stars': 'Ghana', ghana: 'Ghana', kotoko: 'Asante Kotoko', hearts: 'Hearts of Oak', 'man u': 'Manchester United', 'man utd': 'Manchester United', 'man city': 'Manchester City', barca: 'Barcelona', spurs: 'Tottenham' };

/** The football team for a name, preferring men's soccer and an exact match. */
export function findTeam(name) {
  const q = TEAM_ALIASES[String(name).toLowerCase().trim()] ?? String(name).trim();
  return cached(`team:${q.toLowerCase()}`, 24 * 60 * 60 * 1000, async () => {
    const r = await getJson(`${SPORTS}/searchteams.php?t=${encodeURIComponent(q)}`);
    const teams = (r?.teams ?? []).filter((t) => t.strSport === 'Soccer');
    if (!teams.length) return null;
    const exact = teams.filter((t) => t.strTeam.toLowerCase() === q.toLowerCase());
    const pool = exact.length ? exact : teams;
    return pool.find((t) => t.strGender !== 'Female') ?? pool[0];
  });
}

/** { team, last, next } with the latest result and the next fixture. */
export function teamMatches(name) {
  return cached(`matches:${String(name).toLowerCase().trim()}`, SPORTS_MS, async () => {
    const team = await findTeam(name);
    if (!team) return null;
    const [last, next] = await Promise.all([
      getJson(`${SPORTS}/eventslast.php?id=${team.idTeam}`),
      getJson(`${SPORTS}/eventsnext.php?id=${team.idTeam}`),
    ]);
    const mine = (e) => e && (e.idHomeTeam === team.idTeam || e.idAwayTeam === team.idTeam);
    return {
      team: team.strTeam,
      last: (last?.results ?? []).filter(mine)[0] ?? null,
      next: (next?.events ?? []).filter(mine)[0] ?? null,
    };
  });
}

const day = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).toLowerCase() : '');

export function matchLines(m) {
  if (!m) return [];
  const out = [];
  if (m.last) out.push(`last: ${m.last.strHomeTeam} ${m.last.intHomeScore ?? '?'}-${m.last.intAwayScore ?? '?'} ${m.last.strAwayTeam} (${m.last.strLeague}, ${day(m.last.dateEvent)})`);
  if (m.next) out.push(`next: ${m.next.strHomeTeam} vs ${m.next.strAwayTeam} (${m.next.strLeague}, ${day(m.next.dateEvent)}${m.next.strTime ? `, ${String(m.next.strTime).slice(0, 5)} GMT` : ''})`);
  return out;
}

/** "!score", "!score kotoko". */
export async function scoreText(args = '') {
  const name = String(args).trim() || 'Ghana';
  const m = await teamMatches(name);
  if (!m) return `couldn't find a team called "${name}" (or the football data is busy, try again in a minute)`;
  const lines = matchLines(m);
  if (!lines.length) return `no recent or upcoming matches listed for ${m.team}`;
  return [`*${m.team === 'Ghana' ? 'Black Stars 🇬🇭' : m.team}* ⚽`, ...lines].join('\n');
}

const BLACK_STARS = /\b(black stars|ghana)\b.{0,40}\b(match|game|score|played|play|fixture|vs|beat|lost|won|draw)\b|\b(match|game|score|fixture)\b.{0,40}\bblack stars\b/i;

/** Black Stars results for the chat prompt when someone asks. */
export async function footballForPrompt(text) {
  if (!BLACK_STARS.test(String(text ?? ''))) return '';
  const lines = matchLines(await teamMatches('Ghana'));
  return lines.length ? `black stars (thesportsdb.com): ${lines.join('; ')}.` : '';
}

/** All live facts relevant to a message, as one prompt block ('' if none). */
export async function liveForPrompt(text) {
  const parts = await Promise.all([ratesForPrompt(text), footballForPrompt(text)]);
  return parts.filter(Boolean).join('\n');
}

export function _clearLive() {
  cache.clear();
}
