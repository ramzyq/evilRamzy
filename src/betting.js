/**
 * Match analysis and betting picks: scans upcoming fixtures, reads each
 * match's form (last five), head-to-head, table positions, the bookmaker's
 * prices and team news, then works out its own probabilities and picks.
 *
 * Data: ESPN's public match summary (no key) for form, h2h, table and
 * odds; Google News search for injuries / team news (ESPN carries no
 * football injuries). The numbers are a Poisson goals model from recent
 * scoring, nudged by head-to-head and blended with the bookmaker's
 * margin-free prices. Estimates, never certainties: the text says so.
 *
 * Prices are SportyBet Ghana's live odds (sportybet.js) where the match is
 * listed there; otherwise ESPN's bookmaker, marked as such.
 */
import { logger } from './logger.js';
import { LEAGUES, findTeam, getJson, kickoff, leagueSlug, teamMatchList, toMatch } from './football.js';
import { searchNews } from './news.js';
import { TOURNAMENTS, findFixture, liveEvents, tournamentForSlug, upcomingEvents } from './sportybet.js';

const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/soccer';
const SUMMARY_TTL = 20 * 60_000; // odds move, so not too long
const BOARD_TTL = 10 * 60_000;

// Leagues scanned when nobody names one: the ones people here bet on.
export const SCAN_LEAGUES = ['eng.1', 'esp.1', 'ita.1', 'ger.1', 'fra.1', 'uefa.champions', 'uefa.europa', 'eng.2', 'ned.1', 'por.1'];
const MAX_SCAN = 70; // matches analysed per scan (one ESPN request each)
export const MAX_PICKS = 10;

// --- maths --------------------------------------------------------------------------

/** American moneyline ("+400", -180) -> decimal (5.00, 1.56). */
export function americanToDecimal(ml) {
  const n = Number(String(ml ?? '').replace(/[^\d.+-]/g, ''));
  if (!Number.isFinite(n) || n === 0) return null;
  return round2(n > 0 ? 1 + n / 100 : 1 + 100 / -n);
}

const round2 = (x) => Math.round(x * 100) / 100;
const pct = (p) => `${Math.round(p * 100)}%`;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function poisson(k, lambda) {
  let f = 1;
  for (let i = 2; i <= k; i += 1) f *= i;
  return (Math.exp(-lambda) * lambda ** k) / f;
}

/** Score-grid probabilities for expected goals lh (home) and la (away). */
export function goalModel(lh, la, max = 9) {
  const out = { home: 0, draw: 0, away: 0, over15: 0, over25: 0, over35: 0, btts: 0 };
  for (let h = 0; h <= max; h += 1) {
    for (let a = 0; a <= max; a += 1) {
      const p = poisson(h, lh) * poisson(a, la);
      if (h > a) out.home += p;
      else if (h === a) out.draw += p;
      else out.away += p;
      if (h + a > 1.5) out.over15 += p;
      if (h + a > 2.5) out.over25 += p;
      if (h + a > 3.5) out.over35 += p;
      if (h > 0 && a > 0) out.btts += p;
    }
  }
  return out;
}

/** Bookmaker 1X2 prices -> probabilities with the margin taken out. */
export function impliedProbs(odds) {
  if (!odds?.home || !odds?.draw || !odds?.away) return null;
  const raw = [1 / odds.home, 1 / odds.draw, 1 / odds.away];
  const sum = raw[0] + raw[1] + raw[2];
  return { home: raw[0] / sum, draw: raw[1] / sum, away: raw[2] / sum };
}

// --- reading ESPN's match summary ------------------------------------------------------

/** One team's last five: { results: 'WDLWW', gf, ga, played }. */
export function formOf(lastFive, teamId) {
  const entry = (lastFive ?? []).find((t) => String(t.team?.id) === String(teamId));
  const games = entry?.events ?? [];
  let gf = 0;
  let ga = 0;
  let results = '';
  for (const g of games) {
    const home = String(g.homeTeamId) === String(teamId);
    const mine = Number(home ? g.homeTeamScore : g.awayTeamScore);
    const theirs = Number(home ? g.awayTeamScore : g.homeTeamScore);
    if (Number.isFinite(mine)) gf += mine;
    if (Number.isFinite(theirs)) ga += theirs;
    results += g.gameResult ?? (mine > theirs ? 'W' : mine === theirs ? 'D' : 'L');
  }
  return { results, gf, ga, played: games.length };
}

/** Last meetings: { home, draw, away, games, lines } counted for this fixture's sides. */
export function headToHead(seasonseries, homeId, awayId) {
  const series = (seasonseries ?? []).find((s) => /head/i.test(s.type ?? '')) ?? seasonseries?.[0];
  const out = { home: 0, draw: 0, away: 0, games: 0, goals: 0, lines: [] };
  for (const e of series?.events ?? []) {
    if (e.status && e.status !== 'post') continue;
    const [c1, c2] = e.competitors ?? [];
    if (!c1 || !c2) continue;
    const s1 = Number(c1.score);
    const s2 = Number(c2.score);
    if (!Number.isFinite(s1) || !Number.isFinite(s2)) continue;
    out.games += 1;
    out.goals += s1 + s2;
    if (s1 === s2) out.draw += 1;
    else {
      const winner = s1 > s2 ? c1 : c2;
      if (String(winner.team?.id) === String(homeId)) out.home += 1;
      else if (String(winner.team?.id) === String(awayId)) out.away += 1;
    }
    const home = c1.homeAway === 'home' ? c1 : c2;
    const away = home === c1 ? c2 : c1;
    out.lines.push(`${home.team?.displayName} ${home.score}-${away.score} ${away.team?.displayName} (${String(e.date ?? '').slice(0, 4)})`);
  }
  return out;
}

/** { [teamId]: { rank, points, played } } from the summary's table. */
export function tableOf(standings) {
  const out = {};
  for (const group of standings?.groups ?? []) {
    for (const [i, e] of (group.standings?.entries ?? []).entries()) {
      const stat = (k) => e.stats?.find((s) => s.name === k)?.value;
      out[String(e.id)] = { rank: Number(stat('rank')) || i + 1, points: stat('points') ?? null, played: stat('gamesPlayed') ?? null, size: group.standings.entries.length };
    }
  }
  return out;
}

