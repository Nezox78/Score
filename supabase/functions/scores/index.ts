// Fonction Edge "scores" : lit les données d'ESPN, les range dans les tables du schéma "score"
// (matchs, équipes, classements) et renvoie à l'app ce qui est stocké.
// Une resynchronisation n'a lieu que si les données stockées sont trop anciennes (voir score.sync_log).
import postgres from 'https://deno.land/x/postgresjs@v3.4.5/mod.js';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 4 });
const SITE = 'https://site.api.espn.com/apis/site/v2/sports/';
const STANDINGS = 'https://site.api.espn.com/apis/v2/sports/';

const LEAGUES: Record<string, { sport: string; name: string; cup?: boolean }> = {
  'fra.1': { sport: 'soccer', name: 'Ligue 1' },
  'fra.2': { sport: 'soccer', name: 'Ligue 2' },
  'eng.1': { sport: 'soccer', name: 'Premier League' },
  'eng.2': { sport: 'soccer', name: 'Championship' },
  'esp.1': { sport: 'soccer', name: 'LaLiga' },
  'ita.1': { sport: 'soccer', name: 'Serie A' },
  'ger.1': { sport: 'soccer', name: 'Bundesliga' },
  'ned.1': { sport: 'soccer', name: 'Eredivisie' },
  'por.1': { sport: 'soccer', name: 'Liga Portugal' },
  'uefa.champions': { sport: 'soccer', name: 'Ligue des champions', cup: true },
  'uefa.europa': { sport: 'soccer', name: 'Ligue Europa', cup: true },
  'uefa.europa.conf': { sport: 'soccer', name: 'Conference League', cup: true },
  'nba': { sport: 'basketball', name: 'NBA' },
  'nfl': { sport: 'football', name: 'NFL' },
  'nhl': { sport: 'hockey', name: 'NHL' },
  'mlb': { sport: 'baseball', name: 'MLB' },
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

// deno-lint-ignore no-explicit-any
type Any = any;

async function espn(url: string): Promise<Any> {
  const r = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ScoreApp/1.0)', 'Accept': 'application/json' },
  });
  if (!r.ok) throw new Error(`ESPN HTTP ${r.status}`);
  return r.json();
}
const logoOf = (t: Any) => t?.logo || t?.logos?.[0]?.href || null;
const scoreOf = (s: Any) => (s && typeof s === 'object') ? String(s.displayValue ?? s.value ?? '') : (s == null ? null : String(s));
const ymdIn = (d: Date, tz: string) => d.toLocaleDateString('en-CA', { timeZone: tz }); // AAAA-MM-JJ

// ---------- Synchronisation, une seule à la fois par clé ----------
const inflight = new Map<string, Promise<void>>();
async function syncIfStale(key: string, ttlSec: number, run: () => Promise<boolean>, force = false) {
  if (!force) {
    const [r] = await sql`select extract(epoch from now() - synced_at) as age from score.sync_log where key = ${key}`;
    if (r && Number(r.age) < ttlSec) return;
  }
  if (!inflight.has(key)) {
    inflight.set(key, (async () => {
      try {
        const complete = await run();
        if (complete) await sql`insert into score.sync_log (key) values (${key}) on conflict (key) do update set synced_at = now()`;
      } finally { inflight.delete(key); }
    })());
  }
  await inflight.get(key);
}
const syncedAt = async (key: string) =>
  (await sql`select synced_at from score.sync_log where key = ${key}`)[0]?.synced_at ?? null;

// ---------- Matchs ----------
const MATCH_TYPES = `id text, sport text, league text, day date, start_time timestamptz, state text, detail text, venue text,
  home_id text, home_name text, home_logo text, home_score text, home_winner boolean, home_record text,
  away_id text, away_name text, away_logo text, away_score text, away_winner boolean, away_record text`;
const MATCH_COLS = MATCH_TYPES.split(',').map(s => s.trim().split(' ')[0]);

function matchRow(ev: Any, league: string, day: string | null) {
  const comp = ev.competitions?.[0] || {};
  const st = comp.status?.type || ev.status?.type || {};
  const cs = comp.competitors || [];
  const home = cs.find((c: Any) => c.homeAway === 'home') || cs[0] || {};
  const away = cs.find((c: Any) => c.homeAway === 'away') || cs[1] || {};
  const side = (c: Any, p: string) => ({
    [`${p}_id`]: String(c.team?.id ?? c.id ?? ''),
    [`${p}_name`]: c.team?.shortDisplayName || c.team?.displayName || '?',
    [`${p}_logo`]: logoOf(c.team),
    [`${p}_score`]: scoreOf(c.score),
    [`${p}_winner`]: c.winner === true,
    [`${p}_record`]: c.records?.[0]?.summary || c.record?.[0]?.displayValue || null,
  });
  const date = ev.date || comp.date || null;
  return {
    id: String(ev.id), sport: LEAGUES[league].sport, league,
    // ESPN classe les matchs selon la date aux États-Unis (heure de l'Est)
    day: day || (date ? ymdIn(new Date(date), 'America/New_York') : null),
    start_time: date, state: st.state || (st.completed ? 'post' : 'pre'),
    detail: st.shortDetail || st.detail || st.description || null,
    venue: comp.venue?.fullName || null,
    ...side(home, 'home'), ...side(away, 'away'),
  };
}

