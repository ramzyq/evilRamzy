/**
 * SportyBet Ghana's live prices: the same public JSON its website loads
 * (no key, no account). Read-only: upcoming matches and their odds across
 * ~20 markets (1X2, 1UP/2UP, double chance, over/unders, GG, handicaps...),
 * plus SportyBet's own probability for each outcome.
 */
import { logger } from './logger.js';

const API = 'https://www.sportybet.com/api/gh/factsCenter/pcUpcomingEvents';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const TTL = 10 * 60_000;
// 1X2, 1UP, 2UP, double chance (+1UP), over/under (match, halves, each team),
// GG/NG, handicaps, goal in both halves, clean sheets, win either half,
// goal range, teams to score, first goal. Void-able markets (draw no bet,
// whole-number asian lines) are left out: their "chance" isn't a plain yes/no.
const MARKETS = '1,60200,60100,10,60110,18,68,90,19,20,29,14,16,900984,31,32,50,51,25,30,8';

const half = (line) => /^\d+\.5$/.test(line);
const yesNo = (d) => (/^yes/i.test(d) ? 'yes' : /^no/i.test(d) ? 'no' : null);

/**
 * One market outcome -> { key, label } or null. `key` is what betting.js
 * prices: home | draw | away | 1X | X2 | 12 | up1:home | up2:away | up1:1X |
 * over:2.5 | under:2.5 | h1over:0.5 | h2under:1.5 | homeover:0.5 | awayunder:1.5 |
 * gg | ng | eh:0:1:away | ah:-1.5:home | bothhalves:yes | homecs:no |
 * eitherhalf:home:yes | range:2:3 | tts:both | first:home
 */