/** Decimal 1X2 and the totals line from the summary's odds blocks. */
export function bookOdds(oddsList) {
  const out = { home: null, draw: null, away: null, line: null, over: null, under: null, source: '' };
  for (const o of oddsList ?? []) {
    // A block that already carries decimal prices (bet365-style).
    if (!out.home && o.homeTeamOdds?.odds?.value && o.awayTeamOdds?.odds?.value && o.drawOdds?.value) {
      out.home = round2(o.homeTeamOdds.odds.value);
      out.away = round2(o.awayTeamOdds.odds.value);
      out.draw = round2(o.drawOdds.value);
      out.source ||= o.provider?.name ?? '';
    }
    // The DraftKings-style block: American moneylines and a goals line.
    if (!out.home && o.homeTeamOdds?.moneyLine != null && o.awayTeamOdds?.moneyLine != null && o.drawOdds?.moneyLine != null) {
      out.home = americanToDecimal(o.homeTeamOdds.moneyLine);
      out.away = americanToDecimal(o.awayTeamOdds.moneyLine);
      out.draw = americanToDecimal(o.drawOdds.moneyLine);
      out.source ||= o.provider?.name ?? '';
    }
    if (out.line == null && o.overUnder != null) {
      out.line = Number(o.overUnder);
      out.over = americanToDecimal(o.overOdds ?? o.total?.over?.close?.odds);
      out.under = americanToDecimal(o.underOdds ?? o.total?.under?.close?.odds);
    }
  }
  return out;
}

// --- the analysis -------------------------------------------------------------------

const HOME_EDGE = 1.12;
const LEAGUE_AVG = 1.35; // goals per team per game, when there is no form

/**
 * Probabilities for one match from what ESPN has on it. Pure: takes the
 * summary JSON, returns { home, away, league, date, form, h2h, table, book, p, picks }.
 */
export function analyse(summary, sb = null) {
  const comp = summary?.header?.competitions?.[0];
  const sides = comp?.competitors ?? [];
  const homeC = sides.find((c) => c.homeAway === 'home') ?? sides[0];
  const awayC = sides.find((c) => c !== homeC) ?? sides[1];
  if (!homeC || !awayC) return null;
  const home = { id: String(homeC.team?.id), name: homeC.team?.displayName ?? homeC.team?.name };
  const away = { id: String(awayC.team?.id), name: awayC.team?.displayName ?? awayC.team?.name };

  const formH = formOf(summary.lastFiveGames, home.id);
  const formA = formOf(summary.lastFiveGames, away.id);
  const h2h = headToHead(summary.seasonseries, home.id, away.id);
  const table = tableOf(summary.standings);
  const book = bookOdds(summary.odds ?? summary.pickcenter);

  // Expected goals: own attack against their defence, from the last five.
  // Five games is a small sample: 40% of the way back to an average side.
  const rate = (f, k) => (f.played ? (f[k] / f.played) * 0.6 + LEAGUE_AVG * 0.4 : LEAGUE_AVG);
  let lh = ((rate(formH, 'gf') + rate(formA, 'ga')) / 2) * HOME_EDGE;
  let la = ((rate(formA, 'gf') + rate(formH, 'ga')) / 2) / HOME_EDGE;
  // A big gap in the table is real strength the last five can hide.
  const th = table[home.id];
  const ta = table[away.id];
  if (th && ta && th.size) {
    const gap = (ta.rank - th.rank) / th.size; // + when home is higher
    lh *= 1 + gap * 0.35;
    la *= 1 - gap * 0.35;
  }
  // Head-to-head goals pull the total a little toward how these games go.
  if (h2h.games >= 3) {
    const h2hAvg = h2h.goals / h2h.games;
    const scale = clamp(((lh + la) * 0.8 + h2hAvg * 0.2) / (lh + la), 0.8, 1.25);
    lh *= scale;
    la *= scale;
  }
  // The bookie's goals line knows lineups: meet it halfway on the total.
  const marketTotal = totalFromLine(book);
  if (marketTotal) {
    const scale = (0.45 * (lh + la) + 0.55 * marketTotal) / (lh + la);
    lh *= scale;
    la *= scale;
  }
  lh = clamp(lh, 0.25, 3.8);
  la = clamp(la, 0.2, 3.5);

  const model = goalModel(lh, la);
  let p1x2 = { home: model.home, draw: model.draw, away: model.away };
  if (h2h.games >= 3) {
    const f = { home: h2h.home / h2h.games, draw: h2h.draw / h2h.games, away: h2h.away / h2h.games };
    p1x2 = mix(p1x2, f, 0.15);
  }
  const market = impliedProbs(book);
  // The market knows injuries and lineups the numbers above don't.
  if (market) p1x2 = mix(p1x2, market, 0.55);

  const p = { ...p1x2, over15: model.over15, over25: model.over25, over35: model.over35, btts: model.btts, xgHome: round2(lh), xgAway: round2(la) };
  const grid = matchModel(lh, la, p1x2);
  return {
    id: String(summary.header?.id ?? ''),
    home,
    away,
    league: summary.header?.league?.name ?? '',
    date: comp?.date ?? '',
    state: comp?.status?.type?.state ?? 'pre',
    form: { home: formH, away: formA },
    h2h,
    table: { home: th ?? null, away: ta ?? null },
    book,
    p,
    modelled: true,
    sb,
    picks: candidates({ home, away, model: grid, book }, sb),
  };
}

/** Poisson P(total goals > line) for expected total t. */
export function overProb(t, line) {
  let under = 0;
  for (let k = 0; k <= Math.floor(line); k += 1) under += poisson(k, t);
  return 1 - under;
}

