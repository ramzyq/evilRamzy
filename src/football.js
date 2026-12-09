/**
 * Football that's actually current: live scores, results with goal scorers
 * and cards, next fixtures, a league's matchday and its table.
 *
 * Source: ESPN's public scoreboard API (no key, live, every major league and
 * cup). Team names are resolved the way people say them: nicknames and
 * short forms ("man u", "spurs", "barca", "the gunners", "black stars") via
 * a local list, then ESPN's own search, which knows most others. Ghana
 * Premier League data on ESPN runs months behind, so Ghanaian clubs fall
 * back to TheSportsDB (live.js).
 *
 * Default is always "now": a live match if there is one, else the latest
 * result and the next fixture. A date is only used when someone names one.
 */
import { logger } from './logger.js';
import { teamMatches as sportsDbMatches, matchLines as sportsDbLines } from './live.js';

const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/soccer';
const ESPN_TABLE = 'https://site.api.espn.com/apis/v2/sports/soccer';
const SEARCH = 'https://site.web.api.espn.com/apis/search/v2';

const cache = new Map(); // url -> { at, value }

export async function getJson(url, ttlMs) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(12_000), headers: { accept: 'application/json' } });
    if (!resp.ok) {
      logger.warn({ status: resp.status, path: new URL(url).pathname }, 'football data fetch failed');
      return null;
    }
    const value = await resp.json();
    cache.set(url, { at: Date.now(), value });
    return value;
  } catch (err) {
    logger.warn({ err: err.message }, 'football data fetch failed');
    return null;
  }
}

const LIVE_TTL = 45_000;
const DAY_TTL = 10 * 60_000;
const TEAM_TTL = 7 * 24 * 60 * 60_000;

// --- names --------------------------------------------------------------------

