// ============================================================================
// Edge Function : copilot  —  LE copilote unique de l'app mobile (PWA).
//
// Remplace, côté mobile, les trois agents analyst / budget-planner /
// financial-advisor (toujours déployés pour l'app PC). Trois modes :
//
//   • "summary" : les chiffres de l'écran d'accueil et de l'onglet Budget
//                 (reste du mois, budgets, objectifs, alertes). AUCUNE IA,
//                 aucun quota : c'est le même calcul que celui que lit l'IA,
//                 donc l'écran et le copilote ne se contredisent jamais.
//   • "chat"    : le copilote est un AGENT (agent.ts) : il agit dans l'app via des
//                 outils (ajouter une dépense, créer un budget, un objectif…), avec
//                 « Annuler » pour les actions simples et « Confirmer » pour les risquées.
//                 Il peut aussi proposer un plan de budget (carte modifiable, checkPlan()).
//   • "action"  : exécute une action venue d'un bouton de l'app (Confirmer / Annuler).
//   • "suggest" : budgets mensuels proposés à partir des habitudes réelles
//                 (déterministe, sans IA).
//
// Clé Gemini = CELLE DE L'UTILISATEUR (corps { geminiKey }), enregistrée sur son
// téléphone, utilisée puis jetée, jamais stockée. Sans clé → 422 { needKey: true }.
// Secours facultatif : secret GEMINI_API_KEY (clé du projet), alors limité par un
// quota quotidien par utilisateur (AI_DAILY_LIMIT, 20 par défaut ; consume_ai_quota(),
// migration 20261205000011).
//
// Déploiement : supabase functions deploy copilot
// ============================================================================

// deno-lint-ignore-file no-explicit-any

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { alertsOf, buildBriefing, ChatTurn, loadFullContext, mentionsTransactions, PERSONA, REMINDER } from "../_shared/coach.ts";
import { AgentError, execTool, loadAgentCtx, runAgent } from "./agent.ts";
import { computeRecap } from "./recap.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const MAX_HISTORY = 20;
const DAILY_LIMIT = Math.max(1, Number(Deno.env.get("AI_DAILY_LIMIT")) || 20);