// keepPlacement : ne pas changer le jour/championnat d'un match déjà connu (cas du calendrier d'une équipe)
async function upsertMatches(rows: Any[], keepPlacement: boolean) {
  rows = rows.filter(r => r.id && r.day);
  if (!rows.length) return;
  const upd = MATCH_COLS.filter(c => c !== 'id' && !(keepPlacement && (c === 'day' || c === 'league')))
    .map(c => `${c} = excluded.${c}`).join(', ');
  await sql.unsafe(
    `insert into score.matches (${MATCH_COLS.join(', ')})
     select ${MATCH_COLS.join(', ')} from jsonb_to_recordset($1::text::jsonb) as x(${MATCH_TYPES})
     on conflict (id) do update set ${upd}, updated_at = now()`,
    [JSON.stringify(rows)]);
}

const parisToday = () => ymdIn(new Date(), 'Europe/Paris');
const dayDiff = (a: string, b: string) => Math.round((Date.parse(a) - Date.parse(b)) / 864e5);

async function syncDay(date: string, failed: string[], only: string[] = Object.keys(LEAGUES)) {
  const espnDate = date.replaceAll('-', '');
  let complete = true;
  await Promise.all(only.map(async league => {
    try {
      const d = await espn(`${SITE}${LEAGUES[league].sport}/${league}/scoreboard?dates=${espnDate}`);
      const rows = (d.events || []).map((e: Any) => matchRow(e, league, date));
      await upsertMatches(rows, false);
      // Matchs reportés / déplacés : on retire ceux qui ne figurent plus à cette date
      await sql`delete from score.matches where day = ${date} and league = ${league}
                and not (id = any(${rows.map((r: Any) => r.id)}::text[]))`;
    } catch (e) {
      console.error(league, e); complete = false; failed.push(LEAGUES[league].name);
    }
  }));
  return complete;
}

// ---------- Classements ----------
function standingGroups(node: Any): { name: string; entries: Any[] }[] {
  const out: { name: string; entries: Any[] }[] = [];
  if (node?.standings?.entries?.length) out.push({ name: node.name || '', entries: node.standings.entries });
  for (const c of node?.children || []) out.push(...standingGroups(c));
  return out;
}
function sortEntries(entries: Any[], sport: string) {
  const num = (e: Any, n: string) => Number(e.stats?.find((s: Any) => s.name === n)?.value);
  if (entries.every(e => num(e, 'rank') > 0)) return entries.slice().sort((a, b) => num(a, 'rank') - num(b, 'rank'));
  if (entries.every(e => num(e, 'playoffSeed') > 0)) return entries.slice().sort((a, b) => num(a, 'playoffSeed') - num(b, 'playoffSeed'));
  const k = sport === 'soccer' || sport === 'hockey' ? 'points' : 'winPercent';
  return entries.slice().sort((a, b) => (num(b, k) || 0) - (num(a, k) || 0));
}
async function syncStandings(league: string) {
  const { sport } = LEAGUES[league];
  const d = await espn(`${STANDINGS}${sport}/${league}/standings`);
  const groups = standingGroups(d);
  if (!groups.length) return false;
  const single = groups.length === 1;
  const rows = groups.flatMap(g => sortEntries(g.entries, sport).map((e, i) => ({
    league, group_name: single ? '' : g.name, position: i + 1,
    team_id: String(e.team?.id ?? ''), team_name: e.team?.shortDisplayName || e.team?.displayName || '?',
    logo: logoOf(e.team),
    stats: Object.fromEntries((e.stats || []).map((s: Any) => [s.name, s.displayValue ?? String(s.value ?? '')])),
  }))).filter(r => r.team_id);
  await sql.begin(async (tx: Any) => {
    await tx`delete from score.standings where league = ${league}`;
    await tx.unsafe(`insert into score.standings (league, group_name, position, team_id, team_name, logo, stats)
      select league, group_name, position, team_id, team_name, logo, stats
      from jsonb_to_recordset($1::text::jsonb) as x(league text, group_name text, position int, team_id text, team_name text, logo text, stats jsonb)
      on conflict do nothing`, [JSON.stringify(rows)]);
  });
  return true;
}