/** Nicknames and short forms ESPN's search may not know -> a name it does. */
export const NICKNAMES = {
  // England
  'man u': 'Manchester United', 'man utd': 'Manchester United', 'man united': 'Manchester United', 'manchester utd': 'Manchester United',
  united: 'Manchester United', 'red devils': 'Manchester United', mufc: 'Manchester United', mu: 'Manchester United',
  'man city': 'Manchester City', city: 'Manchester City', 'the citizens': 'Manchester City', citizens: 'Manchester City', mcfc: 'Manchester City', 'sky blues': 'Manchester City',
  arsenal: 'Arsenal', gunners: 'Arsenal', 'the gunners': 'Arsenal', afc: 'Arsenal',
  chelsea: 'Chelsea', 'the blues': 'Chelsea', blues: 'Chelsea', cfc: 'Chelsea',
  liverpool: 'Liverpool', pool: 'Liverpool', lfc: 'Liverpool', 'the reds': 'Liverpool', reds: 'Liverpool',
  spurs: 'Tottenham Hotspur', tottenham: 'Tottenham Hotspur', thfc: 'Tottenham Hotspur',
  toon: 'Newcastle United', magpies: 'Newcastle United', newcastle: 'Newcastle United', nufc: 'Newcastle United',
  villa: 'Aston Villa', avfc: 'Aston Villa', wolves: 'Wolverhampton Wanderers', forest: 'Nottingham Forest', 'nottm forest': 'Nottingham Forest',
  palace: 'Crystal Palace', 'the eagles': 'Crystal Palace', toffees: 'Everton', hammers: 'West Ham United', 'west ham': 'West Ham United', irons: 'West Ham United',
  seagulls: 'Brighton & Hove Albion', brighton: 'Brighton & Hove Albion', cherries: 'AFC Bournemouth', bournemouth: 'AFC Bournemouth',
  bees: 'Brentford', cottagers: 'Fulham', foxes: 'Leicester City', leicester: 'Leicester City', saints: 'Southampton', leeds: 'Leeds United',
  // Spain / Italy / Germany / France / Portugal / Netherlands / Turkey / Saudi
  barca: 'Barcelona', 'barça': 'Barcelona', fcb: 'Barcelona', blaugrana: 'Barcelona',
  madrid: 'Real Madrid', real: 'Real Madrid', 'los blancos': 'Real Madrid', rmcf: 'Real Madrid',
  atleti: 'Atlético Madrid', 'atletico': 'Atlético Madrid', 'atletico madrid': 'Atlético Madrid', sevilla: 'Sevilla', betis: 'Real Betis',
  juve: 'Juventus', 'old lady': 'Juventus', inter: 'Internazionale', 'inter milan': 'Internazionale', milan: 'AC Milan', 'ac milan': 'AC Milan', rossoneri: 'AC Milan',
  napoli: 'Napoli', roma: 'AS Roma', lazio: 'Lazio', atalanta: 'Atalanta',
  bayern: 'Bayern Munich', 'bayern munchen': 'Bayern Munich', fcb_munich: 'Bayern Munich', bvb: 'Borussia Dortmund', dortmund: 'Borussia Dortmund',
  leverkusen: 'Bayer Leverkusen', leipzig: 'RB Leipzig',
  psg: 'Paris Saint-Germain', paris: 'Paris Saint-Germain', om: 'Marseille', marseille: 'Marseille', lyon: 'Lyon', monaco: 'AS Monaco',
  benfica: 'Benfica', porto: 'FC Porto', sporting: 'Sporting CP', ajax: 'Ajax', psv: 'PSV Eindhoven', feyenoord: 'Feyenoord Rotterdam',
  galatasaray: 'Galatasaray', fenerbahce: 'Fenerbahce', 'al nassr': 'Al Nassr', 'al hilal': 'Al Hilal', 'al ittihad': 'Al Ittihad', 'inter miami': 'Inter Miami CF',
  // Ghana and Africa
  'black stars': 'Ghana', ghana: 'Ghana', 'black queens': 'Ghana women', 'black satellites': 'Ghana U20', 'black starlets': 'Ghana U17',
  'super eagles': 'Nigeria', 'elephants': 'Ivory Coast', "cote d'ivoire": 'Ivory Coast', 'atlas lions': 'Morocco', pharaohs: 'Egypt',
  'teranga lions': 'Senegal', bafana: 'South Africa', 'bafana bafana': 'South Africa', 'indomitable lions': 'Cameroon',
  kotoko: 'Asante Kotoko', 'asante kotoko': 'Asante Kotoko', 'porcupine warriors': 'Asante Kotoko', porcupines: 'Asante Kotoko',
  hearts: 'Hearts of Oak', 'accra hearts': 'Hearts of Oak', phobians: 'Hearts of Oak', 'hearts of oak': 'Hearts of Oak',
  medeama: 'Medeama SC', 'mauve and yellow': 'Medeama SC', aduana: 'Aduana Stars', 'dreams fc': 'Dreams FC', dreams: 'Dreams FC',
  'nations fc': 'Nations FC', 'bechem united': 'Bechem United', 'berekum chelsea': 'Berekum Chelsea', 'legon cities': 'Legon Cities',
  'great olympics': 'Accra Great Olympics', olympics: 'Accra Great Olympics', 'karela': 'Karela United', 'bibiani gold stars': 'Bibiani Gold Stars',
  'al ahly': 'Al Ahly', zamalek: 'Zamalek', 'mamelodi sundowns': 'Mamelodi Sundowns', sundowns: 'Mamelodi Sundowns',
};

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9' &]+/g, ' ').replace(/\s+/g, ' ').trim();

/** "who won between man u and spurs" style input is handled by the model; this takes one team name. */
export function canonicalName(input) {
  const n = norm(input).replace(/^(the )?(fc |sc )?/, (m) => (NICKNAMES[norm(input)] ? m : '')).trim();
  return NICKNAMES[norm(input)] ?? NICKNAMES[n] ?? String(input).trim();
}

const YOUTH_OR_WOMEN = /\b(u-?\d{2}|under[- ]?\d{2}|women|womens|ladies|reserves|ii|b team|academy|youth)\b/i;

/**
 * The team someone means: { id, name, league } or null. Prefers the senior
 * men's side unless the words ask for women / youth.
 */
