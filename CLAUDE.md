# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository Layout

This repo contains three deliverables that share **one Supabase backend** (Postgres + Auth + Edge Functions):

| Folder | What | Stack |
|---|---|---|
| `src/` | Desktop app (main product) | Kotlin 1.9.23, Compose for Desktop 1.6.1, Koin, supabase-kt 2.5.4 |
| `pwa/` | **Main app** (mobile-first, deliberately simplified: 4 tabs + ＋ button) | Plain HTML/JS ES modules, no build step, `supabase-js` loaded from a CDN |
| `supabase/` | SQL migrations + Edge Functions (Deno/TS) for AI | Supabase CLI |

## Commands

```bash
# Desktop
./gradlew run                    # Run the app
./gradlew packageMsi             # Windows installer (also packageExe)
./gradlew clean build

# PWA (local test; service worker needs http, not file://)
cd pwa && python -m http.server 5173

# Supabase
supabase db push                          # apply supabase/migrations/*.sql
supabase functions deploy <name>          # analyst | budget-planner | financial-advisor
```

There are no tests and no linter. `./gradlew test` passes trivially.

**Low-RAM machine (~7.5 GB):** `gradle.properties` deliberately runs a single JVM (`org.gradle.daemon=false`, `kotlin.compiler.execution.strategy=in-process`, `-Xmx3072m`). Do not re-enable the daemon or parallel builds, because they cause OOM crashes.

**Required local config (gitignored):**
- `src/main/resources/supabase.properties` with `SUPABASE_URL` and `SUPABASE_ANON_KEY` (template: `supabase.properties.example`). The env vars of the same name take priority. The app fails at startup without them.
- `pwa/config.js` (template: `config.example.js`). On Netlify, `netlify.toml` generates it from env vars.

Only the **anon key** may appear in clients, protected by RLS. Never put the service_role key in the client.

## Versioning & Releases

The version appears **twice** in `build.gradle.kts` (`version` and `packageVersion`); keep both in sync. It is also passed to the JVM as `-Dbudgetmanager.version`. `UpdateService` checks GitHub Releases (`Lionel107/BudgetManager`, `releases/latest`, tag `vX.Y.Z`), downloads the `.msi` asset and installs it with `msiexec /passive`. A release is published by creating a GitHub release with that tag and attaching the MSI. The fixed `upgradeUuid` makes the MSI upgrade existing installs in place.

`jvmArgs` forces `-Dskiko.renderApi=OPENGL`, because Direct3D crashes on this hardware. Keep it.

## Desktop Architecture

`src/main/kotlin/com/budgetmanager/`: `data/` (`remote/`, `repository/`, `database/`, `preferences/`), `domain/model/`, `presentation/`, `di/AppModule.kt`, `util/`.

**Data lives in Supabase, not in local SQLite.** All repositories in `data/repository/` use Postgrest through `SupabaseClientProvider` and map from DTOs in `data/remote/dto/`. Primary keys are `bigint` identity, mapped to `Long` in Kotlin. (`supabase/README.md` still mentions uuid; that is out of date.) Every table carries `user_id default auth.uid()` and an "owner only" RLS policy, so clients never set `user_id`.

- **Balance-affecting mutations go through atomic Postgres RPC functions**: `create_transaction`/`update_transaction`/`delete_transaction`, `transfer_between_accounts`, `increment_account_balance`, `regularize_account`, `process_recurring_transactions`, `set_transaction_tags`, etc., defined in `supabase/migrations/*_functions.sql`. Do not do read-modify-write balance updates from the client. Add or extend an RPC instead.
- **Flow pattern**: each repository exposes `Flow<List<T>>` driven by a private `_refreshTrigger` MutableStateFlow, and writes call `refresh()` to re-emit. The app is online-first, with no offline cache.
- **Local SQLite (Exposed, `data/database/` + `Migrations.kt`) is legacy.** It is only used by `LocalImportRepository` / `ImportService` for the one-time import of the old `~/.budgetmanager/budget_manager.db` into Supabase. **Schema changes go in a new `supabase/migrations/<timestamp>_<name>.sql`**, not in `Migrations.kt`.
- `AppPreferences` (Java Preferences API) holds local UI settings and the user's Gemini key.

