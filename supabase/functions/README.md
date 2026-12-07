# Edge Functions — Supabase

> **Module partagé `_shared/coach.ts`** : personnalité commune des agents IA (`PERSONA`),
> chargement du **contexte complet** de l'utilisateur à chaque appel (`loadFullContext` :
> profil, comptes, budgets + rythme, objectifs, charges fixes, marge du mois, dépenses
> récentes) et appel Gemini multi-tours (`askGemini`). Utilisé par `analyst`,
> `budget-planner` et `financial-advisor`.
> ⚠️ Déployer **via la CLI** (`supabase functions deploy <nom>`), qui embarque `_shared`
> automatiquement. Un copier-coller du seul `index.ts` dans le Dashboard ne suffit plus.

## `copilot` — l'IA unique de l'app mobile

Remplace, côté PWA, les trois agents ci-dessous (qui restent déployés pour l'app PC). Modes :
- `summary` : chiffres du mois pour l'accueil et l'onglet Budget (sans IA, sans quota) ;
- `chat` : discussion avec le copilote (Gemini) ;
- `suggest` : budgets proposés d'après les habitudes (sans IA).

**Clé Gemini = celle de l'utilisateur**, comme pour les autres agents : saisie une fois
dans l'onglet Copilote (bouton 🔑), gardée sur son téléphone, envoyée à chaque message,
jamais stockée côté serveur. Sans clé : réponse 422 `{ needKey: true }`.

Secours facultatif (non utilisé aujourd'hui) : une clé du projet en secret `GEMINI_API_KEY`,
alors limitée par un quota par utilisateur et par jour (table `ai_usage`, fonction
`consume_ai_quota`, `AI_DAILY_LIMIT`, migration `20261205000011`).

```bash
supabase functions deploy copilot
```

## `financial-advisor`

Analyse les 12 derniers mois de l'utilisateur, calcule saisonnalité + budget annuel
lissé (déterministe), et génère un accompagnement rédigé via Gemini.

**Clé Gemini = par utilisateur.** Chacun saisit SA clé dans les Réglages du PC ;
le client l'envoie dans le corps de la requête. Elle est utilisée côté serveur puis
jetée — **jamais stockée** (ni base, ni secret, ni log), jamais exposée aux autres.

### Prérequis
- Chaque utilisateur : une **clé API Gemini** (gratuite) : https://aistudio.google.com/apikey,
  à coller dans **Réglages → Clé API Gemini** de l'app.

### Déploiement — Dashboard (le plus simple)
1. Supabase → **Edge Functions** → **Create a function** → nom : `financial-advisor`.
2. Colle le contenu de `financial-advisor/index.ts` → **Deploy**.
3. **Aucun secret à définir** (`SUPABASE_URL` / `SUPABASE_ANON_KEY` sont injectés
   automatiquement ; la clé Gemini vient du client).

### Déploiement — CLI
```bash
supabase functions deploy financial-advisor
```

### Appel
`POST {SUPABASE_URL}/functions/v1/financial-advisor`
en-têtes : `Authorization: Bearer <jwt>`, `apikey: <anon key>` ; corps : `{ "geminiKey": "<clé de l'utilisateur>" }`.
Réponse : `{ analysis: {...}, advice: { summary, tips[] } | null }`.
Sans clé, `advice` est `null` mais l'`analysis` déterministe est toujours renvoyée.