export async function findTeam(input) {
  const wanted = canonicalName(input);
  const wantsOther = YOUTH_OR_WOMEN.test(wanted);
  const data = await getJson(`${SEARCH}?query=${encodeURIComponent(wanted.replace(/ women$/i, ''))}&limit=15&type=team`, TEAM_TTL);
  const teams = [];
  for (const group of data?.results ?? []) {
    for (const c of group.contents ?? []) {
      if (c.sport !== 'soccer') continue;
      const id = String(c.uid ?? '').match(/t:(\d+)/)?.[1];
      if (id) teams.push({ id, name: c.displayName, league: c.subtitle ?? '' });
    }
  }
  if (!teams.length) return null;
  const isOther = (t) => YOUTH_OR_WOMEN.test(`${t.name} ${t.league}`) || /women|liga f|wsl|nwsl|frauen|féminine/i.test(t.league);
  const pool = teams.filter((t) => (wantsOther ? isOther(t) : !isOther(t)));
  const list = pool.length ? pool : teams;
  return list.find((t) => norm(t.name) === norm(wanted)) ?? list[0];
}

// --- matches --------------------------------------------------------------------

function sideOf(c) {
  return {
    name: c.team?.displayName ?? c.team?.name ?? '?',
    short: c.team?.shortDisplayName ?? c.team?.displayName ?? '?',
    id: String(c.team?.id ?? ''),
    home: c.homeAway === 'home',
    score: c.score?.displayValue ?? (typeof c.score === 'string' ? c.score : c.score?.value != null ? String(c.score.value) : null),
    shootout: c.shootoutScore ?? null,
  };
}

/** One ESPN event (schedule or scoreboard shape) -> a plain match. */
export function toMatch(e) {
  const comp = e.competitions?.[0] ?? {};
  const sides = (comp.competitors ?? []).map(sideOf);
  const home = sides.find((s) => s.home) ?? sides[0];
  const away = sides.find((s) => !s.home && s !== home) ?? sides[1];
  const status = comp.status ?? e.status ?? {};
  return {
    id: String(e.id),
    date: e.date,
    league: e.league?.name ?? comp.league?.name ?? e.season?.slug ?? '',
    home,
    away,
    state: status.type?.state ?? 'pre', // pre | in | post
    detail: status.type?.shortDetail ?? status.type?.detail ?? '',
    clock: status.displayClock ?? '',
    completed: Boolean(status.type?.completed),
  };
}