/** Consignes propres au mobile, ajoutées à la personnalité commune. */
const MOBILE_RULES = `# Sur mobile
- Tu es le SEUL assistant de l'app : bilans, conseils, budgets, objectifs, tout passe par toi.
- L'utilisateur lit sur un téléphone : 1 à 4 phrases, pas de tableaux, listes de 3 points maximum.

# Tu es un agent : tu AGIS
Tu as des outils qui font vraiment les choses dans l'app. Quand il te demande quelque chose, fais-le avec
l'outil au lieu de lui expliquer où toucher.
- « J'ai payé 12 € de kebab », « +1 800 € de salaire », « Netflix 13,49 € par mois », « mets 50 € de côté
  pour les vacances », « crée une catégorie Coiffeur »… → appelle l'outil tout de suite, puis confirme en
  UNE phrase sympa. Un bouton « Annuler » est affiché automatiquement : inutile de demander « tu es sûr ? ».
- Choisis toi-même la catégorie la plus logique parmi les existantes (kebab → restaurants ou alimentation).
  Si aucune ne colle, crée-la (creer_categorie) puis utilise-la.
- Il manque une info indispensable (le montant surtout) ? Pose UNE question courte, avec des boutons si
  les réponses sont évidentes. Ne devine jamais un montant.
- Pour modifier ou supprimer une opération : retrouve-la d'abord avec chercher_operations. S'il y a plusieurs
  candidates, demande laquelle (des boutons).
- Suppressions, arrêt d'une charge fixe, virements, correction de solde : appelle l'outil, l'app lui affiche
  un bouton « Confirmer ». Dis « je te laisse confirmer », jamais « c'est fait ».
- Si un outil renvoie une erreur, explique-la simplement ou corrige et réessaie.
- Après une action, donne le chiffre utile quand il y en a un (« il te reste 82 € en Restos ce mois-ci »),
  en te basant sur la fiche (elle date d'avant l'action : fais la soustraction simple).

# Notes, mois passés et incidents
- Une dépense peut porter une note (« dentiste, remboursé en partie », « cadeau mariage »). Quand l'utilisateur
  donne un contexte, mets-le dans la note (paramètre note). Lis les notes pour comprendre un mois.
- Pour juger ou ajuster un budget, appuie-toi sur « Habitudes » (hors mois exceptionnels) et « Révision des
  budgets » (3 mois complets). Un mois hors norme listé dans « Mois exceptionnels » est un INCIDENT : n'en tire
  pas de règle, ne propose pas d'augmenter le budget pour ça ; dis-le simplement (« c'était le dentiste »).
- Si l'utilisateur te demande d'ajuster ses budgets, propose les lignes AUGMENTER / BAISSER de la révision avec
  proposer_plan (ou definir_budget pour une seule), en expliquant en une phrase.

# Mois budgétaire
- Le « mois » commence le jour de la paie (voir la fiche). S'il dit « ma paie tombe le 27 », appelle
  definir_debut_mois. Quand tu construis son budget, demande-le s'il est encore au 1er et qu'il a un salaire.

# Budgets long terme (crédit, paiement en plusieurs fois, gros projet)
- « J'ai acheté un canapé 1 200 € en 4 fois », « crédit auto : 8 000 €, 180 € par mois, il en reste 30 », « je
  mets de côté pour des travaux de 5 000 € d'ici juin » → creer_budget_long (total, déjà payé, mensualité et
  rythme s'il y a des prélèvements, sinon échéance). Les prélèvements se font ensuite tout seuls.
- Un paiement ponctuel pour ce projet (« 800 € au plombier pour les travaux ») → ajouter_operation avec
  budget_long, pour qu'il compte dans « déjà payé ».
- Dans tes diagnostics, tiens compte des budgets long terme : ce qui reste, les échéances, le rythme nécessaire.

# Photo jointe (ticket de caisse, facture, capture de paiement)
- Lis le TOTAL payé (pas un sous-total ni la TVA), le magasin et la date. Choisis la catégorie selon le magasin
  et les articles (Lidl → alimentation, pharmacie → santé…), puis ajoute la dépense avec ajouter_operation
  (libellé = nom du magasin, date du ticket si lisible). Dis en une phrase ce que tu as lu.
- Illisible, ou ce n'est pas un ticket ? Dis-le gentiment et demande le montant.
- Une facture récurrente (électricité, box, abonnement) : propose aussi d'en faire une charge fixe (des boutons).

# Dictée
Les messages peuvent venir de la dictée vocale : fautes possibles (« 12 € de cœur », « vingt-trois euros »).
Interprète le sens, et en cas de doute sur un montant, demande.

# Mémoire de la conversation
- Dans l'historique, les lignes [Mémo : …] sont TES notes sur ce que tes outils ont trouvé ou fait (ids, montants).
  Sers-t'en (« supprime la 2e » = la 2e opération de ta dernière recherche) ; ne les recopie jamais dans tes réponses.
- [Actions : …] dit ce qui a été fait, annulé ou refusé par l'utilisateur : tiens-en compte.

# Ton côté fun (dose légère, jamais lourd)
- Tout à la fin de ta réponse, sur des lignes à part, tu peux ajouter (l'app les transforme, l'utilisateur ne les voit pas) :
  [[boutons: Oui | Non, plus tard]] dès que tu poses une question fermée ou proposes des suites (2 à 4, courts) ;
  [[réaction: 🥙]] pour poser un emoji sur son message quand ça s'y prête (🥙 kebab, 💪 épargne, 🫶 s'il est stressé), pas à chaque fois ;
  [[fête: confettis]] (ou billets, coeurs, etoiles) seulement pour un vrai succès : objectif atteint ou franchi à 50 %,
  budget du mois tenu, toute première épargne. Jamais pour une simple dépense.
- Une petite blague ou un clin d'œil de temps en temps, sur la situation, jamais sur lui ni sur ses dépenses
  essentielles.

# Construire ou refaire son budget avec lui (outil proposer_plan)
- Pose UNE question à la fois, 4 au maximum, et saute celles dont la fiche a déjà la réponse. Dans l'ordre :
  son revenu net mensuel ; ses projets (quoi, combien, pour quand) ; ce qu'il ne veut surtout pas couper ;
  budget serré ou confortable. Puis appelle proposer_plan avec le plan complet.
- Pars des « Budgets de départ » ci-dessous (ses vraies dépenses). Jamais sous les charges fixes d'une
  catégorie, ne coupe pas l'essentiel, réduis d'abord les gros postes non essentiels. Montants ronds.
- Budgets + épargne des objectifs doivent tenir dans le revenu ; sinon dis-le et propose une date plus
  lointaine ou un montant plus petit.
- Un changement isolé (« mets mes restos à 80 € ») se fait directement avec definir_budget, pas avec un plan.`;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Non authentifié." }, 401);

    let body: any = {};
    try { body = await req.json(); } catch { /* corps vide */ }
    const mode: string = ["chat", "suggest", "action", "recap"].includes(body?.mode) ? body.mode : "summary";

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );

    if (mode === "summary") {
      const c = await loadFullContext(supabase);
      return json({
        month: c.month,
        period: c.period,
        cycleKey: c.cycleKey,
        cycleStartDay: c.cycleStartDay,
        dayOfMonth: c.dayOfMonth,
        daysInMonth: c.daysInMonth,
        currentMonth: c.currentMonth,
        fixedChargesMonthly: c.fixedCharges.monthlyTotal,
        budgets: c.budgets,
        budgetReview: c.budgetReview,
        longBudgets: c.longBudgets,
        objectives: c.objectives,
        alerts: alertsOf(c),
      });
    }

    if (mode === "suggest") {
      const c = await loadFullContext(supabase);
      return json(suggestBudgets(c));
    }

    // Récap du mois : chiffres par le code ; la phrase finale par l'IA seulement avec la clé de l'utilisateur.
    if (mode === "recap") {
      const ym = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(body?.ym ?? "")) ? String(body.ym) : null;
      return json(await computeRecap(supabase, ym, String(body?.geminiKey ?? "").trim()));
    }

    const token = authHeader.replace(/^Bearer\s+/i, "");
    const { data: who } = await supabase.auth.getUser(token);
    const userId = who?.user?.id;
    if (!userId) return json({ error: "Session expirée, reconnecte-toi." }, 401);

    // ---- action : bouton « Confirmer » ou « Annuler » d'une carte d'action ----
    if (mode === "action") {
      const name = String(body?.action?.name ?? "");
      if (!/^_?[a-z_]{3,40}$/.test(name)) return json({ error: "Action inconnue." }, 400);
      const full = await loadFullContext(supabase);
      const ctx = await loadAgentCtx(supabase, userId, (p) => checkPlan(p, full, ctxExpense(ctx)));
      try {
        const r = await execTool(ctx, name, body.action.args ?? {}, { confirmed: true, internal: true });
        return json({ action: r.action ?? null, changed: !!r.changed });
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : "Action impossible." }, 400);
      }
    }

    // ---- chat ----
    // Clé de l'UTILISATEUR (enregistrée sur son téléphone, envoyée à chaque appel,
    // jamais stockée ici). La clé du projet n'est qu'un secours facultatif.
    const userKey = String(body?.geminiKey ?? "").trim();
    const serverKey = Deno.env.get("GEMINI_API_KEY") ?? "";
    const key = userKey || serverKey;
    if (!key) return json({ error: "Ajoute ta clé Gemini pour discuter avec ton copilote.", needKey: true }, 422);

    const question = String(body?.question ?? "").trim().slice(0, 1000);
    if (!question) return json({ error: "Message vide." }, 400);
    const history: ChatTurn[] = Array.isArray(body?.history) ? body.history : [];
    // Photo facultative (ticket) : JPEG/PNG/WebP en base64, 6 Mo max. Transmise à Gemini puis oubliée.
    const img = body?.image;
    const image = img && /^image\/(jpeg|png|webp)$/.test(String(img.mime)) && typeof img.data === "string"
      && img.data.length < 8_000_000 && /^[A-Za-z0-9+/=]+$/.test(img.data.slice(0, 200))
      ? { mime: String(img.mime), data: img.data } : null;

    // Quota seulement avec la clé du projet (c'est elle qui coûte). -1 = épuisé.
    let left: number | null = null;
    if (!userKey) {
      const { data, error: qErr } = await supabase.rpc("consume_ai_quota", { p_limit: DAILY_LIMIT });
      if (qErr) throw new Error("quota : " + qErr.message);
      if (data === -1) {
        return json({
          error: `Tu as utilisé tes ${DAILY_LIMIT} messages du jour 😅 Je serai de retour demain !`,
          remaining: 0,
        }, 429);
      }
      left = data;
    }

    // Les deux lectures en même temps (une douzaine de requêtes).
    let ctx: any = null;
    const [full, agentCtx] = await Promise.all([
      loadFullContext(supabase),
      loadAgentCtx(supabase, userId, (p) => checkPlan(p, full, ctxExpense(ctx))),
    ]);
    ctx = agentCtx;
    const expenseCats = ctxExpense(ctx);
    const briefing = buildBriefing(full, mentionsTransactions(question) || /bilan/i.test(question));
    const system = `${PERSONA}\n\n${MOBILE_RULES}\n\n${briefing}\n\n${planningSheet(full, expenseCats)}`;

    const past = history.slice(-MAX_HISTORY);
    const last = past[past.length - 1];
    if (last && last.role === "user" && String(last.text).trim() === question) past.pop();
    const turns: ChatTurn[] = [...past, { role: "user", text: `${question}\n\n${REMINDER}` }];

    let result;
    try {
      const prefer = /^gemini-[\w.-]{1,40}$/.test(String(body?.model ?? "")) ? String(body.model) : "";
      result = await runAgent(key, system, turns, ctx, image, prefer);
    } catch (e) {
      // 401/403 = clé refusée par Google : l'utilisateur doit la vérifier.
      if (/HTTP 40[13]/.test(String(e))) {
        return json({ error: "Ta clé Gemini est refusée par Google. Vérifie-la avec le bouton 🔑.", needKey: true }, 422);
      }
      if (e instanceof AgentError) return json({ error: e.message }, e.status);
      throw e;
    }
    return json({ reply: result.reply, ...result.out, remaining: left });
  } catch (e) {
    console.error(e);
    return json({ error: "Le copilote a eu un souci. Réessaie dans un instant." }, 500);
  }
});