**Startup** (`Main.kt`): crash handler that writes `~/Desktop/budgetmanager_error.log`, then Koin, then theme/density/font prefs, then the window. Inside the window, `AuthGate` (session persisted by `FileSessionManager`) wraps `PostLoginInit`, which does all data-dependent work after login: default categories, recurring processing on startup and every 30 min, and AdviceEngine notifications every hour. Anything that needs data must run after authentication.

**UI**: screens collect repository Flows directly through Koin `get()` (no ViewModel). Navigation is the `Screen` enum in `presentation/navigation/NavigationState.kt` → route in `AppLayout.kt` → entry in `Sidebar.kt`. `NavigationState` also carries edit params (`editTransactionId`, `editRecurringId`, `fromTemplateId`, `openAddAccountDialog`).

**New entity**: SQL migration (table + RLS policy + any RPC) → DTO in `data/remote/dto/` → repository → `single { }` in `AppModule.kt`.

## Mobile PWA (main product since Dec. 2026)

Product rule: **simplicity first**. Everything fits in Accueil / Historique / ＋ / Budget / Copilote; secondary fields stay folded under « Plus d'options ». Templates, challenges, badges, tags, splits, exchange rates and export/import are intentionally Desktop-only. Do not add new screens or mandatory fields to the PWA without the user asking.