// ---------- Équipes ----------
async function upsertTeams(rows: Any[]) {
  if (!rows.length) return;
  await sql.unsafe(`insert into score.teams (league, id, sport, name, short_name, abbreviation, logo, standing_summary, record_summary)
    select league, id, sport, name, short_name, abbreviation, logo, standing_summary, record_summary
    from jsonb_to_recordset($1::text::jsonb) as x(league text, id text, sport text, name text, short_name text, abbreviation text,
      logo text, standing_summary text, record_summary text)
    on conflict (league, id) do update set name = excluded.name, short_name = coalesce(excluded.short_name, score.teams.short_name),
      abbreviation = coalesce(excluded.abbreviation, score.teams.abbreviation), logo = coalesce(excluded.logo, score.teams.logo),
      standing_summary = coalesce(excluded.standing_summary, score.teams.standing_summary),
      record_summary = coalesce(excluded.record_summary, score.teams.record_summary), updated_at = now()`,
    [JSON.stringify(rows)]);
}
const teamRow = (t: Any, league: string) => ({
  league, id: String(t.id), sport: LEAGUES[league].sport, name: t.displayName || t.name || '?',
  short_name: t.shortDisplayName || null, abbreviation: t.abbreviation || null, logo: logoOf(t),
  standing_summary: t.standingSummary || null, record_summary: t.recordSummary || null,
});
async function syncTeams(league: string) {
  const d = await espn(`${SITE}${LEAGUES[league].sport}/${league}/teams`);
  const teams = (d.sports?.[0]?.leagues?.[0]?.teams || []).map((x: Any) => x.team).filter((t: Any) => t?.id);
  await upsertTeams(teams.map((t: Any) => teamRow(t, league)));
  return teams.length > 0;
}
async function syncTeam(league: string, id: string) {
  const { sport } = LEAGUES[league];
  const base = `${SITE}${sport}/${league}/teams/${encodeURIComponent(id)}/schedule`;
  // Au foot, ESPN sépare les résultats et les matchs à venir (fixture=true)
  const [main, fixtures] = await Promise.all([espn(base), sport === 'soccer' ? espn(`${base}?fixture=true`).catch(() => ({})) : {}]);
  const events = [...(main.events || []), ...((fixtures as Any).events || [])];
  await upsertMatches(events.map((e: Any) => matchRow(e, league, null)), true);
  if (main.team?.id) await upsertTeams([teamRow(main.team, league)]);
  return true;
}

// ---------- Cache générique (fiche match, effectif, joueur, meilleurs joueurs, actus) ----------
// Les données d'ESPN sont simplifiées puis rangées dans score.cache ; ttlOf(data) donne leur durée de vie (s).
const inflightCache = new Map<string, Promise<Any>>();
async function cached(key: string, ttlOf: (d: Any) => number, load: () => Promise<Any>, force = false): Promise<Any> {
  const [row] = await sql`select data, extract(epoch from now() - synced_at) as age from score.cache where key = ${key}`;
  const age = row ? Number(row.age) : Infinity;
  if (row && (age < ttlOf(row.data) || (force && age < 15))) return row.data;
  if (!inflightCache.has(key)) {
    inflightCache.set(key, (async () => {
      try {
        const data = { ...(await load()), syncedAt: new Date().toISOString() };
        await sql`insert into score.cache (key, data) values (${key}, ${JSON.stringify(data)}::text::jsonb)
                  on conflict (key) do update set data = excluded.data, synced_at = now()`;
        return data;
      } finally { inflightCache.delete(key); }
    })());
  }
  try { return await inflightCache.get(key); }
  catch (e) { if (row) return row.data; throw e; } // ESPN indisponible : on renvoie la dernière version connue
}

const str = (v: Any) => (v == null || v === '') ? null : String(v);
const athName = (a: Any) => a?.displayName || a?.fullName || a?.shortName || '?';
const sample = <T>(arr: T[], n: number) => arr.length <= n ? arr : Array.from({ length: n }, (_, i) => arr[Math.round(i * (arr.length - 1) / (n - 1))]);