export function outcomeKey(marketId, specifier, desc, home, away) {
  const id = String(marketId);
  const d = String(desc ?? '').trim();
  const spec = String(specifier ?? '');
  const side = /^home/i.test(d) ? 'home' : /^away/i.test(d) ? 'away' : /^draw/i.test(d) ? 'draw' : null;
  const name = (s) => (s === 'home' ? home : away);
  const total = spec.match(/total=([\d.]+)/)?.[1];
  switch (id) {
    case '1':
      return side ? { key: side, label: side === 'draw' ? 'draw' : `${name(side)} to win` } : null;
    case '60200':
    case '60100': {
      const k = id === '60200' ? 1 : 2;
      return side && side !== 'draw' ? { key: `up${k}:${side}`, label: `${name(side)} to win (${k}UP)` } : null;
    }
    case '10':
    case '60110': {
      const up = id === '60110' ? ', 1UP' : '';
      const pre = id === '60110' ? 'up1:' : '';
      if (/home or draw/i.test(d)) return { key: `${pre}1X`, label: `${home} or draw (1X${up})` };
      if (/draw or away/i.test(d)) return { key: `${pre}X2`, label: `${away} or draw (X2${up})` };
      if (/home or away/i.test(d)) return { key: `${pre}12`, label: `either team to win (12${up})` };
      return null;
    }
    case '18':
    case '68':
    case '90': {
      if (!half(total)) return null;
      const ou = /^over/i.test(d) ? 'over' : /^under/i.test(d) ? 'under' : null;
      if (!ou) return null;
      const pre = { 18: '', 68: 'h1', 90: 'h2' }[id];
      const when = { 18: '', 68: '1st half ', 90: '2nd half ' }[id];
      return { key: `${pre}${ou}:${total}`, label: `${when}${ou} ${total} goals` };
    }
    case '19':
    case '20': {
      if (!half(total)) return null;
      const ou = /^over/i.test(d) ? 'over' : /^under/i.test(d) ? 'under' : null;
      const team = id === '19' ? 'home' : 'away';
      return ou ? { key: `${team}${ou}:${total}`, label: `${name(team)} ${ou} ${total} goals` } : null;
    }
    case '29': {
      const yn = yesNo(d);
      return yn ? { key: yn === 'yes' ? 'gg' : 'ng', label: yn === 'yes' ? 'both teams to score (GG)' : 'not both teams to score (NG)' } : null;
    }
    case '14': {
      const m = spec.match(/hcp=(\d+):(\d+)/);
      if (!m || !side) return null;
      const who = side === 'draw' ? 'draw' : name(side);
      return { key: `eh:${m[1]}:${m[2]}:${side}`, label: `${who} (handicap ${m[1]}:${m[2]})` };
    }
    case '16': {
      const line = spec.match(/hcp=(-?[\d.]+)/)?.[1];
      if (!line || !half(line.replace('-', '')) || !side || side === 'draw') return null;
      const homeLine = Number(line);
      const mine = side === 'home' ? homeLine : -homeLine;
      return { key: `ah:${homeLine}:${side}`, label: `${name(side)} ${mine > 0 ? '+' : ''}${mine} (asian handicap)` };
    }
    case '900984': {
      const yn = yesNo(d);
      return yn ? { key: `bothhalves:${yn}`, label: yn === 'yes' ? 'a goal in both halves' : 'not a goal in both halves' } : null;
    }
    case '31':
    case '32': {
      const yn = yesNo(d);
      const team = id === '31' ? 'home' : 'away';
      const other = team === 'home' ? 'away' : 'home';
      return yn ? { key: `${team}cs:${yn}`, label: yn === 'yes' ? `${name(team)} clean sheet` : `${name(other)} to score` } : null;
    }
    case '50':
    case '51': {
      const yn = yesNo(d);
      const team = id === '50' ? 'home' : 'away';
      return yn ? { key: `eitherhalf:${team}:${yn}`, label: `${name(team)} ${yn === 'yes' ? '' : 'not '}to win either half` } : null;
    }
    case '25': {
      const m = d.match(/^(\d+)(?:-(\d+)|\+)$/);
      if (!m) return null;
      const hi = m[2] ?? '99';
      return { key: `range:${m[1]}:${hi}`, label: m[2] ? `${m[1]}-${m[2]} goals in the match` : `${m[1]}+ goals in the match` };
    }
    case '30': {
      if (/^none/i.test(d)) return { key: 'tts:none', label: 'no team scores' };
      if (/only home/i.test(d)) return { key: 'tts:home', label: `only ${home} score` };
      if (/only away/i.test(d)) return { key: 'tts:away', label: `only ${away} score` };
      if (/both/i.test(d)) return { key: 'tts:both', label: 'both teams score' };
      return null;
    }
    case '8': {
      if (/^none/i.test(d)) return { key: 'first:none', label: 'no goal' };
      return side && side !== 'draw' ? { key: `first:${side}`, label: `${name(side)} to score first` } : null;
    }
    default:
      return null;
  }
}

/** The top 10 leagues and the European cups: SportyBet tournament id -> ESPN slug. */
export const TOURNAMENTS = {
  'sr:tournament:17': { name: 'Premier League', espn: 'eng.1' },
  'sr:tournament:8': { name: 'LaLiga', espn: 'esp.1' },
  'sr:tournament:23': { name: 'Serie A', espn: 'ita.1' },
  'sr:tournament:35': { name: 'Bundesliga', espn: 'ger.1' },
  'sr:tournament:34': { name: 'Ligue 1', espn: 'fra.1' },
  'sr:tournament:37': { name: 'Eredivisie', espn: 'ned.1' },
  'sr:tournament:238': { name: 'Liga Portugal', espn: 'por.1' },
  'sr:tournament:18': { name: 'Championship', espn: 'eng.2' },
  'sr:tournament:52': { name: 'Super Lig', espn: 'tur.1' },
  'sr:tournament:38': { name: 'Pro League', espn: 'bel.1' },
  'sr:tournament:7': { name: 'Champions League', espn: 'uefa.champions' },
  'sr:tournament:679': { name: 'Europa League', espn: 'uefa.europa' },
  'sr:tournament:34480': { name: 'Conference League', espn: 'uefa.europa.conf' },
};

/** ESPN slug -> SportyBet tournament id. */
export function tournamentForSlug(slug) {
  return Object.entries(TOURNAMENTS).find(([, t]) => t.espn === slug)?.[0] ?? null;
}

const cache = new Map(); // tournament -> { at, events }

