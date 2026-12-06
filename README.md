# Score 🏆

Application mobile (PWA) qui affiche les résultats sportifs du jour :
foot (Ligue 1, Ligue 2, Premier League, Championship, LaLiga, Serie A, Bundesliga, Eredivisie,
Liga Portugal, Ligue des champions, Ligue Europa, Conference League), NBA, NFL, NHL et MLB.

100 % HTML/CSS/JavaScript, sans serveur ni clé d'API : les scores viennent de l'API publique d'ESPN.

## Fonctionnalités
- Onglet **Championnats** : classement complet et liste de toutes les équipes de chaque championnat
- Page **équipe** : forme (5 derniers matchs), prochains matchs et tous les résultats de la saison
- Tous les scores du jour regroupés par compétition, filtre par sport
- Navigation jour par jour (‹ ›) ou via le calendrier (touchez la date)
- Matchs en direct mis en évidence, actualisation automatique toutes les 60 s
- Logos, bilans des équipes (sports US), stade, heure de coup d'envoi en heure locale
- Derniers résultats consultables hors ligne
- Installable sur l'écran d'accueil (manifest + service worker)

## Utilisation
Héberger le dossier en HTTPS (ex. GitHub Pages), l'ouvrir sur le téléphone puis
« Ajouter à l'écran d'accueil ». En local : `python3 -m http.server`.

Note : pour les sports américains, ESPN range les matchs selon la date aux États-Unis ;
un match NBA joué « dimanche soir » là-bas se trouve donc à la date de dimanche,
même s'il se termine lundi matin en France.
