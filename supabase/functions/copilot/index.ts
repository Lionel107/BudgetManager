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
//   • "chat"    : discussion avec le copilote (Gemini). Consomme le quota.
//   • "suggest" : budgets mensuels proposés à partir des habitudes réelles
//                 (déterministe, sans IA).
//
// Clé Gemini = CELLE DU PROJET (secret GEMINI_API_KEY), plus jamais demandée à
// l'utilisateur. Le coût est borné par un quota quotidien par utilisateur
// (secret optionnel AI_DAILY_LIMIT, 20 par défaut), compté en base par
// consume_ai_quota() (migration 20261205000011).
//
// Déploiement :
//   supabase secrets set GEMINI_API_KEY=<clé>          (une fois)
//   supabase functions deploy copilot
// ============================================================================

// deno-lint-ignore-file no-explicit-any

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { alertsOf, askGemini, buildBriefing, ChatTurn, loadFullContext, mentionsTransactions, PERSONA, REMINDER } from "../_shared/coach.ts";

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
- L'utilisateur lit sur un téléphone : 2 à 4 phrases, pas de tableaux, listes de 3 points maximum.
- Tu ne modifies rien toi-même dans l'app. Pour changer un budget ou créer un objectif, dis-lui en une phrase où toucher : onglet « Budget » (budgets et objectifs), bouton « + » (ajouter une dépense ou une dépense qui revient chaque mois).`;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Non authentifié." }, 401);

    let body: any = {};
    try { body = await req.json(); } catch { /* corps vide */ }
    const mode: string = ["chat", "suggest"].includes(body?.mode) ? body.mode : "summary";

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );

    if (mode === "summary") {
      const c = await loadFullContext(supabase);
      return json({
        month: c.month,
        dayOfMonth: c.dayOfMonth,
        daysInMonth: c.daysInMonth,
        currentMonth: c.currentMonth,
        fixedChargesMonthly: c.fixedCharges.monthlyTotal,
        budgets: c.budgets,
        objectives: c.objectives,
        alerts: alertsOf(c),
      });
    }

    if (mode === "suggest") {
      const c = await loadFullContext(supabase);
      return json(suggestBudgets(c));
    }

    // ---- chat ----
    const key = Deno.env.get("GEMINI_API_KEY");
    if (!key) return json({ error: "Le copilote n'est pas encore configuré sur le serveur." }, 503);

    const question = String(body?.question ?? "").trim().slice(0, 1000);
    if (!question) return json({ error: "Message vide." }, 400);
    const history: ChatTurn[] = Array.isArray(body?.history) ? body.history : [];

    // Quota vérifié AVANT l'appel payant. -1 = épuisé pour aujourd'hui.
    const { data: left, error: qErr } = await supabase.rpc("consume_ai_quota", { p_limit: DAILY_LIMIT });
    if (qErr) throw new Error("quota : " + qErr.message);
    if (left === -1) {
      return json({
        error: `Tu as utilisé tes ${DAILY_LIMIT} messages du jour 😅 Je serai de retour demain !`,
        remaining: 0,
      }, 429);
    }

    const full = await loadFullContext(supabase);
    const briefing = buildBriefing(full, mentionsTransactions(question) || /bilan/i.test(question));
    const system = `${PERSONA}\n\n${MOBILE_RULES}\n\n${briefing}`;

    const past = history.slice(-MAX_HISTORY);
    const last = past[past.length - 1];
    if (last && last.role === "user" && String(last.text).trim() === question) past.pop();
    const turns: ChatTurn[] = [...past, { role: "user", text: `${question}\n\n${REMINDER}` }];

    const reply = await askGemini(key, system, turns, { temperature: 0.8 });
    return json({ reply, remaining: left });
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
    .filter((h: any) => h.category !== "Sans catégorie" && !already.has(h.category) && h.monthlyAverage >= 10)
    .map((h: any) => ({
      category: h.category,
      essential: h.essential,
      monthlyAverage: h.monthlyAverage,
      amount: ceil10(Math.max(h.monthlyAverage, fixedByCat[h.category] ?? 0)),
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