/**
 * One SportyBet event -> { id, home, away, start, league, tournament, selections }.
 * Each selection: { key, label, odds, sbProb, marketId, specifier, outcomeId }
 * (key: see outcomeKey).
 */
export function toEvent(e, tournament, { live = false } = {}) {
  const home = e.homeTeamName;
  const away = e.awayTeamName;
  const selections = [];
  const add = (m, o, key, label) => {
    const odds = Number(o.odds);
    if (!o.isActive && o.isActive !== undefined) return;
    if (!Number.isFinite(odds) || odds <= 1) return;
    selections.push({
      key, label, odds, sbProb: Number(o.probability) || 1 / odds,
      eventId: e.eventId, marketId: String(m.id), specifier: m.specifier ?? null, outcomeId: String(o.id), market: m.desc ?? '', outcome: o.desc ?? '',
    });
  };
  for (const m of e.markets ?? []) {
    if (m.status !== undefined && m.status !== 0) continue;
    for (const o of m.outcomes ?? []) {
      const k = outcomeKey(m.id, m.specifier, o.desc, home, away);
      // In play, market 8 is "next goal", not "first goal".
      if (k && !(live && k.key.startsWith('first:'))) add(m, o, k.key, k.label);
    }
  }
  return {
    id: e.eventId,
    home,
    away,
    start: Number(e.estimateStartTime),
    league: TOURNAMENTS[tournament]?.name ?? e.sport?.category?.tournament?.name ?? '',
    tournament,
    selections,
    ...(live ? { live: true, minute: String(e.playedSeconds ?? '').split(':')[0], score: String(e.setScore ?? '').replace(':', '-') } : {}),
  };
}

const STALE_OK = 2 * 60 * 60_000; // old odds beat no match at all when SportyBet is slow

async function fetchPage(tournament, pageSize, pageNum) {
  const url = `${API}?sportId=${encodeURIComponent('sr:sport:1')}&marketId=${encodeURIComponent(MARKETS)}` +
    `&pageSize=${pageSize}&pageNum=${pageNum}&option=1&tournamentId=${encodeURIComponent(tournament)}&_t=${Date.now()}`;
  const resp = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!resp.ok) throw new Error(`status ${resp.status}`);
  const data = await resp.json();
  if (data.bizCode !== 10000) throw new Error(`bizCode ${data.bizCode}`);
  return { total: Number(data.data?.totalNum) || 0, events: (data.data?.tournaments ?? []).flatMap((t) => (t.events ?? []).map((e) => toEvent(e, tournament))) };
}

/**
 * Upcoming events of one tournament (cached). One big page first; if
 * SportyBet times out on that (it did, a 504 on the Champions League with
 * ~20 markets per match), small pages instead; if that fails too, the last
 * odds we had (up to 2 hours old) rather than leaving the competition out.
 */
export async function tournamentEvents(tournament) {
  const hit = cache.get(tournament);
  if (hit && Date.now() - hit.at < TTL) return hit.events;
  try {
    const { events } = await fetchPage(tournament, 100, 1);
    cache.set(tournament, { at: Date.now(), events });
    return events;
  } catch (err) {
    logger.warn({ err: err.message, tournament }, 'sportybet fetch failed, trying small pages');
  }
  try {
    const first = await fetchPage(tournament, 10, 1);
    const pages = Math.min(10, Math.ceil(first.total / 10));
    const rest = [];
    for (let n = 2; n <= pages; n += 1) rest.push(...(await fetchPage(tournament, 10, n)).events);
    // Pages can overlap while the list changes: one entry per match.
    const events = [...new Map([...first.events, ...rest].map((e) => [e.id, e])).values()];
    cache.set(tournament, { at: Date.now(), events });
    return events;
  } catch (err) {
    logger.warn({ err: err.message, tournament, stale: Boolean(hit) }, 'sportybet fetch failed');
    return hit && Date.now() - hit.at < STALE_OK ? hit.events : [];
  }
}