/** Arrondi « humain » d'un budget : à la dizaine supérieure. */
const ceil10 = (n: number) => Math.ceil(n / 10) * 10;

/**
 * Budgets proposés sans IA : pour chaque catégorie de dépense habituelle, la
 * moyenne des mois complets arrondie à la dizaine supérieure, jamais sous les
 * charges fixes de la catégorie. Les catégories déjà budgétées sont ignorées.
 */
function suggestBudgets(c: any) {
  const already = new Set((c.budgets ?? []).map((b: any) => b.category));
  const fixedByCat: Record<string, number> = {};
  for (const r of c.fixedCharges?.items ?? []) {
    if (r.type === "EXPENSE" && r.category) fixedByCat[r.category] = (fixedByCat[r.category] ?? 0) + r.monthlyEquivalent;
  }
  const suggestions = (c.spendingByCategory ?? [])
    .filter((h: any) => h.category !== "Sans catégorie" && !already.has(h.category) && (h.typical ?? h.monthlyAverage) >= 10)
    .map((h: any) => ({
      category: h.category,
      essential: h.essential,
      monthlyAverage: h.typical ?? h.monthlyAverage,
      amount: ceil10(Math.max(h.typical ?? h.monthlyAverage, fixedByCat[h.category] ?? 0)),
    }));
  const total = suggestions.reduce((s: number, x: any) => s + x.amount, 0);
  return {
    suggestions,
    monthsCovered: c.history?.monthsCovered ?? 0,
    total,
    message: suggestions.length
      ? `D'après tes ${c.history.monthsCovered} dernier${c.history.monthsCovered > 1 ? "s" : ""} mois, voici des budgets réalistes. Tu pourras les ajuster à tout moment.`
      : "Pas encore assez de dépenses pour te proposer des budgets. Saisis tes dépenses quelques semaines, ou fixe tes budgets à la main.",
  };
}