/** Every match of a team this season (all competitions), oldest first. */
export async function teamMatchList(id) {
  const [past, next] = await Promise.all([
    getJson(`${ESPN}/all/teams/${id}/schedule`, LIVE_TTL),
    getJson(`${ESPN}/all/teams/${id}/schedule?fixture=true`, DAY_TTL),
  ]);
  const byId = new Map();
  for (const e of [...(past?.events ?? []), ...(next?.events ?? [])]) byId.set(String(e.id), toMatch(e));
  return [...byId.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** Goals, cards and red cards for one match, from its summary. */
export async function matchEvents(eventId, live = false) {
  const data = await getJson(`${ESPN}/all/summary?event=${eventId}`, live ? LIVE_TTL : DAY_TTL);
  if (!data) return null;
  const events = [];
  for (const k of data.keyEvents ?? []) {
    const type = String(k.type?.text ?? '');
    const people = (k.participants ?? []).map((p) => p.athlete?.displayName).filter(Boolean);
    const minute = k.clock?.displayValue ?? '';
    const team = k.team?.displayName ?? '';
    if (k.scoringPlay || /^goal|penalty - scored|own goal/i.test(type)) {
      const own = /own goal/i.test(type);
      const pen = /penalty/i.test(type);
      events.push({ kind: 'goal', minute, team, scorer: people[0] ?? '?', assist: own || pen ? '' : people[1] ?? '', note: own ? 'own goal' : pen ? 'pen' : '' });
    } else if (/red card/i.test(type)) {
      events.push({ kind: 'red', minute, team, player: people[0] ?? '?' });
    } else if (/yellow card/i.test(type)) {
      events.push({ kind: 'yellow', minute, team, player: people[0] ?? '?' });
    } else if (/penalty - missed|penalty - saved/i.test(type)) {
      events.push({ kind: 'pen_miss', minute, team, player: people[0] ?? '?' });
    }
  }
  return { events, venue: data.gameInfo?.venue?.fullName ?? '', attendance: data.gameInfo?.attendance ?? null };
}

// --- formatting -------------------------------------------------------------------

/** "sat 13 dec, 7:00 pm" in Ghana time (UTC). */
export function kickoff(iso) {
  return new Date(iso)
    .toLocaleString('en-GB', { timeZone: 'Africa/Accra', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true })
    .toLowerCase()
    .replace(' at ', ', ');
}

export function scoreLine(m) {
  const pens = m.home.shootout != null && m.away.shootout != null ? ` (pens ${m.home.shootout}-${m.away.shootout})` : '';
  if (m.state === 'pre') return `${m.home.name} vs ${m.away.name}`;
  return `${m.home.name} ${m.home.score ?? 0}-${m.away.score ?? 0} ${m.away.name}${pens}`;
}

export function eventLines(ev) {
  if (!ev?.events?.length) return [];
  const goals = ev.events.filter((e) => e.kind === 'goal').map((g) => `⚽ ${g.minute} ${g.scorer}${g.note ? ` (${g.note})` : ''}${g.assist ? `, assist ${g.assist}` : ''} - ${g.team}`);
  const reds = ev.events.filter((e) => e.kind === 'red').map((r) => `🟥 ${r.minute} ${r.player} - ${r.team}`);
  const misses = ev.events.filter((e) => e.kind === 'pen_miss').map((r) => `❌ ${r.minute} ${r.player} missed a penalty - ${r.team}`);
  const yellows = ev.events.filter((e) => e.kind === 'yellow').length;
  return [...goals, ...misses, ...reds, ...(yellows ? [`🟨 ${yellows} yellow card${yellows > 1 ? 's' : ''}`] : [])];
}

const dayKey = (iso) => new Date(iso).toISOString().slice(0, 10);

// --- the report --------------------------------------------------------------------

/**
 * Everything about a team right now (or on `date`, YYYY-MM-DD, when given):
 * { team, live?, last?, next?, onDate?: [], source } with goal details, or { error }.
 */
export async function teamReport(name, { date = '' } = {}) {
  const team = await findTeam(name);
  if (!team) return { error: 'no_team', name };
  const matches = await teamMatchList(team.id);
  const done = matches.filter((m) => m.state === 'post');
  const live = matches.find((m) => m.state === 'in') ?? null;
  const next = matches.find((m) => m.state === 'pre' && new Date(m.date) > Date.now() - 3 * 3600_000) ?? null;
  const last = done.at(-1) ?? null;

  // ESPN's Ghana Premier League data is months old: use TheSportsDB then.
  const stale = !live && (!last || Date.now() - new Date(last.date) > 45 * 86400_000);
  if (stale && /ghana/i.test(team.league)) {
    const alt = await sportsDbMatches(team.name).catch(() => null);
    const lines = sportsDbLines(alt);
    if (lines.length) return { team: team.name, league: team.league, source: 'thesportsdb', lines };
  }

  const report = { team: team.name, league: team.league, source: 'espn' };
  if (date) {
    report.onDate = await Promise.all(
      matches.filter((m) => dayKey(m.date) === date).map(async (m) => ({ ...m, details: m.state === 'pre' ? null : await matchEvents(m.id) })),
    );
    return report;
  }
  if (live) report.live = { ...live, details: await matchEvents(live.id, true) };
  if (last) report.last = { ...last, details: await matchEvents(last.id) };
  if (next && next !== live) report.next = next;
  return report;
}

/** Plain-text report, for !score and for the model. */
export function reportText(r) {
  if (!r || r.error) return r?.error === 'no_team' ? `couldn't find a team called "${r.name}"` : "couldn't get the football data right now";
  const title = `*${r.team === 'Ghana' ? 'Black Stars 🇬🇭' : r.team}* ⚽`;
  if (r.lines) return [title, ...r.lines].join('\n');
  const block = (label, m) => {
    if (!m) return [];
    const head = m.state === 'in'
      ? `🔴 LIVE ${m.clock || m.detail}: *${scoreLine(m)}*`
      : m.state === 'post' ? `${label}: *${scoreLine(m)}* (${m.league}, ${kickoff(m.date)}${/aet|pen/i.test(m.detail) ? `, ${m.detail.toLowerCase()}` : ''})`
        : `${label}: ${scoreLine(m)} (${m.league}, ${kickoff(m.date)} GMT)`;
    return [head, ...eventLines(m.details).map((l) => `   ${l}`)];
  };
  if (r.onDate) {
    if (!r.onDate.length) return `${title}\nno match on that day`;
    return [title, ...r.onDate.flatMap((m) => block('result', m))].join('\n');
  }
  const lines = [...block('live', r.live), ...block('last', r.last), ...block('next', r.next)];
  return lines.length ? [title, ...lines].join('\n') : `${title}\nno recent or upcoming matches listed`;
}

// --- leagues ------------------------------------------------------------------------

export const LEAGUES = {
  'premier league': 'eng.1', epl: 'eng.1', 'english premier league': 'eng.1', pl: 'eng.1',
  championship: 'eng.2', 'fa cup': 'eng.fa', 'carabao cup': 'eng.league_cup', 'league cup': 'eng.league_cup', 'efl cup': 'eng.league_cup',
  'la liga': 'esp.1', laliga: 'esp.1', 'copa del rey': 'esp.copa_del_rey', 'serie a': 'ita.1', 'coppa italia': 'ita.coppa_italia',
  bundesliga: 'ger.1', 'dfb pokal': 'ger.dfb_pokal', 'ligue 1': 'fra.1', eredivisie: 'ned.1', 'liga portugal': 'por.1', 'primeira liga': 'por.1',
  'super lig': 'tur.1', 'saudi pro league': 'ksa.1', 'saudi league': 'ksa.1', mls: 'usa.1',
  'champions league': 'uefa.champions', ucl: 'uefa.champions', 'europa league': 'uefa.europa', uel: 'uefa.europa', 'conference league': 'uefa.europa.conf',
  afcon: 'caf.nations', 'africa cup of nations': 'caf.nations', 'caf champions league': 'caf.champions', 'confederation cup': 'caf.confed',
  'world cup': 'fifa.world', 'world cup qualifiers': 'fifa.worldq.caf', 'afcon qualifiers': 'caf.nations_qual', 'club world cup': 'fifa.cwc',
  'ghana premier league': 'gha.1', gpl: 'gha.1', friendlies: 'fifa.friendly', 'nations league': 'uefa.nations', euros: 'uefa.euro',
};

export function leagueSlug(name) {
  const n = norm(name);
  return LEAGUES[n] ?? LEAGUES[n.replace(/^the /, '')] ?? (/^[a-z]{3,4}\.[a-z0-9_.]+$/.test(n) ? n : null);
}

/** A league's matches (today / its current matchday, or `date`) and optionally the table. */
export async function leagueReport(name, { date = '', table = false } = {}) {
  const slug = leagueSlug(name);
  if (!slug) return { error: 'no_league', name };
  const board = await getJson(`${ESPN}/${slug}/scoreboard${date ? `?dates=${date.replace(/-/g, '')}` : ''}`, LIVE_TTL);
  const matches = (board?.events ?? []).map(toMatch);
  const withGoals = await Promise.all(matches.map(async (m) => ({ ...m, details: m.state === 'pre' ? null : await matchEvents(m.id, m.state === 'in') })));
  let standings = null;
  if (table) {
    const t = await getJson(`${ESPN_TABLE}/${slug}/standings`, DAY_TTL);
    const entries = t?.children?.[0]?.standings?.entries ?? t?.standings?.entries ?? [];
    const stat = (e, k) => e.stats?.find((s) => s.name === k)?.displayValue ?? e.stats?.find((s) => s.name === k)?.value ?? '';
    standings = entries
      .map((e) => ({ rank: Number(stat(e, 'rank')) || 0, team: e.team?.shortDisplayName ?? e.team?.displayName, played: stat(e, 'gamesPlayed'), gd: stat(e, 'pointDifferential'), points: stat(e, 'points') }))
      .sort((a, b) => a.rank - b.rank);
  }
  return { league: board?.leagues?.[0]?.name ?? name, matches: withGoals, standings };
}

export function leagueText(r) {
  if (!r || r.error) return r?.error === 'no_league' ? `don't know the league "${r.name}"` : "couldn't get the football data right now";
  const lines = [`*${r.league}* ⚽`];
  for (const m of r.matches) {
    if (m.state === 'pre') lines.push(`${scoreLine(m)} - ${kickoff(m.date)}`);
    else {
      lines.push(`${m.state === 'in' ? `🔴 ${m.clock || m.detail} ` : ''}*${scoreLine(m)}*`);
      const goals = (m.details?.events ?? []).filter((e) => e.kind === 'goal').map((g) => `${g.scorer} ${g.minute}${g.note ? ` (${g.note})` : ''}`);
      if (goals.length) lines.push(`   ⚽ ${goals.join(', ')}`);
    }
  }
  if (!r.matches.length) lines.push('no matches on that day');
  if (r.standings?.length) {
    lines.push('', '*table*', ...r.standings.slice(0, 20).map((s) => `${s.rank}. ${s.team} - ${s.points} pts (${s.played} played, gd ${s.gd})`));
  }
  return lines.join('\n');
}

// --- the tool the model calls -------------------------------------------------------

export const FOOTBALL_TOOL = {
  name: 'football',
  description:
    "LIVE and current football (soccer) data: live scores, latest results with goal scorers, assists, cards, next fixtures, a league's " +
    'matches today and its table. ALWAYS call this for any football question (did X win, score, who scored, when do they play, ' +
    'standings, today\'s matches) instead of look_up or your memory: your own knowledge of results is out of date. ' +
    'Give team for a club or national team, or league for a league. Default is now (live / latest); pass date only if they named a day.',
  parameters: {
    type: 'object',
    properties: {
      team: { type: 'string', description: 'the team as they said it; nicknames and short forms are fine ("man u", "spurs", "black stars", "kotoko").' },
      league: { type: 'string', description: 'a league or cup ("premier league", "la liga", "champions league", "afcon", "ghana premier league").' },
      date: { type: 'string', description: 'YYYY-MM-DD, only if they asked about a specific day ("yesterday", "last saturday").' },
      table: { type: 'boolean', description: "true to include the league table / standings." },
    },
  },
};

/** Run a football tool call: { text } for the model. */
export async function footballTool(args = {}) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(args.date ?? '')) ? args.date : '';
  try {
    if (args.team) {
      const text = reportText(await teamReport(String(args.team).slice(0, 60), { date }));
      logger.info({ team: args.team, date }, 'football looked up');
      return { text, note: 'times are ghana time (GMT). give the score and scorers plainly; say if a match is live. never add results that are not here.' };
    }
    if (args.league || args.table) {
      const text = leagueText(await leagueReport(String(args.league || 'premier league').slice(0, 60), { date, table: Boolean(args.table) }));
      logger.info({ league: args.league, date }, 'football looked up');
      return { text, note: 'times are ghana time (GMT). keep it short unless they asked for everything.' };
    }
    return { error: 'give a team or a league' };
  } catch (err) {
    logger.warn({ err: err.message }, 'football tool failed');
    return { error: "couldn't get football data right now" };
  }
}

/** "!score", "!score man u", "!score premier league", "!score epl table". */
export async function scoreText(args = '') {
  const raw = String(args).trim();
  const table = /\b(table|standings|log)\b/i.test(raw);
  const name = raw.replace(/\b(table|standings|log)\b/gi, '').trim() || (table ? 'premier league' : 'Ghana');
  if (leagueSlug(name)) return leagueText(await leagueReport(name, { table }));
  return reportText(await teamReport(name));
}

export function _clearFootball() {
  cache.clear();
}