// ---------- Fiche match ----------
function soccerEventKind(e: Any) {
  const t = String(e.type?.type || e.type?.text || '').toLowerCase();
  if (e.scoringPlay) return t.includes('own') ? 'own-goal' : t.includes('penalty') ? 'penalty-goal' : 'goal';
  if (t.includes('red')) return t.includes('yellow') ? 'second-yellow' : 'red';
  if (t.includes('yellow')) return 'yellow';
  if (t.includes('substitution')) return 'sub';
  if (t.includes('penalty') && (t.includes('miss') || t.includes('saved'))) return 'penalty-miss';
  return null;
}
function playEvents(plays: Any[]) {
  return plays.map((p: Any) => {
    const r: Any = {};
    if (p.didScore) r.goal = true;
    if (p.didAssist) r.assist = true;
    if (p.ownGoal) r.ownGoal = true;
    if (p.yellowCard) r.yellow = true;
    if (p.redCard) r.red = true;
    if (p.substitution) r.sub = true;
    r.clock = p.clock?.displayValue || null;
    return r;
  });
}

function normSummary(d: Any, league: string) {
  const sport = LEAGUES[league].sport;
  const comp = d.header?.competitions?.[0] || {};
  const st = comp.status?.type || {};
  const teams = (comp.competitors || []).map((c: Any) => ({
    id: String(c.team?.id ?? c.id ?? ''), homeAway: c.homeAway,
    name: c.team?.shortDisplayName || c.team?.displayName || c.team?.name || '?', abbr: c.team?.abbreviation || null,
    logo: logoOf(c.team), score: str(c.score), winner: c.winner === true,
    record: c.record?.[0]?.summary || c.record?.[0]?.displayValue || null,
    lines: (c.linescores || []).map((l: Any) => str(l.displayValue ?? l.value) ?? ''),
    shootout: str(c.shootoutScore),
  })).sort((a: Any, b: Any) => (a.homeAway === 'home' ? 0 : 1) - (b.homeAway === 'home' ? 0 : 1));
  const tid = (t: Any) => str(t?.id);

  // Faits marquants
  let events: Any[] = [];
  if (sport === 'soccer') {
    events = (d.keyEvents || []).map((e: Any) => {
      const kind = soccerEventKind(e);
      if (!kind) return null;
      const parts = (e.participants || []).map((p: Any) => athName(p.athlete));
      return { kind, clock: e.clock?.displayValue || null, teamId: tid(e.team), p1: parts[0] || null, p2: parts[1] || null };
    }).filter(Boolean);
  } else {
    const scoring = d.scoringPlays?.length ? d.scoringPlays : (sport === 'basketball' ? [] : (d.plays || []).filter((p: Any) => p.scoringPlay));
    events = scoring.map((p: Any) => ({
      kind: 'score', clock: p.clock?.displayValue || null, period: p.period?.number ?? null, teamId: tid(p.team),
      label: p.scoringType?.displayName || p.type?.text || null, text: p.text || null,
      score: p.awayScore != null ? `${p.awayScore}-${p.homeScore}` : null,
    }));
  }

  // Statistiques d'équipe : une ligne par statistique, [domicile, extérieur]
  const boxTeams = d.boxscore?.teams || [];
  const statsOf = (id: string) => boxTeams.find((t: Any) => String(t.team?.id) === id)?.statistics || [];
  const [h, a] = teams;
  const teamStats: Any[] = [];
  if (h && a) {
    const hs = statsOf(h.id), as = statsOf(a.id);
    for (const s of hs) {
      const o = as.find((x: Any) => x.name === s.name);
      if (s.displayValue == null || !o) continue;
      teamStats.push({ name: s.name, label: s.label || s.displayName || s.name, home: String(s.displayValue), away: String(o.displayValue) });
    }
  }

  // Compositions (foot)
  const lineups = (d.rosters || []).map((r: Any) => ({
    teamId: tid(r.team), formation: r.formation || null,
    players: (r.roster || []).map((p: Any) => ({
      id: str(p.athlete?.id), name: athName(p.athlete), num: str(p.jersey), pos: p.position?.abbreviation || null,
      starter: p.starter === true, place: Number(p.formationPlace) || 0, subIn: p.subbedIn === true, subOut: p.subbedOut === true,
      events: playEvents(p.plays || []),
      stats: Object.fromEntries((p.stats || []).map((s: Any) => [s.abbreviation, s.displayValue])),
    })),
  })).filter((r: Any) => r.players.length);

  // Statistiques des joueurs (sports US)
  const players = (d.boxscore?.players || []).map((t: Any) => ({
    teamId: tid(t.team),
    groups: (t.statistics || []).filter((g: Any) => g.athletes?.length).map((g: Any) => ({
      name: g.name || null, title: g.text || null, labels: g.labels || [], totals: g.totals || [],
      players: g.athletes.map((x: Any) => ({
        id: str(x.athlete?.id), name: x.athlete?.shortName || athName(x.athlete), pos: x.athlete?.position?.abbreviation || null,
        num: str(x.athlete?.jersey), starter: x.starter === true, dnp: x.didNotPlay === true, reason: x.reason || null, stats: x.stats || [],
      })),
    })),
  })).filter((t: Any) => t.groups.length);

  // Meilleurs joueurs du match
  const leaders = (d.leaders || []).map((t: Any) => ({
    teamId: tid(t.team),
    cats: (t.leaders || []).filter((c: Any) => c.leaders?.length).map((c: Any) => {
      const l = c.leaders[0];
      return { name: c.name, title: c.displayName, player: athName(l.athlete), playerId: str(l.athlete?.id), value: l.displayValue ?? str(l.value), summary: l.summary || null };
    }),
  })).filter((t: Any) => t.cats.length);

  // Direct : commentaire (foot) ou actions de jeu, les plus récentes d'abord
  let plays: Any[];
  if (sport === 'soccer') {
    plays = (d.commentary || []).map((c: Any) => ({ clock: c.time?.displayValue || null, text: c.text || '' })).filter((p: Any) => p.text);
  } else {
    const raw = d.plays?.length ? d.plays
      : [...(d.drives?.previous || []), d.drives?.current].filter(Boolean).flatMap((dr: Any) => (dr.plays || []).map((p: Any) => ({ ...p, team: p.team || dr.team })));
    plays = raw.map((p: Any) => ({
      clock: p.clock?.displayValue || null, period: p.period?.displayValue || (p.period?.number ? `P${p.period.number}` : null),
      text: p.text || p.type?.text || '', scoring: p.scoringPlay === true, teamId: tid(p.team),
      score: p.awayScore != null ? `${p.awayScore}-${p.homeScore}` : null,
    })).filter((p: Any) => p.text);
  }
  plays = plays.reverse().slice(0, 150);

  const wp = (d.winprobability || []).map((w: Any) => Number(w.homeWinPercentage)).filter((x: number) => !isNaN(x));
  const injuries = (d.injuries || []).map((t: Any) => ({
    teamId: tid(t.team),
    list: (t.injuries || []).map((i: Any) => ({
      id: str(i.athlete?.id), name: athName(i.athlete), pos: i.athlete?.position?.abbreviation || null, status: i.status || i.type?.description || null,
      detail: [i.details?.type, i.details?.detail].filter(Boolean).join(' – ') || null, ret: i.details?.returnDate || null,
    })),
  })).filter((t: Any) => t.list.length);
  const lastFive = (d.lastFiveGames || []).map((t: Any) => ({
    teamId: tid(t.team),
    games: (t.events || []).map((e: Any) => ({
      id: str(e.id), result: e.gameResult || null, opp: e.opponent?.displayName || '?', oppLogo: e.opponentLogo || logoOf(e.opponent),
      score: e.score || null, date: e.gameDate || null, atVs: e.atVs || null, comp: e.leagueAbbreviation || e.leagueName || null,
    })),
  }));
  const ss = d.seasonseries?.[0];
  const h2h = ss ? {
    summary: ss.summary || null,
    games: (ss.events || []).map((e: Any) => ({
      id: str(e.id), date: e.date || null, comp: e.competitionName || null,
      teams: (e.competitors || []).map((c: Any) => ({ id: str(c.team?.id ?? c.id), name: c.team?.shortDisplayName || c.team?.displayName || c.team?.abbreviation || '?', logo: logoOf(c.team), score: str(c.score), winner: c.winner === true, homeAway: c.homeAway }))
        .sort((x: Any, y: Any) => (x.homeAway === 'home' ? 0 : 1) - (y.homeAway === 'home' ? 0 : 1)),
    })),
  } : null;
  const pc = d.pickcenter?.[0] || d.odds?.[0] || comp.odds?.[0];
  const odds = pc ? {
    provider: pc.provider?.name || null, details: pc.details || null, overUnder: pc.overUnder ?? null,
    home: pc.homeTeamOdds?.moneyLine ?? null, away: pc.awayTeamOdds?.moneyLine ?? null, draw: pc.drawOdds?.moneyLine ?? null,
  } : null;
  const gi = d.gameInfo || {};
  const broadcasts = [...new Set([...(d.broadcasts || []), ...(comp.broadcasts || [])]
    .map((b: Any) => b.media?.shortName || b.media?.name || b.names?.[0]).filter(Boolean))];
  const news = (d.news?.articles || []).slice(0, 6).map(normArticle);

  return {
    league, id: str(d.header?.id), sport, date: comp.date || null, state: st.state || 'pre', detail: st.shortDetail || st.detail || null,
    period: comp.status?.period ?? null, clock: comp.status?.displayClock || null, teams, events, teamStats, lineups, players, leaders, plays,
    winProb: wp.length ? { now: wp.at(-1), history: sample(wp, 60) } : null, injuries, lastFive, h2h, odds, broadcasts,
    venue: gi.venue?.fullName || null, city: [gi.venue?.address?.city, gi.venue?.address?.country].filter(Boolean).join(', ') || null,
    attendance: gi.attendance || null, officials: (gi.officials || []).map((o: Any) => o.displayName || o.fullName).filter(Boolean), news,
  };
}
function normArticle(a: Any) {
  return {
    headline: a.headline || '', description: a.description || null, url: a.links?.web?.href || null,
    image: a.images?.[0]?.url || null, published: a.published || a.lastModified || null,
  };
}
// Durée de vie d'une fiche match : 20 s en direct, 10 min avant, 5 min juste après, 7 jours ensuite
function matchTtl(m: Any) {
  if (m.state === 'in') return 20;
  if (m.state === 'pre') return m.date && Date.parse(m.date) - Date.now() < 3600e3 ? 60 : 600;
  return m.date && Date.now() - Date.parse(m.date) < 6 * 3600e3 ? 300 : 7 * 86400;
}