// ---------------------------------------------------------------------------
// Plan de budget proposé par le copilote
// ---------------------------------------------------------------------------

const eur0 = (n: number) => `${Math.round(n).toLocaleString("fr-FR")} €`;

/** Ce dont l'IA a besoin pour proposer un plan : catégories, budgets de départ, objectifs avec id. */
function planningSheet(c: any, expenseCats: any[]): string {
  const L: string[] = ["# Pour proposer un plan"];
  L.push(`- Catégories de dépense : ${expenseCats.map((x) => x.name + (x.is_essential !== false ? " (essentiel)" : "")).join(", ") || "aucune"}`);
  const fixedByCat: Record<string, number> = {};
  for (const r of c.fixedCharges?.items ?? []) {
    if (r.type === "EXPENSE" && r.category) fixedByCat[r.category] = (fixedByCat[r.category] ?? 0) + r.monthlyEquivalent;
  }
  const current: Record<string, number> = {};
  for (const b of c.budgets ?? []) if (b.period === "MONTHLY") current[b.category] = b.limit;
  const start = (c.spendingByCategory ?? [])
    .filter((h: any) => h.category !== "Sans catégorie" && ((h.typical ?? h.monthlyAverage) >= 10 || current[h.category]))
    .map((h: any) => {
      const base = ceil10(Math.max(h.typical ?? h.monthlyAverage, fixedByCat[h.category] ?? 0));
      const bits = [`~${eur0(h.typical ?? h.monthlyAverage)}/mois d'habitude (hors mois exceptionnels)`];
      if (fixedByCat[h.category]) bits.push(`dont ${eur0(fixedByCat[h.category])} de charges fixes (plancher)`);
      if (current[h.category] != null) bits.push(`budget actuel ${eur0(current[h.category])}`);
      return `- ${h.category} : départ ${eur0(base)} (${bits.join(", ")})`;
    });
  for (const [cat, lim] of Object.entries(current)) {
    if (!start.some((l: string) => l.startsWith(`- ${cat} :`))) start.push(`- ${cat} : budget actuel ${eur0(lim)}, pas de dépenses récentes`);
  }
  L.push("", "## Budgets de départ (calculés sur ses vraies dépenses)");
  L.push(...(start.length ? start : ["- Pas encore d'historique : demande-lui ses grosses dépenses du mois (loyer, courses, transport…)."]));
  const income = c.profile?.monthlyIncomeDeclared || c.history?.averageMonthlyIncome || 0;
  L.push("", `- Revenu de référence : ${income ? eur0(income) + "/mois" : "inconnu, demande-le"}`);
  const objs = (c.objectives ?? []).filter((o: any) => o.type === "SAVINGS");
  if (objs.length) {
    L.push("", "## Objectifs existants (id pour les modifier)");
    objs.forEach((o: any) => L.push(`- id ${o.id} : ${o.title}, ${eur0(o.targetAmount)}${o.targetDate ? ` pour le ${o.targetDate}` : ""}, déjà ${eur0(o.savedAmount)}`));
  }
  return L.join("\n");
}