- Also in the PWA at the user's request: creating categories (« ＋ Nouvelle » tile in the add sheet; the chosen emoji is stored in `icon_name`, which `catEmoji` checks first) and charts (Historique → « Graphiques », `js/views/charts.js`: ranked bars of expenses by category + 6-month income/expense columns).
- Copilot input: 🎤 dictation (browser `SpeechRecognition`, fr-FR, auto-send) and 📷 receipt photo (resized on the phone, sent as `image` to `chat`, attached to the last user turn as Gemini `inlineData`, never stored).
- Monthly recap (« Wrapped »): `js/views/recap.js` (stories, share as a PNG canvas). Numbers come from `copilot` `mode: "recap"` (`copilot/recap.ts`); the AI only writes the closing line, and only with the user's key. Entry points: Home card on days 1–10, a button in Graphiques for past months, and the deep link `?recap=YYYY-MM` (also `?tab=…`).
- Push notifications: `notify` Edge Function (deploy with `--no-verify-jwt`), migration `20261211000012` (`push_subscriptions`, `notification_log`, a Vault secret, an hourly `pg_cron` job via `pg_net`), and VAPID secrets `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT`. Sends an 8 pm reminder, budget alerts at 80/100 %, and the recap on the 1st, using Paris time. Opt-in from Réglages. On iPhone the app must be installed on the home screen first.
- **Budget month = pay cycle**: `user_profiles.cycle_start_day` (1–28, set in Réglages or by the agent's `definir_debut_mois`). A cycle is keyed `YYYY-MM`: start day ≤ 15 → the month it starts in, otherwise the following month. `_shared/cycle.ts` and `pwa/js/cycle.js` hold the **same** logic and must stay identical. `loadFullContext`, the recap, notifications, history and charts all use cycles. Yearly and weekly budgets stay on calendar periods.
- **Long-term budgets** (`long_budgets`, migration `20261215000013`): a loan, an instalment purchase or a project envelope. Paid = `already_paid` + transactions with `long_budget_id` + transactions generated by the linked recurring charge (which carries an `end_date`). When the total is not a multiple of the instalment, the smaller last payment is a second one-shot recurring charge in `final_recurring_id` (migration `20261218000015`; `splitInstallments()` in `api.js` and `agent.ts`), so nothing is over-debited. Numbers are computed in `loadFullContext` (`longBudgets`) and shown in the Budget tab. Embedding `recurring_transactions` from `long_budgets` needs the FK hint `!long_budgets_recurring_transaction_id_fkey` because there are two FKs.
- PostgREST returns at most 1 000 rows per request: anything that can exceed it (charts, recap, AI context, bank matching) pages with `allRows()` (PWA) / `fetchAll()` (`coach.ts`).
- **Notes** (`transactions.notes`): a visible optional field in the add sheet. The AI reads them to explain unusual months.
- **Past months**: `spendingByCategory[].typical` is the average excluding outlier months (> 1.6× median and + 80 €), and `outliers` lists the transactions and notes that caused them. `budgetReview` suggests raising or lowering a budget only after 3 complete cycles in a row; a single spike gives « GARDER ». The Budget tab shows these as « 💡 Appliquer » tips.
- **Bank connection** (optional, read-only, Enable Banking): each user creates **their own** free Enable Banking application and links only their own accounts (their terms require it; serving the public needs a contract). Guided 7-step setup in `js/views/bank.js`, opened from Réglages → « Ma banque ».
  - The `.pem` key is imported on the phone as a **non-extractable** `CryptoKey` in IndexedDB (`js/bank.js`), which signs 5-minute JWTs. The `bank` Edge Function is a stateless relay (their API has no CORS) limited to the read calls in `CALLS`: never add payments, never log or store the JWT.
  - Operations land in `bank_operations` (migration `20261216000014`, unique `ref` per user) and become transactions only once validated, through `accept_bank_operation` / `accept_bank_transfer`. Duplicates and category guesses are pure code in `js/bank-match.js` (no AI).
  - `banque.html` is the redirect URL registered at Enable Banking: do not rename it. On iPhone the installed app and Safari do not share storage, hence the « Copier le code » fallback. `confidentialite.html` is required by the registration form; keep it true.
- `pwa/app.js` (entry, auth, tabs) → `js/api.js` (all Supabase I/O + shared `state`) → `js/views/*.js` (one file per screen). Writes dispatch a `data-changed` event, and `app.js` reloads everything.
- Home and Budget numbers come from the `copilot` Edge Function (`mode: "summary"`), i.e. the same `loadFullContext` the AI reads. Do not recompute them client-side. The last summary is cached in `localStorage`.
- When adding a file, add it to `SHELL` in `sw.js` and bump `CACHE`.

## AI Features

- **Mobile: one single assistant, and it is an agent**: the `copilot` Edge Function (`summary` / `chat` / `suggest` / `action`). In `chat`, `copilot/agent.ts` runs a Gemini function-calling loop (≤ 6 steps, same model throughout) over ~20 French-named tools that act with the user's JWT (RLS applies):
  - simple writes (add an expense, recurring charge, category, budget, objective, account, savings, income) run immediately and return an `undo` action;
  - risky ones (`CONFIRM` set: delete, stop recurring, transfer, balance correction) only return a `confirm` action;
  - UI tool: `proposer_plan` (editable plan card, validated by `checkPlan()`). Quick-reply buttons, the emoji reaction and the celebration are **tags at the end of the reply** (`[[boutons: A | B]]`, `[[réaction: 🥙]]`, `[[fête: confettis]]`), parsed by `takeExtras()`: they used to be tools and cost an extra Gemini round trip per message.
  - Speed and memory: each Gemini call has a timeout (20 s first call, then the next model; 25 s for later calls, one retry on 429/5xx with the same model, because thought signatures tie a turn to its model). The model that answered last is sent back by the phone (`bm_ai_model`) and tried first. Tool results are summarised in `memory`, stored with the reply and resent as `[Mémo : …]`, so « supprime la 2e » works on the next message. Each run logs one `{"ev":"agent"}` line with timings, models and tool names only (no message content).
  The PWA renders the actions under the reply; its Annuler / Confirmer buttons call `mode: "action"`, which may also run the internal `_…` tools (the model may not). Tools validate amounts, dates and names in code and return `{erreur}` to the model instead of guessing. Test the loop offline by bundling `agent.ts` with esbuild and faking `fetch` and the Supabase client. **Each user uses their own Gemini key** (user's decision): stored on the phone (`localStorage` `bm_gemini_key`), sent in the body, never stored server-side; missing or refused key → 422 `{ needKey: true }`. A project key (`GEMINI_API_KEY` secret, unset) is only an optional fallback, then limited by a per-user daily quota (`consume_ai_quota()`, `AI_DAILY_LIMIT`).
- Desktop still uses `analyst`, `budget-planner` and `financial-advisor` with the user's own key. All four functions use `_shared/coach.ts`, so a change there affects both apps. That module holds the shared `PERSONA`, `loadFullContext` (profile, accounts, budgets, objectives, fixed charges, monthly margin, recent spending) and the multi-turn Gemini call. Deploy **with the CLI** so `_shared` gets bundled; pasting `index.ts` into the dashboard is no longer enough.
- For the Desktop functions, the Gemini key is **per user**: the client sends it in the request body, and it is never stored server-side.
- Deterministic, zero-AI-cost engines in `util/` (`AlertEngine`, `AdviceEngine`, `BadgeEngine`) and objective-progress tracking. Rule of thumb: **numbers are computed by code; the LLM only writes the text** around pre-digested figures, which helps small models.
- `GeminiAdviceService` (client-side, with a model cascade) is the older path.

## Ops

`.github/workflows/keepalive.yml` pings Supabase every day with a real write (`keepalive_ping()` RPC, migration `20260923000009`) and re-enables itself so the free-tier project doesn't pause. The PWA is live at https://budgetmanager-kl.netlify.app, but Netlify is **not** connected to GitHub: the site is updated by drag-and-drop of a folder holding the `pwa/` files **plus a valid `config.js`** (the `netlify.toml` build command does not run on a manual drop). Pushing to GitHub does not publish anything.

## Theming

Four themes (`Light`/`Dark`/`Blue`/`RoseNeumorphicColors` in `theme/Color.kt`, all `NeumorphicColors` instances), provided through `LocalNeumorphicColors` and read with `AppColors.current`. A new theme-aware color must be added to the data class **and** to all four instances. The current light style is "Emeraude Tech" (pure white background, emerald accents), and the PWA mirrors it.

## Localization

Hardcoded French (`Locale.FRANCE`), EUR. All UI strings, dates and amounts are French/EUR.

## Export / Import

Export: only **CSV and HTML** (`ExportFileFormat`). `domain.model.ExportFormat` still lists PDF/DOCX, but they are not implemented. Import: CSV, plus the one-time legacy SQLite → Supabase import.

## Conseils concrets pour ce projet

### Fuite mémoire sur les CoroutineScope des écrans
`HomeScreenState` crée un `CoroutineScope(Dispatchers.Main + SupervisorJob())` et dépend d'un `DisposableEffect { onDispose { state.dispose() } }`. Un nouvel écran qui suit ce pattern sans câbler `dispose()` fera fuir le scope.

### État UI non partagé entre écrans
Chaque écran recrée son state à chaque navigation, donc revenir sur un écran relance ses requêtes réseau Supabase.

### Fichiers de crash JVM à la racine
`hs_err_pid*.log` / `replay_pid*.log` à la racine sont des dumps de crash JVM (gitignorés). Ce ne sont pas du code : ne pas s'y fier.

### Conseil de style UI
Préférer les composants custom de `components/CommonComponents.kt` (`NeumorphicCard`, `NeumorphicButton`…) aux composants Material 3 bruts. Couleurs sémantiques issues du thème : `IncomeColor` (vert), `ExpenseColor` (rouge), `TransferColor` (bleu).

### Déjà corrigé (ne pas ré-signaler)
- Quatre thèmes complets (dont le dark mode).
- Soldes et transferts atomiques (fonctions RPC Postgres).
- Suppression de compte en soft-delete (`is_active = false`).
- Table `Templates` utilisée (`TemplateRepository`, `TemplateScreen`).