/** The expected total goals the bookie's over/under prices imply, or null. */
export function totalFromLine(book) {
  if (!book?.line || !book.over || !book.under) return null;
  const q = (1 / book.over) / (1 / book.over + 1 / book.under);
  let lo = 0.3;
  let hi = 7;
  for (let i = 0; i < 40; i += 1) {
    const mid = (lo + hi) / 2;
    if (overProb(mid, book.line) < q) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function mix(a, b, w) {
  const out = { home: a.home * (1 - w) + b.home * w, draw: a.draw * (1 - w) + b.draw * w, away: a.away * (1 - w) + b.away * w };
  const s = out.home + out.draw + out.away;
  return { home: out.home / s, draw: out.draw / s, away: out.away / s };
}

// --- pricing ------------------------------------------------------------------------

const H1_SHARE = 0.45; // share of goals in the first half (they come a bit later)
const MAXG = 7; // goals per team per half considered

/**
 * The model for one match: expected goals per team, split into halves, as
 * a grid of (home 1st half, away 1st half, home 2nd half, away 2nd half)
 * probabilities, plus the blended 1X2. Every market is priced from this.
 */
export function matchModel(lh, la, p1x2 = null) {
  const ph = (l) => Array.from({ length: MAXG + 1 }, (_, k) => poisson(k, l));
  const h1 = ph(lh * H1_SHARE);
  const a1 = ph(la * H1_SHARE);
  const h2 = ph(lh * (1 - H1_SHARE));
  const a2 = ph(la * (1 - H1_SHARE));
  const cells = [];
  for (let w = 0; w <= MAXG; w += 1) for (let x = 0; x <= MAXG; x += 1) {
    const pwx = h1[w] * a1[x];
    if (pwx < 1e-7) continue;
    for (let y = 0; y <= MAXG; y += 1) for (let z = 0; z <= MAXG; z += 1) {
      const pr = pwx * h2[y] * a2[z];
      if (pr > 1e-9) cells.push([w, x, y, z, pr]);
    }
  }
  return { lh, la, cells, p1x2, ups: new Map() };
}

const sumWhere = (model, f) => {
  let s = 0;
  for (const [h1, a1, h2, a2, pr] of model.cells) if (f(h1 + h2, a1 + a2, h1, a1, h2, a2)) s += pr;
  return s;
};

/**
 * 1UP / 2UP: a side "wins" if it wins or is ever k goals ahead. Goals of a
 * Poisson match arrive in random order (home with chance lh / (lh + la)), so
 * walk every sequence: { home, away, 1X, X2, 12 } for that k.
 */
export function upChances(lh, la, k) {
  const L = lh + la;
  const q = L > 0 ? lh / L : 0.5;
  const out = { home: 0, away: 0, '1X': 0, X2: 0, 12: 0 };
  let states = new Map([['0|0|0', 1]]); // diff|hitHome|hitAway -> prob
  for (let n = 0; n <= 16; n += 1) {
    const pn = poisson(n, L);
    for (const [key, pr] of states) {
      const [d, hh, ha] = key.split('|').map(Number);
      const w = pn * pr;
      const H = hh || d > 0;
      const A = ha || d < 0;
      if (H) out.home += w;
      if (A) out.away += w;
      if (hh || d >= 0) out['1X'] += w;
      if (ha || d <= 0) out.X2 += w;
      if (hh || ha || d !== 0) out[12] += w;
    }
    const next = new Map();
    for (const [key, pr] of states) {
      const [d, hh, ha] = key.split('|').map(Number);
      for (const [dd, pp] of [[1, q], [-1, 1 - q]]) {
        const nd = d + dd;
        const k2 = `${nd}|${hh || nd >= k ? 1 : 0}|${ha || nd <= -k ? 1 : 0}`;
        next.set(k2, (next.get(k2) ?? 0) + pr * pp);
      }
    }
    states = next;
  }
  return out;
}

/** Our chance for a selection key (see sportybet.js outcomeKey), or null if we can't price it. */
export function chanceOf(model, key) {
  if (!model) return null;
  const [kind, a, b, c] = String(key).split(':');
  const r = model.p1x2;
  const flip = (p, yn) => (yn === 'no' ? 1 - p : p);
  const ups = (k) => {
    if (!model.ups.has(k)) model.ups.set(k, upChances(model.lh, model.la, k));
    return model.ups.get(k);
  };
  switch (kind) {
    case 'home': return r ? r.home : sumWhere(model, (h, aw) => h > aw);
    case 'draw': return r ? r.draw : sumWhere(model, (h, aw) => h === aw);
    case 'away': return r ? r.away : sumWhere(model, (h, aw) => h < aw);
    case '1X': return r ? r.home + r.draw : sumWhere(model, (h, aw) => h >= aw);
    case 'X2': return r ? r.away + r.draw : sumWhere(model, (h, aw) => h <= aw);
    case '12': return r ? r.home + r.away : sumWhere(model, (h, aw) => h !== aw);
    case 'up1':
    case 'up2': {
      const k = kind === 'up1' ? 1 : 2;
      const u = ups(k)[a];
      if (u == null) return null;
      // Keep the blended 1X2's view of who's stronger: scale by it.
      if (r && (a === 'home' || a === 'away')) {
        const raw = sumWhere(model, (h, aw) => (a === 'home' ? h > aw : h < aw));
        return clamp(u + (r[a] - raw), 0.01, 0.99);
      }
      return u;
    }
    case 'over': return sumWhere(model, (h, aw) => h + aw > Number(a));
    case 'under': return sumWhere(model, (h, aw) => h + aw < Number(a));
    case 'h1over': return sumWhere(model, (h, aw, h1, a1) => h1 + a1 > Number(a));
    case 'h1under': return sumWhere(model, (h, aw, h1, a1) => h1 + a1 < Number(a));
    case 'h2over': return sumWhere(model, (h, aw, h1, a1, h2, a2) => h2 + a2 > Number(a));
    case 'h2under': return sumWhere(model, (h, aw, h1, a1, h2, a2) => h2 + a2 < Number(a));
    case 'homeover': return sumWhere(model, (h) => h > Number(a));
    case 'homeunder': return sumWhere(model, (h) => h < Number(a));
    case 'awayover': return sumWhere(model, (h, aw) => aw > Number(a));
    case 'awayunder': return sumWhere(model, (h, aw) => aw < Number(a));
    case 'gg': return sumWhere(model, (h, aw) => h > 0 && aw > 0);
    case 'ng': return sumWhere(model, (h, aw) => !(h > 0 && aw > 0));
    case 'eh': {
      const [x, y] = [Number(a), Number(b)];
      const cmp = { home: (h, aw) => h + x > aw + y, draw: (h, aw) => h + x === aw + y, away: (h, aw) => h + x < aw + y }[c];
      return cmp ? sumWhere(model, cmp) : null;
    }
    case 'ah': {
      const line = Number(a);
      return b === 'home' ? sumWhere(model, (h, aw) => h + line > aw) : sumWhere(model, (h, aw) => h + line < aw);
    }
    case 'bothhalves': return flip(sumWhere(model, (h, aw, h1, a1, h2, a2) => h1 + a1 > 0 && h2 + a2 > 0), a);
    case 'homecs': return flip(sumWhere(model, (h, aw) => aw === 0), a);
    case 'awaycs': return flip(sumWhere(model, (h) => h === 0), a);
    case 'eitherhalf': {
      const p = a === 'home'
        ? sumWhere(model, (h, aw, h1, a1, h2, a2) => h1 > a1 || h2 > a2)
        : sumWhere(model, (h, aw, h1, a1, h2, a2) => a1 > h1 || a2 > h2);
      return flip(p, b);
    }
    case 'range': return sumWhere(model, (h, aw) => h + aw >= Number(a) && h + aw <= Number(b));
    case 'tts': {
      const f = { none: (h, aw) => h === 0 && aw === 0, home: (h, aw) => h > 0 && aw === 0, away: (h, aw) => h === 0 && aw > 0, both: (h, aw) => h > 0 && aw > 0 }[a];
      return f ? sumWhere(model, f) : null;
    }
    case 'first': {
      const none = Math.exp(-(model.lh + model.la));
      if (a === 'none') return none;
      const share = model.lh / (model.lh + model.la);
      return (1 - none) * (a === 'home' ? share : 1 - share);
    }
    default: return null;
  }
}

const pick = (market, key, prob, odds, booked) => ({
  market, key, p: prob, fair: round2(1 / prob), odds: round2(odds ?? 1 / prob), booked, edge: booked ? prob * odds - 1 : 0,
});

// Picks below this price aren't worth a slip spot (over 0.5 goals at 1.04...).
const MIN_PICK_ODDS = 1.1;

/**
 * Every market we can price. With a SportyBet event: all its selections at
 * its odds, our chance blended with SportyBet's own (40/60, 25/75 on handicaps) (theirs alone when
 * we have no numbers for the match). Without: the other bookie's prices or
 * fair prices, for the main markets.
 */
export function candidates({ home, away, model, book = {} }, sb = null) {
  let list;
  if (sb?.selections?.length) {
    // SportyBet's names -> ESPN's, so a slip reads the same everywhere.
    const rename = (label) => label.split(sb.home).join(home.name).split(sb.away).join(away.name);
    list = sb.selections.map((s) => {
      const ours = chanceOf(model, s.key);
      // SportyBet's numbers see lineups and the market; ours see form and h2h.
      // Ours count for less on handicaps and team goals, where a 5-game sample misleads most.
      const w = ['handicap', 'team goals', 'half goals'].includes(familyOf(s.key)) ? 0.25 : 0.4;
      const prob = ours == null ? s.sbProb : w * ours + (1 - w) * s.sbProb;
      const book = { eventId: s.eventId, marketId: s.marketId, specifier: s.specifier, outcomeId: s.outcomeId, market: s.market, outcome: s.outcome, sbHome: sb.home, sbAway: sb.away };
      return { ...pick(rename(s.label), s.key, prob, s.odds, true), sporty: true, book };
    });
  } else {
    if (!model) return [];
    const c = (label, key, odds = null) => pick(label, key, chanceOf(model, key), odds, Boolean(odds));
    list = [
      c(`${home.name} to win`, 'home', book.home),
      c('draw', 'draw', book.draw),
      c(`${away.name} to win`, 'away', book.away),
      c(`${home.name} or draw (1X)`, '1X'),
      c(`${away.name} or draw (X2)`, 'X2'),
      c('either team to win (12)', '12'),
      c(`${home.name} to win (1UP)`, 'up1:home'),
      c(`${away.name} to win (1UP)`, 'up1:away'),
      c('over 1.5 goals', 'over:1.5'),
      c('over 2.5 goals', 'over:2.5', book.line === 2.5 ? book.over : null),
      c('under 2.5 goals', 'under:2.5', book.line === 2.5 ? book.under : null),
      c('under 3.5 goals', 'under:3.5', book.line === 3.5 ? book.under : null),
      c('over 3.5 goals', 'over:3.5', book.line === 3.5 ? book.over : null),
      c('both teams to score (GG)', 'gg'),
      c('not both teams to score (NG)', 'ng'),
      c(`${home.name} over 0.5 goals`, 'homeover:0.5'),
      c(`${away.name} over 0.5 goals`, 'awayover:0.5'),
    ];
  }
  return list.filter((x) => x.p > 0.05 && x.p < 0.97 && x.odds >= MIN_PICK_ODDS);
}

/** A match we only have SportyBet's prices for: picks on their numbers alone. */
export function sportyOnly(ev) {
  const home = { name: ev.home };
  const away = { name: ev.away };
  // Live matches land here too: SportyBet's in-play probabilities already
  // know the score and the minute; our pre-match numbers don't.
  return {
    home, away, league: ev.league, date: new Date(ev.start).toISOString(), modelled: false, sb: ev, form: null,
    live: ev.live ? { minute: ev.minute, score: ev.score } : null,
    picks: candidates({ home, away, model: null }, ev),
  };
}

const RISK = {
  safe: { minOdds: 1.2, maxOdds: 1.6 },
  balanced: { minOdds: 1.45, maxOdds: 2.3 },
  risky: { minOdds: 2.0, maxOdds: 6 },
};

// Odds per selection when building a slip up to a target.
const LEG = {
  safe: { minOdds: 1.12, maxOdds: 1.5 },
  balanced: { minOdds: 1.15, maxOdds: 2.2 },
  risky: { minOdds: 1.3, maxOdds: 4 },
};
export const MAX_LEGS = 40;
export const DEFAULT_MIN_CHANCE = 0.8;
export const RISKY_MIN_CHANCE = 0.55;

/** The one pick for a match at a risk level: most likely, within that odds range, value first. */
export function bestPick(analysis, risk = 'balanced') {
  const r = RISK[risk] ?? RISK.balanced;
  const inRange = analysis.picks.filter((x) => x.odds >= r.minOdds && x.odds <= r.maxOdds);
  const pool = inRange.length ? inRange : analysis.picks;
  // Score: likelihood, with a bonus where the bookie pays more than it should.
  return [...pool].sort((a, b) => b.p + Math.max(0, b.edge) * 0.5 - (a.p + Math.max(0, a.edge) * 0.5))[0] ?? null;
}

/**
 * The selections for a slip that must reach `target` total odds: one per
 * match, every one at least `minChance` likely, cheapest first, where cost
 * is how much chance a pick gives up for the odds it adds (-ln p / ln odds).
 * The last one is picked to land just over the target instead of far past it.
 */
/** Which kind of market a key is, so one kind doesn't fill a slip. */
export function familyOf(key) {
  const kind = String(key).split(':')[0];
  if (['home', 'draw', 'away'].includes(kind)) return '1x2';
  if (['1X', 'X2', '12'].includes(kind)) return 'double chance';
  if (kind === 'up1' || kind === 'up2') return '1up/2up';
  if (kind === 'over' || kind === 'under' || kind === 'range') return 'goals';
  if (/^h[12](over|under)$/.test(kind)) return 'half goals';
  if (/^(home|away)(over|under)$/.test(kind) || /cs$/.test(kind) || kind === 'tts') return 'team goals';
  if (kind === 'eh' || kind === 'ah') return 'handicap';
  return kind;
}

export const FAMILY_CAP = 4; // most picks of one kind per slip (relaxed only if the target can't be reached otherwise)

export function chooseForTarget(analyses, target, risk = 'balanced', maxLegs = MAX_LEGS, minChance = DEFAULT_MIN_CHANCE, cap = FAMILY_CAP) {
  const r = LEG[risk] ?? LEG.balanced;
  const options = analyses.map((analysis) => {
    const pool = analysis.picks
      .filter((x) => x.odds >= r.minOdds && x.odds <= r.maxOdds && x.p >= minChance)
      .map((x) => ({ x, cost: -Math.log(x.p) / Math.log(x.odds) }))
      .sort((a, b) => a.cost - b.cost);
    return pool.length ? { analysis, pool, cost: pool[0].cost } : null;
  // Live games are only here when someone asked for them: they go first.
  }).filter(Boolean).sort((a, b) => Number(Boolean(b.analysis.live)) - Number(Boolean(a.analysis.live)) || a.cost - b.cost);

  const chosen = [];
  const used = new Map(); // family -> count
  const open = (x) => (used.get(familyOf(x.key)) ?? 0) < cap;
  const take = (analysis, x) => {
    chosen.push({ analysis, pick: x });
    used.set(familyOf(x.key), (used.get(familyOf(x.key)) ?? 0) + 1);
  };
  let total = 1;
  for (let i = 0; i < options.length && total < target && chosen.length < maxLegs; i += 1) {
    const need = target / total;
    const mine = options[i].pool.find((y) => open(y.x))?.x;
    if (!mine) continue;
    if (mine.odds >= need) {
      // This one finishes it: the most likely pick left (any match) that still reaches the target.
      const finishers = options.slice(i).flatMap((o) => o.pool.filter((y) => y.x.odds >= need && open(y.x)).map((y) => ({ o, x: y.x })));
      const best = finishers.sort((a, b) => b.x.p - a.x.p)[0];
      take(best.o.analysis, best.x);
      total *= best.x.odds;
      break;
    }
    take(options[i].analysis, mine);
    total *= mine.odds;
  }
  // Couldn't reach it with variety: allow more of a kind rather than come up short.
  if (total < target && cap < maxLegs) return chooseForTarget(analyses, target, risk, maxLegs, minChance, cap + 3);
  return chosen;
}

export function confidence(p) {
  return p >= 0.75 ? 'strong' : p >= 0.6 ? 'decent' : p >= 0.45 ? 'fair' : 'long shot';
}

// --- fetching -------------------------------------------------------------------

async function summaryOf(eventId) {
  return getJson(`${ESPN}/all/summary?event=${eventId}`, SUMMARY_TTL);
}

/** Map with at most `limit` at a time (ESPN gets one request per match). */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i]).catch(() => null);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');