// ---------- Effectif d'une équipe ----------
const cm = (inch: Any) => inch ? Math.round(Number(inch) * 2.54) : null;
const kg = (lbs: Any) => lbs ? Math.round(Number(lbs) * 0.4536) : null;
function normAthlete(x: Any) {
  const stats: Record<string, string> = {};
  for (const c of x.statistics?.splits?.categories || []) for (const s of c.stats || []) stats[s.name] = s.displayValue;
  return {
    id: str(x.id), name: athName(x), num: str(x.jersey), pos: x.position?.abbreviation || null, posName: x.position?.displayName || x.position?.name || null,
    age: x.age ?? null, height: cm(x.height), weight: kg(x.weight), nat: x.citizenship || x.birthPlace?.country || null, flag: x.flag?.href || null,
    headshot: x.headshot?.href || null, injured: (x.injuries || []).length > 0, stats,
  };
}
async function loadRoster(league: string, id: string) {
  const { sport } = LEAGUES[league];
  const d = await espn(`${SITE}${sport}/${league}/teams/${id}/roster`);
  const raw = d.athletes || [];
  let groups: Any[];
  if (raw[0]?.items) groups = raw.map((g: Any) => ({ name: g.position || '', players: (g.items || []).map(normAthlete) }));
  else {
    const order: string[] = [];
    const by: Record<string, Any[]> = {};
    for (const p of raw.map(normAthlete)) {
      const k = p.posName || 'Autres';
      if (!by[k]) { by[k] = []; order.push(k); }
      by[k].push(p);
    }
    groups = order.map(k => ({ name: k, players: by[k] }));
  }
  return { league, teamId: id, coach: d.coach?.[0] ? `${d.coach[0].firstName || ''} ${d.coach[0].lastName || ''}`.trim() : null, groups };
}

