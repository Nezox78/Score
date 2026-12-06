# Score 🏆

Application mobile (PWA) qui affiche les résultats sportifs du jour :
foot (Ligue 1, Ligue 2, Premier League, Championship, LaLiga, Serie A, Bundesliga, Eredivisie,
Liga Portugal, Ligue des champions, Ligue Europa, Conference League), NBA, NFL, NHL et MLB.

Front-end 100 % HTML/CSS/JavaScript ; back-end Supabase.

## Architecture
- **`index.html`** : l'app. Elle interroge uniquement la fonction Supabase `scores`.
- **`supabase/functions/scores`** : fonction Edge qui lit les données d'ESPN (scores, classements, équipes,
  calendriers) et les range dans la base Supabase (schéma privé `score`), puis renvoie ce qui est stocké.
  Elle ne relit ESPN que si les données stockées sont trop anciennes.
- **`supabase/schema.sql`** : tables (`matches`, `teams`, `standings`, `sync_log`) et tâches planifiées :
  matchs en direct relus chez ESPN toutes les 30 secondes (seulement les championnats concernés), relecture complète du jour toutes les 15 min, résultats définitifs à 23h55 (heure de Paris), puis la veille à 7h et 10h
  (pour les matchs américains de la nuit).

## Fonctionnalités
- Filtre **🔴 Live** (en tête des filtres de la page Matchs) : tous les matchs en cours, tous sports confondus, actualisés toutes les 30 s, plus les prochains coups d'envoi (pastille avec le nombre de matchs en cours)
- Onglet **Championnats** : classement complet et liste de toutes les équipes de chaque championnat
- Page **équipe** : forme (5 derniers matchs), prochains matchs et tous les résultats de la saison, **effectif** complet (âge, taille, nationalité, stats) et **actualités**
- **Fiche match** (touchez un match) : buteurs, cartons et remplacements, statistiques d'équipe, compositions et formations, stats de chaque joueur, commentaire en direct / actions, probabilité de victoire, 5 derniers matchs, confrontations directes, blessés, cotes, diffusion, stade, arbitres, actualités — actualisée toutes les 30 s pendant le direct
- **Meilleurs joueurs** de chaque championnat (buteurs/passeurs en foot, leaders statistiques en NBA/NFL/NHL/MLB) et **actualités** du championnat
- **Fiche joueur** : profil, statistiques de la saison et de carrière, derniers matchs, actualités
- Tous les scores du jour regroupés par compétition, filtre par sport
- Navigation jour par jour (‹ ›) ou via le calendrier (touchez la date)
- Matchs en direct mis en évidence, actualisation automatique toutes les 30 s pendant les matchs en direct (5 min sinon)
- Logos, bilans des équipes (sports US), stade, heure de coup d'envoi en heure locale
- Derniers résultats consultables hors ligne
- Installable sur l'écran d'accueil (manifest + service worker)

## Utilisation
Héberger le dossier en HTTPS (ex. GitHub Pages), l'ouvrir sur le téléphone puis
« Ajouter à l'écran d'accueil ». En local : `python3 -m http.server`.

Note : pour les sports américains, ESPN range les matchs selon la date aux États-Unis ;
un match NBA joué « dimanche soir » là-bas se trouve donc à la date de dimanche,
même s'il se termine lundi matin en France.