/** ESPN's upcoming matches in the next `days` days for these league slugs, soonest first. */
export async function upcoming({ slugs = SCAN_LEAGUES, days = 2 } = {}) {
  // ESPN takes one day per request (a range is a 400).
  const dayList = Array.from({ length: clamp(days, 1, 4) }, (_, i) => ymd(new Date(Date.now() + i * 86400_000)));
  const boards = await Promise.all(
    slugs.flatMap((s) => dayList.map((d) => getJson(`${ESPN}/${s}/scoreboard?dates=${d}`, BOARD_TTL))),
  );
  const seen = new Set();
  const out = [];
  for (const b of boards) {
    for (const e of b?.events ?? []) {
      const m = toMatch(e);
      if (m.state !== 'pre' || seen.has(m.id) || new Date(m.date) < Date.now()) continue;
      seen.add(m.id);
      out.push({ ...m, league: b.leagues?.[0]?.name ?? m.league });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** Words a headline uses for a team: "Manchester City" -> manchester city, man city. */
export function newsKeys(name) {
  const n = String(name ?? '').toLowerCase();
  const keys = [n];
  const core = n.replace(/\b(fc|afc|cf|sc|ac|the|de|club)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const words = core.split(' ').filter((w) => w.length >= 4 && !['city', 'united', 'town', 'real', 'sporting', 'athletic'].includes(w));
  if (words[0]) keys.push(words[0]);
  if (n.startsWith('manchester ')) keys.push(`man ${n.split(' ')[1]}`, n.includes('united') ? 'man utd' : 'city');
  if (/tottenham/.test(n)) keys.push('spurs');
  if (/wolverhampton/.test(n)) keys.push('wolves');
  if (/internazionale/.test(n)) keys.push('inter');
  return [...new Set(keys.filter(Boolean))];
}

/** Injury / team news headlines for a fixture (newest first, last 5 days). */
export async function teamNews(home, away) {
  const found = await searchNews(`${home} ${away} team news injury`, 12).catch(() => []);
  const [kh, ka] = [newsKeys(home), newsKeys(away)];
  const has = (s, keys) => keys.some((k) => s.includes(k));
  const about = (t) => {
    const s = t.toLowerCase();
    // Another fixture of one of them ("barcelona vs man city") is noise.
    if (/\s(vs\.?|v)\s/.test(s)) return has(s, kh) && has(s, ka);
    return has(s, kh) || has(s, ka);
  };
  const fresh = found.filter((n) => (!n.at || Date.now() - n.at < 5 * 86400_000) && about(n.title ?? ''));
  return fresh.slice(0, 4).map((n) => n.title);
}

/** Full look at a team's next match, at SportyBet's prices when it's listed: { analysis, news } or { error }. */
export async function matchFor(teamName) {
  const team = await findTeam(teamName);
  if (!team) return { error: 'no_team', name: teamName };
  const matches = await teamMatchList(team.id);
  const next = matches.find((m) => m.state === 'pre' && new Date(m.date) > Date.now());
  if (!next) return { error: 'no_fixture', name: team.name };
  const [summary, events] = await Promise.all([summaryOf(next.id), upcomingEvents(Object.keys(TOURNAMENTS), 8)]);
  const sb = findFixture(events, next.home.name, next.away.name, new Date(next.date).getTime());
  const analysis = summary ? analyse(summary, sb) : null;
  if (!analysis) return { error: 'no_data', name: team.name };
  const news = await teamNews(analysis.home.name, analysis.away.name);
  return { analysis, news };
}

/**
 * Picks across upcoming matches in the top 10 leagues and the European
 * cups (or one league), priced at SportyBet's odds:
 * { picks: [{ analysis, pick }], total, chance, scanned, short } or { error }.
 * With targetOdds: as many selections as it takes to reach it.
 */
export async function slip({ league = '', count = 3, risk = 'balanced', targetOdds = 0, days = 0, minChance = null, includeLive = false, live: liveMode = includeLive ? 'mixed' : 'none' } = {}) {
  // liveMode: 'none' (upcoming only), 'mixed' (live + upcoming), 'only' (live games only).
  const slug = league ? leagueSlug(league) : null;
  if (league && !slug) return { error: 'no_league', name: league };
  const tids = slug ? [tournamentForSlug(slug)].filter(Boolean) : Object.keys(TOURNAMENTS);
  // One league plays once or twice a week: look further ahead for it.
  const span = days || (slug ? 4 : targetOdds > 30 ? 3 : 2);
  const slugs = slug ? [slug] : tids.map((t) => TOURNAMENTS[t].espn);
  const onlyLive = liveMode === 'only';
  const [events, espn, live] = await Promise.all([
    tids.length && !onlyLive ? upcomingEvents(tids, span) : [],
    onlyLive ? [] : upcoming({ slugs, days: span }),
    liveMode !== 'none' && tids.length ? liveEvents(tids) : [],
  ]);
  if (onlyLive && !live.length) return { error: 'no_live', league };

  let analysed;
  if (onlyLive) {
    analysed = [];
  } else if (events.length) {
    analysed = await mapLimit(events.slice(0, MAX_SCAN), 8, async (ev) => {
      const m = findFixture(espn, ev.home, ev.away, ev.start);
      const s = m ? await summaryOf(m.id) : null;
      const a = s ? analyse(s, ev) : null;
      return a ? { ...a, league: ev.league } : sportyOnly(ev);
    });
  } else {
    // SportyBet down or the league isn't on our list: ESPN's prices instead.
    analysed = await mapLimit(espn.slice(0, MAX_SCAN), 8, async (m) => {
      const s = await summaryOf(m.id);
      const a = s ? analyse(s) : null;
      return a ? { ...a, league: a.league || m.league } : null;
    });
  }
  // One entry per match, whatever source it came from (live first).
  const seen = new Set();
  analysed = [...live.map(sportyOnly), ...analysed].filter((a) => {
    if (!a?.picks?.length) return false;
    const key = a.sb?.id ?? `${a.home.name}|${a.away.name}|${String(a.date).slice(0, 10)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!analysed.length) return { error: 'no_fixtures', league };

  // Per-pick floor: 80% by default; "risky" (they don't care about safety) drops it.
  const floor = minChance ?? (targetOdds > 1 ? (risk === 'risky' ? RISKY_MIN_CHANCE : DEFAULT_MIN_CHANCE) : 0);
  let chosen;
  if (targetOdds > 1) {
    chosen = chooseForTarget(analysed, targetOdds, risk, MAX_LEGS, floor);
    const reached = chosen.reduce((t, x) => t * x.pick.odds, 1) >= targetOdds;
    // Not enough matches in the window for picks that safe: look further ahead.
    if (!reached && !days && span < 4 && !onlyLive) return slip({ league, count, risk, targetOdds, days: 4, minChance, live: liveMode });
  } else {
    chosen = analysed
      .map((analysis) => ({ analysis, pick: bestPick({ ...analysis, picks: analysis.picks.filter((x) => x.p >= floor) }, risk) }))
      .filter((x) => x.pick)
      .sort((a, b) => Number(Boolean(b.analysis.live)) - Number(Boolean(a.analysis.live))
        || b.pick.p + Math.max(0, b.pick.edge) * 0.5 - (a.pick.p + Math.max(0, a.pick.edge) * 0.5))
      .slice(0, clamp(Math.round(count) || 3, 1, MAX_PICKS));
  }
  if (!chosen.length) return { error: 'no_picks', league };
  chosen.sort((a, b) => (a.analysis.date < b.analysis.date ? -1 : 1));
  const total = round2(chosen.reduce((t, x) => t * x.pick.odds, 1));
  const chance = chosen.reduce((t, x) => t * x.pick.p, 1);
  return {
    picks: chosen, total, chance, scanned: analysed.length, sporty: Boolean(events.length || live.length),
    target: targetOdds > 1 ? targetOdds : 0, short: targetOdds > 1 && total < targetOdds, floor,
  };
}

// --- text -------------------------------------------------------------------

const tableLine = (name, t) => (t ? `${name} ${ordinal(t.rank)}${t.points != null ? ` (${t.points} pts)` : ''}` : '');

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
}

const priceOf = (x) => `${x.odds.toFixed(2)}${x.booked ? '' : ' (fair price)'}`;

function sportyLine(sb) {
  const o = (k) => sb.selections.find((s) => s.key === k)?.odds?.toFixed(2) ?? '-';
  return `sportybet: 1 ${o('home')} | X ${o('draw')} | 2 ${o('away')} | over 2.5 ${o('over:2.5')}, under ${o('under:2.5')} | GG ${o('gg')}, NG ${o('ng')}`;
}

/** The full breakdown of one match. */
export function analysisText(a, news = [], risk = 'balanced') {
  const lines = [`*${a.home.name} vs ${a.away.name}* ⚽`, `${a.league}, ${kickoff(a.date)} GMT`];
  const f = (name, x) => (x.played ? `${name} ${x.results} (scored ${x.gf}, let in ${x.ga})` : `${name}: no recent games listed`);
  lines.push(`form, latest first: ${f(a.home.name, a.form.home)} | ${f(a.away.name, a.form.away)}`);
  if (a.h2h.games) {
    lines.push(`last ${a.h2h.games} meetings: ${a.home.name} ${a.h2h.home} wins, ${a.h2h.draw} draws, ${a.away.name} ${a.h2h.away} wins (${round2(a.h2h.goals / a.h2h.games)} goals a game)`);
    lines.push(...a.h2h.lines.slice(0, 3).map((l) => `   ${l}`));
  }
  const tl = [tableLine(a.home.name, a.table.home), tableLine(a.away.name, a.table.away)].filter(Boolean);
  if (tl.length) lines.push(`table: ${tl.join(', ')}`);
  if (a.sb) lines.push(sportyLine(a.sb));
  else if (a.book.home) {
    lines.push(`odds (not on sportybet's list, international bookie): 1 ${a.book.home} | X ${a.book.draw} | 2 ${a.book.away}${a.book.line ? ` | over ${a.book.line} ${a.book.over ?? '-'}, under ${a.book.under ?? '-'}` : ''}`);
  }
  lines.push(`chances: ${a.home.name} ${pct(a.p.home)}, draw ${pct(a.p.draw)}, ${a.away.name} ${pct(a.p.away)}; over 2.5 ${pct(a.p.over25)}; both score ${pct(a.p.btts)} (expected goals ${a.p.xgHome}-${a.p.xgAway})`);
  const top = bestPick(a, risk);
  if (top) lines.push(`pick: *${top.market}* @ ${priceOf(top)}, ${pct(top.p)} likely (${confidence(top.p)})`);
  const safe = bestPick(a, 'safe');
  if (safe && safe !== top) lines.push(`safer: ${safe.market} @ ${priceOf(safe)}, ${pct(safe.p)}`);
  const value = a.picks.filter((x) => x.booked && x.edge > 0.04).sort((x, y) => y.edge - x.edge)[0];
  if (value) lines.push(`value: ${value.market} @ ${value.odds.toFixed(2)} (we make it ${pct(value.p)}, the price says ${pct(1 / value.odds)})`);
  if (news.length) lines.push('team news:', ...news.map((n) => `   - ${n}`));
  else lines.push('team news: nothing recent found on injuries');
  return lines.join('\n');
}

/** A slip of picks: just the matches and the selections, then the total. */
export function slipText(r) {
  // Only claim the target when it was reached.
  const head = r.target && !r.short ? `*${r.target}+ odds slip* 🎯` : '*slip* 🎯';
  const lines = [head];
  r.picks.forEach(({ analysis: a, pick: x }, i) => {
    const now = a.live ? ` (🔴 live ${a.live.minute}', ${a.live.score})` : '';
    lines.push(`${i + 1}. ${a.home.name} vs ${a.away.name}${now}: *${x.market}* @ ${x.odds.toFixed(2)}`);
  });
  lines.push('', `total odds: *${r.total.toFixed(2)}*${r.sporty ? '' : ' (estimated)'}`);
  if (r.short) lines.push(`(asked for ${r.target}, but there aren't enough matches for picks that safe: this is as far as it goes)`);
  if (!r.sporty) lines.push(`(couldn't reach sportybet just now, so these odds are estimates and it can't be booked)`);
  if (r.picks.some(({ pick: x }) => x.book)) lines.push('', `want it on sportybet? just say "book it" and i'll book it for you 🎟️`);
  return lines.join('\n');
}

/** What a booking needs, per pick: names, kick-off, the selection and SportyBet's ids. */
export function bookable(r) {
  return {
    total: r.total,
    picks: r.picks.filter(({ pick: x }) => x.book).map(({ analysis: a, pick: x }) => ({
      home: a.home.name, away: a.away.name, kickoff: a.date, league: a.league, selection: x.market, odds: x.odds, ...x.book,
    })),
  };
}

const ERRORS = {
  no_team: (r) => `couldn't find a team called "${r.name}"`,
  no_fixture: (r) => `${r.name} have no upcoming match listed`,
  no_data: (r) => `no match data for ${r.name}'s next game yet`,
  no_league: (r) => `don't know the league "${r.name}"`,
  no_live: () => 'no live games in the top leagues right now (or none early enough to bet on)',
  no_picks: () => "couldn't build that one: no picks fit. allow a lower chance per pick, or more days/leagues",
  no_fixtures: () => 'no upcoming matches found in the next couple of days',
};

// --- the tool the model calls -------------------------------------------------------

export const BETTING_TOOL = {
  name: 'betting_tips',
  description:
    'Betting analysis and picks for upcoming football matches at SportyBet Ghana\'s live odds: scans the top 10 leagues and the European cups, ' +
    'checks both teams\' form, head-to-head, table and injury news, and gives probabilities and picks. Call it for any prediction, odds, tips, ' +
    'slip, accumulator, "sure odds", banker, over/under or GG question. team = one match (that team\'s next game); otherwise a slip. ' +
    'For "a 100 odds slip" / "50+ odds" pass target_odds and it picks as many selections as it takes. ' +
    'Use the conversation: if they just talked about the games today or one competition ("today is champions league"), pass days: 1 and/or that league.',
  parameters: {
    type: 'object',
    properties: {
      team: { type: 'string', description: 'a team, for a full breakdown of its next match ("arsenal", "man u").' },
      league: { type: 'string', description: 'only scan this league or cup ("premier league", "champions league").' },
      picks: { type: 'number', description: 'how many selections they want (default 3, max 10). leave out when target_odds is given.' },
      live: { type: 'string', enum: ['none', 'mixed', 'only'], description: 'live (in-play) games: none (default), mixed (live + upcoming, when they say add/include live), only (when they want only live games).' },
      target_odds: { type: 'number', description: 'total odds the slip must reach ("100 odds", "50+ odds", "5 odds"). every selection stays 80%+ likely unless min_chance says otherwise.' },
      min_chance: { type: 'number', description: 'lowest chance each selection may have, 0-1 ("each pick at least 80%" = 0.8). default 0.8 for target-odds slips.' },
      risk: { type: 'string', enum: ['safe', 'balanced', 'risky'], description: 'safe = many low-odds picks; risky = fewer big-odds picks and picks down to 55% each. use risky when they say safety does not matter or the odds MUST be reached. default balanced.' },
      days: { type: 'number', description: 'how many days ahead to look (1 = today only; default 2, or 3 for big target odds; max 4).' },
    },
  },
};

const NOTE =
  'odds are sportybet ghana\'s live decimal odds. ' +
  'for one match give the pick and the main reason (form, h2h, injuries) in a few lines, your usual style. ' +
  'these are estimates, not sure things: say so once, briefly, and never tell anyone to bet more, chase losses or that anything is guaranteed or "sure". ' +
  'a big-odds slip rarely lands as a whole even with safe picks: never claim a high chance for the whole slip. ' +
  'for a sportybet booking code they just say "book it". never say you are booking it or that a code is coming: only "book it" from them does that.';

/** Run a betting_tips call: { text, note } or { error }. */
export const LIVE_OFF = 'live games are off here. only the admin can turn them on';

export async function bettingTool(args = {}, { allowLive = false } = {}) {
  const risk = RISK[args.risk] ? args.risk : 'balanced';
  try {
    if (args.team) {
      const r = await matchFor(String(args.team).slice(0, 60));
      if (r.error) return { error: ERRORS[r.error](r) };
      logger.info({ team: args.team }, 'match analysed');
      return { text: analysisText(r.analysis, r.news, risk), note: NOTE };
    }
    const r = await slip({
      league: String(args.league ?? '').slice(0, 60),
      count: Number(args.picks) || 3,
      risk,
      targetOdds: clamp(Number(args.target_odds) || 0, 0, 100_000),
      days: args.days ? clamp(Number(args.days) || 2, 1, 4) : 0,
      // Live games only where the admin allows them (or it's the admin asking).
      live: allowLive ? liveModeOf(args) : 'none',
      minChance: args.min_chance ? clamp(Number(args.min_chance) > 1 ? Number(args.min_chance) / 100 : Number(args.min_chance), 0.3, 0.95) : null,
    });
    if (r.error) return { error: ERRORS[r.error](r) };
    logger.info({ league: args.league, picks: r.picks.length, risk, total: r.total, live: r.picks.filter((x) => x.analysis.live).length }, 'slip built');
    const blocked = liveModeOf(args) !== 'none' && !allowLive ? ` they asked for live games, but ${LIVE_OFF}: tell them briefly, the slip has only upcoming games.` : '';
    return { text: slipText(r), note: NOTE + blocked, slip: bookable(r) };
  } catch (err) {
    logger.warn({ err: err.message }, 'betting tool failed');
    return { error: "couldn't get the match data right now" };
  }
}

/** "!tips", "!tips arsenal", "!tips epl 5", "!tips 100 odds", "!tips 50+ odds risky". */
/**
 * Live games wanted? 'only' ("only live games", "live games only", "just
 * live"), 'none' ("no live", "without live", "don't add live"), 'mixed'
 * ("add live games", "mix in live", "with live"), or null (not mentioned).
 */
export function liveFromText(text = '') {
  const t = ` ${String(text).toLowerCase().replace(/[’']/g, '')} `;
  if (!/\b(live|in-?play)\b/.test(t)) return null;
  if (/\b(no|without|exclude|excluding|skip|dont|do not|not|zero)\b[^.,!?]{0,20}\b(live|in-?play)\b|\b(live|in-?play)\b[^.,!?]{0,12}\b(no|not|out)\b/.test(t)) return 'none';
  if (/\b(only|just|purely|all)\b[^.,!?]{0,12}\b(live|in-?play)\b|\b(live|in-?play)\b(\s+(games?|matches|ones))?\s+only\b/.test(t)) return 'only';
  return 'mixed';
}

/** The live mode a tool call asks for (old include_live: true means mixed). */
export function liveModeOf(args = {}) {
  if (['none', 'mixed', 'only'].includes(args.live)) return args.live;
  return args.include_live ? 'mixed' : 'none';
}

/**
 * What a chat message says about the slip, so the model can't drop it: the
 * league or cup named, live games, the total odds, "safety doesn't matter",
 * a per-pick chance. Only what's actually there.
 */
export function argsFromText(text = '') {
  const t = ` ${String(text).toLowerCase().replace(/[’']/g, '')} `;
  const out = {};
  const names = Object.keys(LEAGUES).sort((a, b) => b.length - a.length);
  const league = names.find((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t));
  if (league) out.league = league;
  const live = liveFromText(t);
  if (live) out.live = live;
  if (/\btoday\b/.test(t)) out.days = 1;
  const odds = t.match(/(\d+(?:\.\d+)?)\s*\+?\s*odds\b/);
  if (odds) out.target_odds = Number(odds[1]);
  if (/\b(dont|do not|doesnt|does not)\s+care\b.*\bsafe|\bmust reach\b|\brisky\b|\bno matter (the )?risk\b/.test(t)) out.risk = 'risky';
  const chance = t.match(/(\d{2})\s*%/);
  if (chance) out.min_chance = Number(chance[1]) / 100;
  return out;
}

export function parseTipsArgs(raw = '') {
  let text = ` ${String(raw).toLowerCase()} `;
  const out = {};
  const live = liveFromText(text);
  if (live) {
    out.live = live;
    text = text.replace(/\b(no|without|only|just|mix(ed)?|with|live|in-?play|games?)\b/g, ' ');
  }
  const risk = text.match(/\b(safe|balanced|risky)\b/);
  if (risk) {
    out.risk = risk[1];
    text = text.replace(risk[0], ' ');
  }
  const chance = text.match(/(\d{2})\s*%/);
  if (chance) {
    out.min_chance = Number(chance[1]) / 100;
    text = text.replace(chance[0], ' ');
  }
  const target = text.match(/(\d+(?:\.\d+)?)\s*\+?\s*odds\b/);
  if (target) {
    out.target_odds = Number(target[1]);
    text = text.replace(target[0], ' ');
  }
  const n = text.match(/\b(\d{1,2})\b/);
  if (n) {
    out.picks = Number(n[1]);
    text = text.replace(n[0], ' ');
  }
  const name = text.replace(/\b(picks?|games?|matches|tips?|slip|today|tomorrow|odds)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (/\btoday\b/.test(raw)) out.days = 1;
  if (name) {
    if (leagueSlug(name)) out.league = name;
    else out.team = name;
  }
  return out;
}

/** !tips: { text, slip? } (slip: what "book it" books). */
export async function tipsResult(raw = '', { allowLive = false } = {}) {
  const args = parseTipsArgs(raw);
  if (liveModeOf(args) !== 'none' && !allowLive) return { text: LIVE_OFF };
  const r = await bettingTool(args, { allowLive });
  if (r.error) return { text: r.error };
  return { text: `${r.text}\n\n_estimates, not guarantees. only stake what you can lose._`, slip: r.slip };
}

export async function tipsText(raw = '') {
  return (await tipsResult(raw)).text;
}