// ---------- Meilleurs joueurs d'un championnat ----------
async function loadLeaders(league: string) {
  const { sport } = LEAGUES[league];
  if (sport === 'soccer') {
    const d = await espn(`${SITE}soccer/${league}/statistics`);
    return {
      league, cats: (d.stats || []).map((c: Any) => ({
        name: c.name, title: c.displayName,
        rows: (c.leaders || []).slice(0, 25).map((l: Any) => ({
          id: str(l.athlete?.id), name: athName(l.athlete), teamId: str(l.athlete?.team?.id), team: l.athlete?.team?.displayName || null,
          logo: logoOf(l.athlete?.team), value: l.value != null ? String(Math.round(l.value)) : null,
          matches: str(l.athlete?.statistics?.find((s: Any) => s.name === 'appearances')?.displayValue),
        })),
      })),
    };
  }
  const d = await espn(`https://site.api.espn.com/apis/site/v3/sports/${sport}/${league}/leaders`);
  return {
    league, cats: (d.leaders?.categories || []).slice(0, 14).map((c: Any) => ({
      name: c.name, title: c.displayName,
      rows: (c.leaders || []).slice(0, 10).map((l: Any) => ({
        id: str(l.athlete?.id), name: athName(l.athlete), teamId: str(l.team?.id), team: l.team?.abbreviation || l.team?.displayName || null,
        logo: logoOf(l.team), value: l.displayValue ?? str(l.value),
      })),
    })),
  };
}

