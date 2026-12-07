# PWA — Budget Manager (saisie mobile)

Web app légère pour **saisir des transactions depuis le téléphone** (iOS + Android) et les synchroniser via Supabase. Même backend que l'app Desktop (comptes/catégories partagés par utilisateur, isolés par la RLS).

## Principe (refonte déc. 2026) : simple avant tout

La PWA est l'app **principale** (la majorité des utilisateurs sont sur téléphone). L'app PC garde les fonctions avancées.

- **4 onglets + bouton ＋** : Accueil (« il te reste X € ce mois-ci », alertes, comptes, dernières opérations) · Historique (mois par mois + recherche) · ＋ (saisie en 3 gestes : montant → catégorie → Ajouter) · Budget (budgets du mois, objectifs d'épargne, charges fixes) · Copilote (l'unique IA).
- **Premier lancement** : 2 questions (solde du compte, revenu mensuel), pas de formulaire.
- Tout ce qui est secondaire (libellé, date, compte, répétition) est replié sous « Plus d'options ».
- **Les chiffres viennent du serveur** (Edge Function `copilot`, mode `summary`) : c'est le même calcul que celui que lit l'IA, donc l'écran et le copilote ne se contredisent jamais. Le dernier résumé est mis en cache (`localStorage`) pour un affichage instantané.
- **Clé IA par utilisateur** : chacun colle sa clé Gemini (gratuite) une fois dans l'onglet Copilote ; elle reste sur son téléphone (`localStorage`).

## Contenu

| Fichier | Rôle |
|---|---|
| `index.html` / `styles.css` | Coquille (connexion, barre d'onglets, feuille, toast) et charte « Émeraude Tech » |
| `app.js` | Point d'entrée : connexion, premier lancement, onglets, rafraîchissement (événement `data-changed`) |
| `js/api.js` | Toutes les lectures/écritures Supabase + état partagé (`state`) |
| `js/ui.js` | DOM, formatage €/dates, emojis de catégories, feuilles, toasts |
| `js/views/*.js` | Un fichier par écran : `home`, `history`, `add`, `budget`, `copilot` |
| `config.js` | URL + anon key Supabase (**non versionné** ; voir `config.example.js`) |
| `manifest.webmanifest` + icônes + `sw.js` | Installable + coquille hors-ligne (penser à incrémenter `CACHE` et la liste `SHELL` quand on ajoute un fichier) |

Aucune étape de build : modules ES natifs, `supabase-js` chargé depuis un CDN.

## Tester en local

Un service worker + les modules ES exigent `http(s)` (pas `file://`). Depuis le dossier `pwa/` :

```bash
python -m http.server 5173
# puis ouvrir http://localhost:5173
```

(ou toute autre commande de serveur statique : `npx serve`, etc.)

## Déployer (pour l'utiliser sur le téléphone)

Il faut du **HTTPS** (obligatoire pour une PWA installable et pour les téléphones). Le plus simple, gratuit :

- **Netlify** ou **Vercel** : glisser-déposer le dossier `pwa/` (ou connecter le repo), déploiement en HTTPS instantané.
- **Cloudflare Pages** / **GitHub Pages** : équivalent.

Une fois en ligne : ouvrir l'URL sur le téléphone → **« Ajouter à l'écran d'accueil »** → l'icône € apparaît comme une app.

> ⚠️ La `config.js` (URL + anon key) doit être présente sur l'hébergeur. La anon key est publique par design (protégée par la RLS), donc OK côté web ; elle est juste tenue hors du dépôt git par hygiène.

## Hors périmètre mobile (volontairement)

Modèles, défis, badges, tags, splits, taux de change, export/import, gestion des catégories : disponibles sur l'app PC uniquement. Les données restent en base et sont partagées.
