-- Schéma Supabase de l'app Score (projet « Score »). Déjà appliqué sur le projet ; gardé ici pour référence.
-- Les données viennent d'ESPN : la fonction Edge supabase/functions/scores les lit et les range ici.

create schema if not exists score;           -- schéma privé : non exposé par l'API, seule la fonction y accède
revoke all on schema score from anon, authenticated;

create table score.teams (
  sport text not null, id text not null, league text not null,
  name text not null, short_name text, abbreviation text, logo text,
  standing_summary text, record_summary text,
  updated_at timestamptz not null default now(),
  primary key (league, id)
);
create index teams_sport_id_idx on score.teams (sport, id);

create table score.matches (
  id text primary key, sport text not null, league text not null,
  day date not null,                 -- date ESPN du match (celle du tableau des scores)
  start_time timestamptz, state text not null, detail text, venue text,   -- state : pre | in | post
  home_id text, home_name text, home_logo text, home_score text, home_winner boolean, home_record text,
  away_id text, away_name text, away_logo text, away_score text, away_winner boolean, away_record text,
  updated_at timestamptz not null default now()
);
create index matches_day_idx on score.matches (day, league);
create index matches_home_idx on score.matches (sport, home_id);
create index matches_away_idx on score.matches (sport, away_id);

create table score.standings (
  league text not null, group_name text not null default '', position int not null,
  team_id text not null, team_name text not null, logo text, stats jsonb not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (league, group_name, team_id)
);

create table score.sync_log (key text primary key, synced_at timestamptz not null default now());

alter table score.teams enable row level security;
alter table score.matches enable row level security;
alter table score.standings enable row level security;
alter table score.sync_log enable row level security;
revoke all on all tables in schema score from anon, authenticated;

-- Récupération automatique des scores
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;
-- Relecture complète du jour toutes les 15 minutes
select cron.schedule('score-sync-today', '*/15 * * * *', $$
  select net.http_get('https://gwrfiofnxpxqhtdwpeci.supabase.co/functions/v1/scores?action=day&refresh=1&date='
    || to_char(now() at time zone 'Europe/Paris', 'YYYY-MM-DD'), timeout_milliseconds => 60000); $$);
-- Toutes les 30 s : uniquement les championnats ayant un match en direct
-- (ou qui commence dans les 2 minutes / a commencé il y a moins de 30 minutes sans être encore passé « en direct »)
select cron.schedule('score-sync-live', '30 seconds', $$
  select net.http_get('https://gwrfiofnxpxqhtdwpeci.supabase.co/functions/v1/scores?action=day&date='
      || to_char(day, 'YYYY-MM-DD') || '&leagues=' || string_agg(distinct league, ','), timeout_milliseconds => 25000)
  from score.matches
  where start_time > now() - interval '6 hours'
    and (state = 'in' or (state = 'pre' and start_time between now() - interval '30 minutes' and now() + interval '2 minutes'))
  group by day; $$);
select cron.schedule('score-sync-end-of-day', '55 21,22 * * *', $$
  select net.http_get('https://gwrfiofnxpxqhtdwpeci.supabase.co/functions/v1/scores?action=day&refresh=1&date='
    || to_char(now() at time zone 'Europe/Paris', 'YYYY-MM-DD'), timeout_milliseconds => 60000); $$);
select cron.schedule('score-sync-yesterday', '0 6,9 * * *', $$
  select net.http_get('https://gwrfiofnxpxqhtdwpeci.supabase.co/functions/v1/scores?action=day&refresh=1&date='
    || to_char((now() at time zone 'Europe/Paris') - interval '1 day', 'YYYY-MM-DD'), timeout_milliseconds => 60000); $$);

-- Cache des données détaillées (fiche match, effectifs, meilleurs joueurs, joueurs, actualités)
create table if not exists score.cache (
  key text primary key,
  data jsonb not null,
  synced_at timestamptz not null default now()
);
alter table score.cache enable row level security;
revoke all on score.cache from anon, authenticated;
create index if not exists cache_synced_at_idx on score.cache (synced_at);
select cron.schedule('score-cache-cleanup', '17 3 * * *', $$ delete from score.cache where synced_at < now() - interval '30 days' $$);
