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
    return json({ error: 'action inconnue' }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});