// ---------- Fiche joueur ----------
async function loadPlayer(league: string, id: string) {
  const { sport } = LEAGUES[league];
  const base = 'https://site.web.api.espn.com/apis/common/v3/sports/';
  const [bio, ov] = await Promise.allSettled([
    espn(`${base}${sport}/${league}/athletes/${id}`).catch(() => espn(`${base}${sport}/athletes/${id}`)),
    espn(`${base}${sport}/${league}/athletes/${id}/overview`).catch(() => espn(`${base}${sport}/athletes/${id}/overview`)),
  ]);
  if (bio.status === 'rejected' && ov.status === 'rejected') throw bio.reason;
  const a = bio.status === 'fulfilled' ? bio.value.athlete || {} : {};
  const o = ov.status === 'fulfilled' ? ov.value : {};
  const st = o.statistics || {};
  const gl = o.gameLog || {};
  const glStats = gl.statistics?.[0] || {};
  return {
    league, id, name: athName(a), headshot: a.headshot?.href || null, pos: a.position?.displayName || null, jersey: a.displayJersey || str(a.jersey),
    team: a.team ? { id: str(a.team.id), name: a.team.displayName || a.team.name, logo: logoOf(a.team) } : null,
    age: a.age ?? null, dob: a.displayDOB || null, birthPlace: a.displayBirthPlace || null, nat: a.citizenship || null,
    height: a.displayHeight || null, weight: a.displayWeight || null, draft: a.displayDraft || null, experience: a.displayExperience || null,
    summary: (a.statsSummary?.statistics || []).map((s: Any) => ({ label: s.shortDisplayName || s.abbreviation || s.displayName, value: s.displayValue })),
    stats: st.labels ? { labels: st.labels, names: st.displayNames || [], splits: (st.splits || []).map((s: Any) => ({ title: s.displayName, stats: s.stats || [] })) } : null,
    gameLog: glStats.labels ? {
      labels: glStats.labels, names: glStats.displayNames || [],
      games: (glStats.events || []).map((e: Any) => {
        const g = gl.events?.[e.eventId] || {};
        return { id: str(e.eventId), date: g.gameDate || null, atVs: g.atVs || null, opp: g.opponent?.displayName || null, oppLogo: logoOf(g.opponent),
          result: g.gameResult || null, score: g.score || null, stats: e.stats || [] };
      }),
    } : null,
    news: (o.news || []).slice(0, 5).map(normArticle),
  };
}

async function loadNews(league: string, team: string | null) {
  const { sport } = LEAGUES[league];
  const d = await espn(`${SITE}${sport}/${league}/news?limit=15${team ? `&team=${team}` : ''}`);
  return { league, team, articles: (d.articles || []).map(normArticle) };
}