/** Every upcoming event across `tournaments` that starts within `days` days, soonest first. */
export async function upcomingEvents(tournaments = Object.keys(TOURNAMENTS), days = 3) {
  const until = Date.now() + days * 86400_000;
  const lists = await Promise.all(tournaments.map(tournamentEvents));
  const unique = [...new Map(lists.flat().map((e) => [e.id, e])).values()];
  return unique
    .filter((e) => e.start > Date.now() + 5 * 60_000 && e.start < until && e.selections.length)
    .sort((a, b) => a.start - b.start);
}

const LIVE_API = 'https://www.sportybet.com/api/gh/factsCenter/liveOrPrematchEvents';
const LIVE_TTL = 30_000; // live odds move every few seconds
const LIVE_LAST_MINUTE = 80; // later than this, prices are tiny or suspended
let liveCache = { at: 0, events: [] };

/**
 * Matches being played now in `tournaments` (default: the top 10 leagues and
 * the European cups), with SportyBet's live odds and probabilities, score
 * and minute. [] on any failure.
 */
export async function liveEvents(tournaments = Object.keys(TOURNAMENTS)) {
  if (Date.now() - liveCache.at > LIVE_TTL) {
    try {
      const url = `${LIVE_API}?sportId=${encodeURIComponent('sr:sport:1')}&_t=${Date.now()}`;
      const resp = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
      if (!resp.ok) throw new Error(`status ${resp.status}`);
      const data = await resp.json();
      if (data.bizCode !== 10000) throw new Error(`bizCode ${data.bizCode}`);
      const events = (Array.isArray(data.data) ? data.data : []).flatMap((t) => (t.events ?? []).map((e) => toEvent(e, t.id, { live: true })));
      liveCache = { at: Date.now(), events };
    } catch (err) {
      logger.warn({ err: err.message }, 'sportybet live fetch failed');
      return [];
    }
  }
  const wanted = new Set(tournaments);
  return liveCache.events.filter((e) => wanted.has(e.tournament) && e.selections.length && Number(e.minute) < LIVE_LAST_MINUTE);
}

// --- matching SportyBet's names to ESPN's -----------------------------------------------

const GENERIC = new Set(['fc', 'afc', 'cf', 'sc', 'ac', 'as', 'ss', 'ssc', 'us', 'cd', 'ud', 'sd', 'rc', 'rcd', 'sv', 'vfb', 'vfl', 'tsg', 'bv', 'bsc', 'fk', 'sk', 'nk', 'the', 'de', 'club', 'city', 'united', 'town', 'real', 'sporting', 'athletic', 'atletico', 'borussia', 'olympique', 'stade', 'racing', 'calcio', '1', '04', '05', '1899', '1909']);

/** The distinctive words of a club name: "Manchester City" -> [manchester], "Man City" -> [man]. */
export function nameWords(name) {
  return String(name ?? '').toLowerCase().replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/ß/g, 'ss').replace(/ı/g, 'i').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w && !GENERIC.has(w));
}

const ALIAS = { kobenhavn: 'copenhagen', rennais: 'rennes', crvena: 'belgrade', zvezda: 'belgrade', munchen: 'bayern', napoli: 'napoli', man: 'manchester', utd: 'united', inter: 'internazionale', psg: 'paris', spurs: 'tottenham', wolves: 'wolverhampton', bayern: 'bayern', leverkusen: 'leverkusen' };

/** Do two names mean the same club? */
export function sameTeam(a, b) {
  const wa = nameWords(a).map((w) => ALIAS[w] ?? w);
  const wb = nameWords(b).map((w) => ALIAS[w] ?? w);
  if (!wa.length || !wb.length) return String(a).toLowerCase() === String(b).toLowerCase();
  return wa.some((x) => wb.some((y) => x === y || (x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x)))));
}

/** The item in `list` (with home, away, date/start) that is this fixture, or null. */
export function findFixture(list, home, away, startMs) {
  return list.find((m) => {
    const t = m.start ?? new Date(m.date).getTime();
    if (Math.abs(t - startMs) > 3 * 3600_000) return false;
    const mh = m.home?.name ?? m.home;
    const ma = m.away?.name ?? m.away;
    // Both sides: lots of matches kick off together, and "Real Madrid" / "Atletico Madrid" share a word.
    return sameTeam(mh, home) && sameTeam(ma, away);
  }) ?? null;
}