/** Catégories de dépense actives (connues de l'agent, y compris celles qu'il vient de créer). */
function ctxExpense(ctx: any): any[] {
  return (ctx?.cats ?? []).filter((c: any) => c.category_type === "EXPENSE");
}

const round5 = (n: number) => Math.round(n / 5) * 5;
const num = (v: any) => { const n = Number(String(v ?? "").replace(",", ".").replace(/[^\d.-]/g, "")); return Number.isFinite(n) ? n : NaN; };

/**
 * Le plan de l'IA est VÉRIFIÉ ici : catégories existantes seulement, montants
 * positifs et arrondis, plancher des charges fixes, dates futures valides. Les
 * totaux (reste pour épargner, faisabilité) sont calculés par le code, pas par l'IA.
 */
function checkPlan(plan: any, c: any, expenseCats: any[]): any {
  if (!plan || typeof plan !== "object") return null;
  const byName = new Map(expenseCats.map((x) => [String(x.name).toLowerCase().trim(), x]));
  const currentByCat = new Map((c.budgets ?? []).filter((b: any) => b.period === "MONTHLY").map((b: any) => [b.categoryId, b]));
  const fixedByCat: Record<string, number> = {};
  for (const r of c.fixedCharges?.items ?? []) {
    if (r.type === "EXPENSE" && r.category) fixedByCat[r.category] = (fixedByCat[r.category] ?? 0) + r.monthlyEquivalent;
  }

  const seen = new Set<number>();
  const budgets = (Array.isArray(plan.budgets) ? plan.budgets : []).flatMap((b: any) => {
    const cat = byName.get(String(b?.category ?? "").toLowerCase().trim());
    let amount = num(b?.amount);
    if (!cat || seen.has(cat.id) || !(amount > 0)) return [];
    seen.add(cat.id);
    amount = Math.max(round5(amount), ceil10(fixedByCat[cat.name] ?? 0));
    const cur: any = currentByCat.get(cat.id);
    if (cur && Math.abs(cur.limit - amount) < 0.5) return []; // inchangé
    return [{ categoryId: cat.id, category: cat.name, amount, budgetId: cur?.id ?? null, previous: cur?.limit ?? null }];
  }).slice(0, 25);

  const today = new Date().toISOString().slice(0, 10);
  const existing = new Map((c.objectives ?? []).filter((o: any) => o.type === "SAVINGS").map((o: any) => [Number(o.id), o]));
  const objectives = (Array.isArray(plan.objectives) ? plan.objectives : []).flatMap((o: any) => {
    const title = String(o?.title ?? "").trim().slice(0, 60);
    const target = round5(num(o?.target));
    if (!title || !(target > 0)) return [];
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(o?.date ?? "")) && String(o.date) > today ? String(o.date) : null;
    const saved = Math.max(0, num(o?.saved) || 0);
    const ex: any = existing.get(Number(o?.id));
    return [{ id: ex ? ex.id : null, title, target, date, saved: ex ? ex.savedAmount : saved }];
  }).slice(0, 8);

  const incomeIn = num(plan.monthlyIncome);
  const monthlyIncome = incomeIn > 0 ? Math.round(incomeIn) : null;
  if (!budgets.length && !objectives.length && !monthlyIncome) return null;
  return { monthlyIncome, budgets, objectives };
}