// ---------- Lecture ----------
const MATCH_FIELDS = `id, league, day, start_time, state, detail, venue,
  home_id, home_name, home_logo, home_score, home_winner, home_record,
  away_id, away_name, away_logo, away_score, away_winner, away_record`;

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const u = new URL(req.url);
  const action = u.searchParams.get('action');
  const league = u.searchParams.get('league') || '';
  const force = u.searchParams.get('refresh') === '1';
  try {
    if (action === 'day') {
      const date = u.searchParams.get('date') || '';
      if (!isDate(date)) return json({ error: 'date invalide' }, 400);
      const diff = dayDiff(date, parisToday());
      if (Math.abs(diff) > 400) return json({ error: 'date hors limites' }, 400);
      // Relecture complète : aujourd'hui / hier toutes les 15 min ; jours à venir 30 min ; jours passés 7 jours.
      // Les matchs en direct, eux, sont relus toutes les 30 s par la tâche planifiée (paramètre leagues).
      const ttl = diff >= -1 && diff <= 0 ? 900 : diff > 0 ? 1800 : 7 * 86400;
      const failed: string[] = [];
      // leagues=a,b : relecture ciblée des seuls championnats indiqués (utilisée pour les matchs en direct)
      const only = (u.searchParams.get('leagues') || '').split(',').filter(l => LEAGUES[l]);
      // (au plus une relecture par championnat toutes les 20 s, quel que soit le nombre d'appels)
      if (only.length) await Promise.all(only.map(l => syncIfStale(`live:${date}:${l}`, 20, () => syncDay(date, failed, [l]))));
      // refresh=1 (bouton ⟳) : relecture immédiate, mais au plus une toutes les 20 s
      else await syncIfStale(`day:${date}`, force && diff >= -1 ? 20 : ttl, () => syncDay(date, failed));
      const matches = await sql.unsafe(`select ${MATCH_FIELDS} from score.matches where day = $1 order by start_time, id`, [date]);
      const [last] = await sql`select max(synced_at) as t from score.sync_log
                               where key = ${'day:' + date} or key like ${'live:' + date + ':%'}`;
      return json({ date, syncedAt: last?.t ?? null, failed, matches });
    }
    if (action === 'live') {
      // Tous les matchs en cours, tous championnats confondus. La tâche planifiée les relit toutes les 30 s ;
      // on relance ici la même relecture ciblée (au plus une toutes les 20 s par championnat) au cas où.
      const groups = await sql`select day::text as day, array_agg(distinct league) as leagues from score.matches
        where start_time > now() - interval '6 hours'
          and (state = 'in' or (state = 'pre' and start_time between now() - interval '30 minutes' and now() + interval '2 minutes'))
        group by day`;
      const failed: string[] = [];
      await Promise.all(groups.flatMap((g: Any) => (g.leagues as string[]).filter(l => LEAGUES[l])
        .map(l => syncIfStale(`live:${g.day}:${l}`, 20, () => syncDay(g.day, failed, [l])))));
      const live = await sql.unsafe(`select ${MATCH_FIELDS} from score.matches
        where state = 'in' and start_time > now() - interval '6 hours' order by start_time, id`);
      const soon = await sql.unsafe(`select ${MATCH_FIELDS} from score.matches
        where state = 'pre' and start_time between now() - interval '30 minutes' and now() + interval '24 hours'
        order by start_time, id limit 8`);
      const [last] = await sql`select max(synced_at) as t from score.sync_log where key like 'live:%' or key like 'day:%'`;
      return json({ syncedAt: last?.t ?? null, failed, live, soon });
    }
    if (action === 'standings') {
      if (!LEAGUES[league] || LEAGUES[league].cup) return json({ error: 'championnat invalide' }, 400);
      await syncIfStale(`standings:${league}`, 1800, () => syncStandings(league), force);
      const rows = await sql`select group_name, position, team_id, team_name, logo, stats from score.standings
                             where league = ${league} order by group_name, position`;
      const groups: { name: string; rows: Any[] }[] = [];
      for (const r of rows) {
        if (!groups.length || groups.at(-1)!.name !== r.group_name) groups.push({ name: r.group_name, rows: [] });
        groups.at(-1)!.rows.push(r);
      }
      return json({ league, syncedAt: await syncedAt(`standings:${league}`), groups });
    }
    if (action === 'teams') {
      if (!LEAGUES[league]) return json({ error: 'championnat invalide' }, 400);
      await syncIfStale(`teams:${league}`, 86400, () => syncTeams(league), force);
      const teams = await sql`select id, name, short_name, abbreviation, logo from score.teams
                              where league = ${league} order by coalesce(short_name, name)`;
      return json({ league, teams });
    }
    if (action === 'team') {
      const id = u.searchParams.get('id') || '';
      if (!LEAGUES[league] || !/^\d{1,10}$/.test(id)) return json({ error: 'paramètres invalides' }, 400);
      await syncIfStale(`team:${league}:${id}`, 600, () => syncTeam(league, id), force);
      const sport = LEAGUES[league].sport;
      const [team] = await sql`select id, name, short_name, logo, standing_summary, record_summary from score.teams
                               where league = ${league} and id = ${id}`;
      const matches = await sql.unsafe(`select ${MATCH_FIELDS} from score.matches
        where sport = $1 and (home_id = $2 or away_id = $2) order by start_time`, [sport, id]);
      return json({ league, team: team || null, matches });
    }
    const id = u.searchParams.get('id') || '';
    const validId = /^\d{1,12}$/.test(id);
    if (action === 'match') {
      if (!LEAGUES[league] || !validId) return json({ error: 'paramètres invalides' }, 400);
      const m = await cached(`match:${id}`, matchTtl, async () => normSummary(await espn(`${SITE}${LEAGUES[league].sport}/${league}/summary?event=${id}`), league), force);
      // Le score de la liste des matchs suit la fiche (utile si la fiche est plus récente)
      return json(m);
    }
    if (action === 'roster') {
      if (!LEAGUES[league] || !validId) return json({ error: 'paramètres invalides' }, 400);
      return json(await cached(`roster:${league}:${id}`, () => 12 * 3600, () => loadRoster(league, id), force));
    }
    if (action === 'leaders') {
      if (!LEAGUES[league]) return json({ error: 'championnat invalide' }, 400);
      return json(await cached(`leaders:${league}`, () => 3 * 3600, () => loadLeaders(league), force));
    }
    if (action === 'player') {
      if (!LEAGUES[league] || !validId) return json({ error: 'paramètres invalides' }, 400);
      return json(await cached(`player:${league}:${id}`, () => 6 * 3600, () => loadPlayer(league, id), force));
    }
    if (action === 'news') {
      if (!LEAGUES[league] || (id && !validId)) return json({ error: 'paramètres invalides' }, 400);
      return json(await cached(`news:${league}:${id}`, () => 1800, () => loadNews(league, id || null), force));
    }
    return json({ error: 'action inconnue' }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});
