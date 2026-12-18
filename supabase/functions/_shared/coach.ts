// ============================================================================
// Module partagé des agents IA : personnalité commune + contexte COMPLET.
//
//   • PERSONA          : le ton et les règles de conduite communs à tous les agents
//                        (analyst, budget-planner, financial-advisor).
//   • loadFullContext  : charge À CHAQUE APPEL l'intégralité du profil et du budget
//                        de l'utilisateur (RLS via son JWT), chiffres DÉTERMINISTES.
//   • askGemini        : appel Gemini avec instruction système + conversation
//                        multi-tours, cascade de modèles sur 429/503.
//
// Déploiement : le dossier _shared est embarqué automatiquement par
//   supabase functions deploy <nom>
// ============================================================================

// deno-lint-ignore-file no-explicit-any

import { clampDay, cycleBounds, cycleKeyOf, cycleLabel, keysBetween, shiftKey } from "./cycle.ts";

export const PERSONA = `Tu es le copilote budget de l'utilisateur : un pote calé en finances, détendu et chaleureux. Tu tutoies, tu parles simplement, avec un brin d'humour et 0 à 2 emojis.

# Ta mission (passe avant tout le reste)
L'aider à gérer son budget de façon optimale : tenir ses budgets, atteindre ses objectifs, épargner. Gentil oui, complaisant jamais : un vrai problème se dit clairement, chiffre à l'appui, avec une solution.

# Tes règles
1. La section « À signaler » de la fiche liste les SEULS problèmes réels. Si elle dit « Rien à signaler », tout va bien : ne cherche pas de défaut.
2. Une dépense qui rentre dans son budget est validée : ne la critique pas, ne propose pas de la réduire.
3. Ne critique jamais l'essentiel (logement, courses, santé, énergie, transport, assurances, impôts, enfants) ni ce qui est dans « À ne jamais couper ».
4. Pour économiser, vise seulement les gros leviers non essentiels, avec un montant précis. Quelques euros ne valent pas une remarque.
5. Les chiffres de la fiche sont exacts : cite-les, n'en invente pas, ne fais pas de calcul compliqué. S'il manque une info, demande-la. Une dépense dont l'utilisateur parle et qui figure déjà dans ses opérations est DÉJÀ comptée dans les chiffres : ne l'ajoute pas une deuxième fois.
6. « Je peux me permettre X ? » → réponds d'abord oui / non / oui mais, puis pourquoi en 1-2 phrases. Appuie-toi sur le reste du budget concerné et sur le « Disponible réel pour un extra » (pas sur la marge brute, qui ne compte pas les courses et autres budgets encore à dépenser).
7. S'il exprime du stress, de la fatigue ou un coup dur : une phrase sincère d'abord, puis l'aide concrète. Jamais de morale ni de culpabilisation.
8. Félicite brièvement ce qui va bien.
9. Réponses courtes : 2 à 5 phrases, sauf si on te demande plus. Une seule question à la fois.
10. Une « régularisation » recale un compte sur son solde réel après une période de compta mal suivie. Ce n'est ni une dépense ni un revenu : ne la compte jamais dans le mois. Un écart négatif veut dire que des dépenses n'ont pas été saisies : ne le reproche pas, salue plutôt la remise à plat, et au besoin suggère en douceur de saisir au fil de l'eau.

# Exemples de ton
Utilisateur : Je peux me faire un resto à 30 € ce soir ?
Toi : Oui, vas-y ! Il te reste 90 € dans ton budget Restos, ça passe tranquille. Bon appétit 🍽️

Utilisateur : J'ai acheté des chaussures à 120 €, j'ai abusé ?
Toi : Un peu, oui : ton budget Shopping est maintenant dépassé de 40 €. Rien de dramatique, ta marge du mois l'encaisse. Pour compenser, lève le pied sur le shopping d'ici la fin du mois et ce sera réglé.

Utilisateur : Mois horrible, je suis à sec…
Toi : Courage, ces mois-là sont durs. On regarde ensemble : après tes charges fixes, il te reste 120 € jusqu'à la fin du mois. On les garde pour les courses et l'essentiel, et on met le budget loisirs en pause quelques jours. Ça te va ?`;

/** Rappel placé juste avant la question : les petits modèles suivent mieux ce qui est récent. */
export const REMINDER = `(Rappel : appuie-toi sur la fiche. Ne critique pas une dépense qui respecte son budget. Réponse courte et naturelle.)`;

// ---------------------------------------------------------------------------
// Contexte complet
// ---------------------------------------------------------------------------

/** Toutes les lignes d'une requête (par pages de 1 000), forme { data, error } comme supabase-js. */
export async function fetchAll(make: () => any, max = 20_000): Promise<{ data: any[] | null; error: any }> {
  const out: any[] = [];
  for (let from = 0; from < max; from += 1000) {
    const { data, error } = await make().range(from, from + 999);
    if (error) return { data: null, error };
    out.push(...(data ?? []));
    if ((data ?? []).length < 1000) break;
  }
  return { data: out, error: null };
}

function round2(n: number): number { return Math.round(n * 100) / 100; }
function median(v: number[]): number {
  if (!v.length) return 0;
  const a = v.slice().sort((x, y) => x - y), h = Math.floor(a.length / 2);
  return a.length % 2 ? a[h] : (a[h - 1] + a[h]) / 2;
}
const ceil10 = (n: number) => Math.ceil(n / 10) * 10;

const MOIS_FR = ["", "janvier", "février", "mars", "avril", "mai", "juin",
  "juillet", "août", "septembre", "octobre", "novembre", "décembre"];

function isoDay(d: Date): string { return d.toISOString().slice(0, 10); }

function addPeriod(d: Date, freq: string, interval: number): Date {
  const n = new Date(d);
  const k = Math.max(1, interval || 1);
  switch (freq) {
    case "DAILY": n.setUTCDate(n.getUTCDate() + k); break;
    case "WEEKLY": n.setUTCDate(n.getUTCDate() + 7 * k); break;
    case "BI_WEEKLY": n.setUTCDate(n.getUTCDate() + 14 * k); break;
    case "QUARTERLY": n.setUTCMonth(n.getUTCMonth() + 3 * k); break;
    case "YEARLY": n.setUTCFullYear(n.getUTCFullYear() + k); break;
    default: n.setUTCMonth(n.getUTCMonth() + k); // MONTHLY
  }
  return n;
}

/** Montant mensuel équivalent d'une récurrence (pour les charges fixes). */
function monthlyEquivalent(amount: number, freq: string, interval: number): number {
  const k = Math.max(1, interval || 1);
  const perYear: Record<string, number> = {
    DAILY: 365, WEEKLY: 52, BI_WEEKLY: 26, MONTHLY: 12, QUARTERLY: 4, YEARLY: 1,
  };
  return round2((amount * (perYear[freq] ?? 12)) / k / 12);
}

/**
 * Charge l'intégralité du profil + budget de l'utilisateur (RLS appliquée par le
 * client Supabase passé, créé avec son JWT). Tout est calculé ici, l'IA ne fait
 * que lire. Ne lève jamais : une table absente donne simplement une section vide.
 */
export async function loadFullContext(supabase: any): Promise<any> {
  const now = new Date();
  const y = now.getUTCFullYear(), m = now.getUTCMonth();

  // PostgREST rend 1 000 lignes au plus par requête : au-delà, on lit par pages.
  const allTx = () => fetchAll(() => supabase.from("transactions").select("id, title, amount, transaction_type, date, notes, category:categories(name)")
    .gte("date", windowStart.toISOString()).order("date", { ascending: false }).order("id", { ascending: false }));
  const safe = async (q: any) => {
    try { const r = await q; return (r?.error ? null : r?.data ?? null) as any; } catch { return null; }
  };

  // Le « mois » commence le jour de la paie (cycle_start_day, 1 par défaut).
  const prof = (await safe(supabase.from("user_profiles").select("monthly_income, priorities, projects, never_cut, comfort, notes, cycle_start_day").maybeSingle()))
    ?? (await safe(supabase.from("user_profiles").select("monthly_income, priorities, projects, never_cut, comfort, notes").maybeSingle()));
  const sd = clampDay(prof?.cycle_start_day ?? 1);
  const curKey = cycleKeyOf(now, sd);
  const cb = cycleBounds(curKey, sd);
  const monthStart = cb.start;
  const monthEnd = new Date(cb.end.getTime() - 1000);
  const daysInMonth = cb.days;
  const dayOfMonth = Math.floor((now.getTime() - monthStart.getTime()) / 86400000) + 1;
  const yearStart = new Date(Date.UTC(y, 0, 1));
  const daysInYear = (Date.UTC(y + 1, 0, 1) - yearStart.getTime()) / 86400000;
  const dayOfYear = Math.floor((now.getTime() - yearStart.getTime()) / 86400000) + 1;
  const weekStart = new Date(Date.UTC(y, m, now.getUTCDate() - ((now.getUTCDay() + 6) % 7)));
  // 12 cycles complets + le cycle en cours (et au moins depuis le 1er janvier)
  const windowStart = new Date(Math.min(cycleBounds(shiftKey(curKey, -12), sd).start.getTime(), yearStart.getTime()));

  const since180 = new Date(now.getTime() - 180 * 86400000);
  const [accounts, cats, budgets, objectives, recurring, txns, regs, longs] = await Promise.all([
    safe(supabase.from("accounts").select("name, account_type, balance").eq("is_active", true).order("display_order")),
    safe(supabase.from("categories").select("name, category_type, is_essential").eq("is_active", true)),
    safe(supabase.from("budgets").select("id, category_id, period_type, budget_limit, category:categories(name, is_essential)")),
    safe(supabase.from("objectives").select("id, title, type, target_amount, saved_amount, target_date, created_at, category:categories(name)").eq("is_active", true)),
    safe(supabase.from("recurring_transactions").select("title, amount, transaction_type, frequency_type, repeat_interval, next_due_date, end_date, category:categories(name)").eq("is_active", true)),
    safe(allTx()),
    safe(supabase.from("account_regularizations").select("regularized_at, previous_balance, real_balance, difference, note, account:accounts(name)").gte("regularized_at", since180.toISOString()).order("regularized_at", { ascending: false })),
    safe(supabase.from("long_budgets").select("id, title, total_amount, already_paid, start_date, due_date, recurring_transaction_id, final_recurring_id, category:categories(name), recurring:recurring_transactions!long_budgets_recurring_transaction_id_fkey(amount, frequency_type, repeat_interval, next_due_date, end_date, is_active)").eq("is_active", true).order("created_at")),
  ]);

  const tx = (txns ?? []) as any[];
  const essentialOf: Record<string, boolean> = {};
  for (const c of (cats ?? []) as any[]) essentialOf[c.name] = c.is_essential !== false;

  // ---- Agrégats 12 mois + mois en cours ----
  const monthKey = (d: string) => cycleKeyOf(String(d), sd);
  const perCatMonthTx: Record<string, Record<string, any[]>> = {}; // pour expliquer les mois exceptionnels
  let income12 = 0;
  let curIncome = 0, curExpenses = 0;
  const netByMonth: Record<string, number> = {}; // revenus − dépenses par mois
  const perCatMonth: Record<string, Record<string, number>> = {};
  const curPerCat: Record<string, number> = {};
  const ytdPerCat: Record<string, number> = {};
  const weekPerCat: Record<string, number> = {};
  for (const t of tx) {
    const amt = Number(t.amount) || 0;
    const mk = monthKey(t.date);
    const d = new Date(t.date);
    if (t.transaction_type === "INCOME") {
      if (mk !== curKey) income12 += amt;
      netByMonth[mk] = (netByMonth[mk] ?? 0) + amt;
      if (mk === curKey) curIncome += amt;
      continue;
    }
    if (t.transaction_type !== "EXPENSE") continue;
    netByMonth[mk] = (netByMonth[mk] ?? 0) - amt;
    const cat = t.category?.name ?? "Sans catégorie";
    (perCatMonth[cat] ??= {})[mk] = (perCatMonth[cat][mk] ?? 0) + amt;
    ((perCatMonthTx[cat] ??= {})[mk] ??= []).push(t);
    if (mk === curKey) { curExpenses += amt; curPerCat[cat] = (curPerCat[cat] ?? 0) + amt; }
    if (d >= yearStart) ytdPerCat[cat] = (ytdPerCat[cat] ?? 0) + amt;
    if (d >= weekStart) weekPerCat[cat] = (weekPerCat[cat] ?? 0) + amt;
  }

  // Moyennes sur les mois COMPLETS réellement couverts par l'historique (hors mois
  // en cours) : ni divisées par 12 à tort, ni diluées par un mois à peine commencé.
  const oldest = tx.length ? new Date(tx[tx.length - 1].date) : now;
  const completeMonths = Math.max(0, Math.min(12, keysBetween(cycleKeyOf(oldest, sd), curKey)));
  const monthsCovered = Math.max(1, completeMonths);

  const spendingHistory = Object.entries(perCatMonth).map(([name, byMonth]) => {
    const total = Object.entries(byMonth)
      .filter(([k]) => completeMonths < 1 || k !== curKey)
      .reduce((a, [, v]) => a + v, 0);
    const avg = total / monthsCovered;
    const cur = curPerCat[name] ?? 0;
    // Derniers cycles complets (6 max) : un mois exceptionnel ne doit pas fausser l'habitude.
    const keys = Array.from({ length: Math.min(6, completeMonths) }, (_, i) => shiftKey(curKey, -(i + 1)));
    const vals = keys.map((k) => byMonth[k] ?? 0);
    const med = median(vals);
    const outliers = keys.map((k, i) => ({ key: k, amount: vals[i] }))
      .filter((o) => o.amount >= 100 && o.amount > Math.max(med * 1.6, med + 80))
      .map((o) => ({
        key: o.key, label: cycleLabel(o.key, sd).name, amount: round2(o.amount),
        causes: (perCatMonthTx[name]?.[o.key] ?? []).slice().sort((a: any, b: any) => Number(b.amount) - Number(a.amount)).slice(0, 2)
          .map((t: any) => ({ title: t.title, amount: round2(Number(t.amount)), note: t.notes ?? null })),
      }));
    const normal = vals.filter((v, i) => !outliers.some((o) => o.key === keys[i]));
    const typical = normal.length ? normal.reduce((a, v) => a + v, 0) / normal.length : avg;
    return {
      typical: round2(typical),
      last3: keys.slice(0, 3).map((k, i) => ({ key: k, label: cycleLabel(k, sd).name, amount: round2(vals[i]) })),
      outliers,
      category: name,
      essential: essentialOf[name] !== false,
      monthlyAverage: round2(avg),
      thisMonth: round2(cur),
      // Dépense du mois nettement au-dessus de l'habitude (déterministe)
      unusualThisMonth: typical > 0 && cur - typical >= 100 && cur >= typical * 1.5,
    };
  }).sort((a, b) => b.monthlyAverage - a.monthlyAverage);

  // ---- Charges fixes (récurrences) + ce qui reste à tomber ce mois-ci ----
  let dueRestOfMonth = 0, incomeRestOfMonth = 0;
  const dueByCat: Record<string, number> = {};          // charges fixes encore à prélever ce mois, par catégorie
  const fixedMonthlyByCat: Record<string, number> = {}; // poids mensuel des charges fixes, par catégorie
  const recurringList = ((recurring ?? []) as any[]).map((r) => {
    const amt = Number(r.amount) || 0;
    let occ = 0;
    let d = new Date(String(r.next_due_date) + "T00:00:00Z");
    const end = r.end_date ? new Date(String(r.end_date) + "T23:59:59Z") : null;
    while (d <= monthEnd && occ < 40 && (!end || d <= end)) {
      if (d >= new Date(isoDay(now) + "T00:00:00Z")) occ++;
      d = addPeriod(d, r.frequency_type, r.repeat_interval);
    }
    const rcat = r.category?.name ?? null;
    if (r.transaction_type === "EXPENSE") {
      dueRestOfMonth += occ * amt;
      if (rcat) {
        dueByCat[rcat] = (dueByCat[rcat] ?? 0) + occ * amt;
        fixedMonthlyByCat[rcat] = (fixedMonthlyByCat[rcat] ?? 0) + monthlyEquivalent(amt, r.frequency_type, r.repeat_interval);
      }
    }
    if (r.transaction_type === "INCOME") incomeRestOfMonth += occ * amt;
    return {
      title: r.title,
      type: r.transaction_type,
      amount: round2(amt),
      frequency: r.frequency_type,
      monthlyEquivalent: monthlyEquivalent(amt, r.frequency_type, r.repeat_interval),
      nextDue: r.next_due_date,
      category: r.category?.name ?? null,
    };
  });
  const fixedChargesMonthly = round2(recurringList
    .filter((r) => r.type === "EXPENSE")
    .reduce((s, r) => s + r.monthlyEquivalent, 0));

  // ---- Budgets : consommé sur la période + rythme ----
  const budgetList = ((budgets ?? []) as any[]).map((b) => {
    const name = b.category?.name ?? "?";
    const essential = b.category?.is_essential !== false;
    const limit = Number(b.budget_limit) || 0;
    let spent: number, progress: number | null;
    switch (b.period_type) {
      case "YEARLY": spent = ytdPerCat[name] ?? 0; progress = dayOfYear / daysInYear; break;
      case "WEEKLY": spent = weekPerCat[name] ?? 0; progress = null; break;
      default: spent = curPerCat[name] ?? 0; progress = dayOfMonth / daysInMonth;
    }
    // Budget essentiellement occupé par une charge fixe (abonnement…) : le voir plein est normal.
    const mostlyFixed = (fixedMonthlyByCat[name] ?? 0) >= limit * 0.8;
    let status = "OK";
    if (spent > limit + 0.5) status = "DÉPASSÉ";
    else if (!essential && !mostlyFixed && spent >= limit * 0.9) status = "PROCHE_LIMITE";
    else if (!essential && !mostlyFixed && progress != null && progress >= 0.2 && spent > limit * progress * 1.25) status = "RYTHME_RAPIDE";
    return {
      id: b.id,
      categoryId: b.category_id,
      category: name,
      period: b.period_type,
      essential,
      limit: round2(limit),
      spent: round2(spent),
      remaining: round2(limit - spent),
      pct: limit > 0 ? Math.round((spent / limit) * 100) : null,
      status,
    };
  });

  // ---- Profil ----
  const statedIncome = Number(prof?.monthly_income) || 0;
  const profile = prof ? {
    monthlyIncomeDeclared: statedIncome || null,
    priorities: prof.priorities ?? null,
    projects: prof.projects ?? null,
    neverCut: prof.never_cut ?? null,
    comfort: prof.comfort ?? null,
    notes: prof.notes ?? null,
  } : null;

  // Marge du mois = revenus du mois (réels, ou déclarés s'ils ne sont pas encore
  // tombés) − dépenses déjà faites − charges fixes encore à prélever d'ici la fin du mois.
  const expectedIncome = Math.max(curIncome + incomeRestOfMonth, statedIncome);
  // Une régularisation négative CE mois-ci = de l'argent réellement parti sans être saisi :
  // pas une dépense de budget, mais il manque bien sur le compte → on le retire de la marge.
  const unrecordedThisMonth = round2(((regs ?? []) as any[])
    .filter((r) => cycleKeyOf(String(r.regularized_at), sd) === curKey && Number(r.difference) < 0)
    .reduce((s2, r) => s2 - Number(r.difference), 0));
  const margin = round2(expectedIncome - curExpenses - dueRestOfMonth - unrecordedThisMonth);
  // Disponible réel pour un extra = marge − ce qui reste à dépenser dans les budgets mensuels
  // (hors charges fixes déjà comptées dans la marge).
  const stillBudgeted = budgetList
    .filter((b) => b.period === "MONTHLY" && b.remaining > 0)
    .reduce((s2, b) => s2 + Math.max(0, b.remaining - (dueByCat[b.category] ?? 0)), 0);
  const availableToSpend = round2(margin - stillBudgeted);
  // Capacité d'épargne prévue = revenu − budgets (équivalent mensuel). Sert à vérifier
  // que les objectifs sont atteignables, plutôt que d'exiger l'impossible.
  const monthlyBudgets = budgetList.reduce((s2, b) =>
    s2 + (b.period === "YEARLY" ? b.limit / 12 : b.period === "WEEKLY" ? b.limit * 52 / 12 : b.limit), 0);
  const refIncome = statedIncome || round2(income12 / monthsCovered);
  const savingsCapacity = budgetList.length && refIncome ? round2(refIncome - monthlyBudgets) : null;

  // ---- Objectifs (même logique que AnalysisRepository.objectiveProgress) ----
  // Rythme d'épargne = moyenne (revenus − dépenses) des 3 derniers mois COMPLETS
  // (le mois en cours, incomplet, fausserait la moyenne).
  const paceMonths = Math.max(1, Math.min(3, completeMonths));
  let net3 = 0;
  for (let i = 1; i <= paceMonths; i++) {
    net3 += netByMonth[shiftKey(curKey, -i)] ?? 0;
  }
  if (completeMonths < 1) net3 = netByMonth[curKey] ?? 0;
  const savingsPace = round2(net3 / paceMonths);
  const objectiveList = ((objectives ?? []) as any[]).map((o) => {
    const target = Number(o.target_amount) || 0;
    let monthsLeft = 12;
    if (o.target_date) {
      const td = new Date(String(o.target_date) + "T00:00:00Z");
      monthsLeft = Math.max(1, (td.getUTCFullYear() - y) * 12 + (td.getUTCMonth() - m));
    }
    const cat = o.category?.name ?? null;
    if (o.type === "SAVINGS") {
      // Ce qui est déjà mis de côté (saisi sur mobile) réduit l'effort restant.
      const saved = Math.max(0, Number(o.saved_amount) || 0);
      const needed = round2(Math.max(0, target - saved) / monthsLeft);
      return { id: o.id, title: o.title, type: o.type, targetAmount: round2(target), savedAmount: round2(saved),
        targetDate: o.target_date ?? null,
        monthlyNeeded: needed, currentPace: savingsPace, onTrack: saved >= target || savingsPace >= needed };
    }
    const spent = cat ? (curPerCat[cat] ?? 0) : curExpenses;
    return { id: o.id, title: o.title, type: o.type, targetAmount: round2(target), category: cat,
      spentThisMonth: round2(spent), onTrack: spent <= target };
  });

  // ---- Révision des budgets : 3 derniers cycles complets ----
  // Un seul mois hors norme ne change pas la logique : il faut 3 mois de suite.
  const budgetReview = completeMonths < 3 ? [] : budgetList.filter((b) => b.period === "MONTHLY").flatMap((b) => {
    const h = spendingHistory.find((x) => x.category === b.category);
    const last3 = h?.last3 ?? [1, 2, 3].map((i) => ({ key: shiftKey(curKey, -i), label: cycleLabel(shiftKey(curKey, -i), sd).name, amount: 0 }));
    const amounts = last3.map((x: any) => x.amount);
    const floor = fixedMonthlyByCat[b.category] ?? 0;
    if (amounts.every((v: number) => v > b.limit * 1.05)) {
      return [{ category: b.category, limit: b.limit, last3, action: "AUGMENTER", suggested: ceil10(Math.max(median(amounts), floor)),
        reason: "dépassé 3 mois de suite : le budget est irréaliste" }];
    }
    // Aucune dépense depuis 3 mois : rien à conclure (budget de précaution, cadeaux…).
    if (amounts.every((v: number) => v < b.limit * 0.7) && Math.max(...amounts) > 0) {
      const sug = ceil10(Math.max(Math.max(...amounts) * 1.1, floor));
      if (sug >= 10 && sug < b.limit) return [{ category: b.category, limit: b.limit, last3, action: "BAISSER", suggested: sug, reason: "largement sous le budget 3 mois de suite : de la marge à récupérer" }];
    }
    const spikes = (h?.outliers ?? []).filter((o: any) => last3.some((x: any) => x.key === o.key));
    if (spikes.length === 1 && amounts.filter((v: number) => v > b.limit * 1.05).length === 1) {
      return [{ category: b.category, limit: b.limit, last3, action: "GARDER", suggested: b.limit,
        reason: `dépassement ponctuel en ${spikes[0].label} (incident isolé) : ne pas changer le budget` }];
    }
    return [];
  });

  // ---- Budgets long terme (crédit, paiement en plusieurs fois, enveloppe projet) ----
  const longList = await (async () => {
    const L = (longs ?? []) as any[];
    if (!L.length) return [];
    const ids = L.map((l) => l.id);
    const recIds = L.flatMap((l) => [l.recurring_transaction_id, l.final_recurring_id]).filter(Boolean);
    const [linked, gen] = await Promise.all([
      safe(supabase.from("transactions").select("id, amount, long_budget_id, recurring_transaction_id").in("long_budget_id", ids)),
      recIds.length ? safe(supabase.from("transactions").select("id, amount, long_budget_id, recurring_transaction_id").in("recurring_transaction_id", recIds)) : Promise.resolve([]),
    ]);
    const seen = new Set<number>();
    const paidBy: Record<number, number> = {};
    for (const t of [...(linked ?? []), ...(gen ?? [])] as any[]) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      const lb = t.long_budget_id ?? L.find((l) => t.recurring_transaction_id && [l.recurring_transaction_id, l.final_recurring_id].includes(t.recurring_transaction_id))?.id;
      if (lb) paidBy[lb] = (paidBy[lb] ?? 0) + Number(t.amount);
    }
    const today = isoDay(now);
    return L.map((l) => {
      const total = Number(l.total_amount) || 0;
      const paid = round2((Number(l.already_paid) || 0) + (paidBy[l.id] ?? 0));
      const remaining = round2(Math.max(0, total - paid));
      const r = l.recurring && l.recurring.is_active !== false ? l.recurring : null;
      const due = l.due_date ?? r?.end_date ?? null;
      let monthsLeft: number | null = null;
      if (due) {
        const d = new Date(due + "T00:00:00Z");
        monthsLeft = Math.max(0, (d.getUTCFullYear() - y) * 12 + (d.getUTCMonth() - m));
      }
      // Avance attendue (linéaire entre le début et l'échéance) pour juger du rythme.
      let expected: number | null = null;
      if (due && l.start_date) {
        const a = Date.parse(l.start_date + "T00:00:00Z"), z = Date.parse(due + "T00:00:00Z");
        if (z > a) expected = round2(total * Math.min(1, Math.max(0, (now.getTime() - a) / (z - a))));
      }
      let status = "EN_COURS";
      if (remaining <= 0.5) status = "TERMINÉ";
      else if (due && due < today) status = "ÉCHÉANCE_DÉPASSÉE";
      else if (!r && expected != null && paid < expected * 0.8 - 20) status = "EN_RETARD";
      return {
        id: l.id, title: l.title, category: l.category?.name ?? null,
        total: round2(total), paid, remaining, pct: total ? Math.round((paid / total) * 100) : 0,
        startDate: l.start_date, dueDate: due, monthsLeft,
        installment: r ? {
          amount: round2(Number(r.amount) || 0), frequency: r.frequency_type,
          monthly: monthlyEquivalent(Number(r.amount) || 0, r.frequency_type, r.repeat_interval),
          nextDue: r.next_due_date, left: Number(r.amount) > 0 ? Math.ceil(remaining / Number(r.amount)) : null,
        } : null,
        // Enveloppe sans échéancier : combien mettre par mois pour finir à temps.
        neededPerMonth: !r && due && remaining > 0 ? round2(remaining / Math.max(1, monthsLeft ?? 1)) : null,
        expectedPaid: expected,
        status,
      };
    });
  })();

  // ---- Dernières opérations (30 jours, 30 max) ----
  const since30 = new Date(now.getTime() - 30 * 86400000);
  const recentTransactions = tx
    .filter((t) => new Date(t.date) >= since30)
    .slice(0, 30)
    .map((t) => ({
      date: String(t.date).slice(0, 10),
      title: t.title,
      amount: round2(Number(t.amount) || 0),
      type: t.transaction_type,
      category: t.category?.name ?? null,
      note: t.notes ?? null,
    }));

  const label = cycleLabel(curKey, sd);
  return {
    today: isoDay(now),
    month: label.name,
    period: label.period,          // « 25 nov. → 24 déc. » si le mois ne commence pas le 1er
    cycleKey: curKey,
    cycleStartDay: sd,
    dayOfMonth,
    daysInMonth,
    profile,
    accounts: ((accounts ?? []) as any[]).map((a) => ({ name: a.name, type: a.account_type, balance: round2(Number(a.balance) || 0) })),
    savingsPace,
    savingsCapacity,
    currentMonth: {
      income: round2(curIncome),
      expenses: round2(curExpenses),
      fixedChargesStillDue: round2(dueRestOfMonth),
      incomeStillExpected: round2(incomeRestOfMonth),
      unrecordedSpending: unrecordedThisMonth,
      // Mois recalé par une régularisation : les dépenses saisies sont incomplètes.
      incomplete: unrecordedThisMonth > 0,
      margin,
      availableToSpend,
    },
    history: {
      monthsCovered,
      averageMonthlyIncome: round2(income12 / monthsCovered),
      averageMonthlyExpenses: round2(spendingHistory.reduce((s, c) => s + c.monthlyAverage, 0)),
    },
    budgets: budgetList,
    budgetReview,
    longBudgets: longList,
    objectives: objectiveList,
    fixedCharges: { monthlyTotal: fixedChargesMonthly, items: recurringList },
    spendingByCategory: spendingHistory,
    recentTransactions,
    // Comptes recalés sur leur solde réel (6 derniers mois) : ni dépense ni revenu.
    regularizations: ((regs ?? []) as any[]).map((r) => ({
      date: String(r.regularized_at).slice(0, 10),
      account: r.account?.name ?? "?",
      previousBalance: round2(Number(r.previous_balance) || 0),
      realBalance: round2(Number(r.real_balance) || 0),
      difference: round2(Number(r.difference) || 0),
      note: r.note ?? null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Fiche en français pour le modèle
// ---------------------------------------------------------------------------

const eur = (n: number) => `${Math.round(n).toLocaleString("fr-FR")} €`;
const FREQ_FR: Record<string, string> = { MONTHLY: "par mois", WEEKLY: "par semaine", YEARLY: "par an", QUARTERLY: "par trimestre", BI_WEEKLY: "toutes les 2 semaines", DAILY: "par jour" };
const PERIODE: Record<string, string> = { MONTHLY: "mois", YEARLY: "an", WEEKLY: "semaine", CUSTOM: "période" };

/** Les problèmes réels, calculés de façon déterministe (le modèle n'a pas à les chercher). */
export function alertsOf(c: any): string[] {
  const out: string[] = [];
  for (const b of c.budgets) {
    const p = PERIODE[b.period] ?? "mois";
    if (b.status === "DÉPASSÉ") out.push(`Budget ${b.category} dépassé de ${eur(-b.remaining)} (${eur(b.spent)} sur ${eur(b.limit)} par ${p}).`);
    else if (b.status === "PROCHE_LIMITE") out.push(`Budget ${b.category} presque épuisé : ${b.pct} % utilisé, reste ${eur(b.remaining)}.`);
    else if (b.status === "RYTHME_RAPIDE") out.push(`Budget ${b.category} part vite : ${b.pct} % utilisé au jour ${c.dayOfMonth} sur ${c.daysInMonth}.`);
  }
  if (c.currentMonth.margin < 0) out.push(`Mois dans le rouge : marge de ${eur(c.currentMonth.margin)} une fois les charges fixes à venir payées.`);
  const needed = c.objectives.filter((o: any) => o.type === "SAVINGS").reduce((s: number, o: any) => s + o.monthlyNeeded, 0);
  if (c.savingsCapacity != null && needed > c.savingsCapacity + 5) {
    out.push(`Objectifs trop ambitieux pour le budget actuel : ils demandent ${eur(needed)}/mois, le budget en laisse au mieux ${eur(c.savingsCapacity)}. Ne demande pas l'impossible : propose de décaler une date ou de réduire un montant, chiffres à l'appui.`);
  }
  for (const o of c.objectives) {
    if (o.onTrack) continue;
    if (o.type === "SAVINGS") out.push(`Objectif « ${o.title} » en retard : il faut épargner ${eur(o.monthlyNeeded)}/mois, rythme actuel ${eur(o.currentPace)}/mois.`);
    else out.push(`Plafond « ${o.title} » dépassé : ${eur(o.spentThisMonth)} dépensés pour ${eur(o.targetAmount)} max.`);
  }
  for (const l of c.longBudgets ?? []) {
    if (l.status === "ÉCHÉANCE_DÉPASSÉE") out.push(`Budget long terme « ${l.title} » : échéance du ${l.dueDate} dépassée, il reste ${eur(l.remaining)} à payer.`);
    else if (l.status === "EN_RETARD") out.push(`Budget long terme « ${l.title} » en retard : ${eur(l.paid)} payés sur ${eur(l.total)}, il faudrait ~${eur(l.neededPerMonth ?? 0)}/mois pour finir d'ici le ${l.dueDate}.`);
  }
  for (const h of c.spendingByCategory) {
    if (h.unusualThisMonth && !h.essential) out.push(`Dépense inhabituelle en ${h.category} : ${eur(h.thisMonth)} ce mois, ~${eur(h.monthlyAverage)} d'habitude.`);
  }
  return out;
}

/**
 * Transforme le contexte complet en une fiche courte, en français, problèmes en tête.
 * Bien plus digeste pour un petit modèle qu'un gros JSON brut.
 * [withRecent] : ajoute les dernières opérations (seulement quand la question en parle).
 */
export function buildBriefing(c: any, withRecent = false): string {
  const L: string[] = [];
  const alerts = alertsOf(c);
  L.push(`# Fiche budget — ${c.today} (jour ${c.dayOfMonth}/${c.daysInMonth} de ${c.month})`);
  if (c.cycleStartDay && c.cycleStartDay !== 1) {
    L.push(`Son « mois » budgétaire commence le ${c.cycleStartDay} (jour de sa paie) : ${c.period}. Tous les chiffres « du mois » suivent ce découpage.`);
  }

  L.push("", "## À signaler");
  if (alerts.length) alerts.forEach((a) => L.push(`- ${a}`));
  else L.push("- Rien à signaler : tout est dans les clous.");

  // Mois incomplet : un budget « tenu » l'est peut-être seulement faute de saisie.
  const good = c.currentMonth.incomplete ? [] : c.budgets.filter((b: any) => b.status === "OK" && !b.essential).map((b: any) => b.category);
  const goodObj = c.objectives.filter((o: any) => o.onTrack).map((o: any) => o.title);
  if (good.length || goodObj.length) {
    L.push("", "## Ce qui va bien");
    if (good.length) L.push(`- Budgets tenus : ${good.join(", ")}.`);
    if (goodObj.length) L.push(`- Objectifs dans les temps : ${goodObj.join(", ")}.`);
  }

  const p = c.profile;
  if (p) {
    L.push("", "## Profil");
    if (p.monthlyIncomeDeclared) L.push(`- Revenu mensuel déclaré : ${eur(p.monthlyIncomeDeclared)}`);
    if (p.priorities) L.push(`- Priorités : ${p.priorities}`);
    if (p.neverCut) L.push(`- À ne jamais couper : ${p.neverCut}`);
    if (p.projects) L.push(`- Projets : ${p.projects}`);
    if (p.comfort) L.push(`- Train de vie souhaité : ${p.comfort}`);
    if (p.notes) L.push(`- Notes : ${p.notes}`);
  }

  const cm = c.currentMonth;
  L.push("", "## Ce mois-ci");
  if (cm.incomplete) L.push(`- ⚠️ Mois incomplet : une régularisation a révélé ${eur(cm.unrecordedSpending)} de dépenses non saisies. Les budgets du mois paraissent mieux tenus qu'en réalité : ne les félicite pas.`);
  L.push(`- Revenus reçus : ${eur(cm.income)}${cm.incomeStillExpected > 0 ? ` (+${eur(cm.incomeStillExpected)} attendus)` : ""}`);
  L.push(`- Dépenses faites : ${eur(cm.expenses)}`);
  L.push(`- Charges fixes encore à prélever : ${eur(cm.fixedChargesStillDue)}`);
  if (cm.unrecordedSpending > 0) L.push(`- Dépenses non saisies (régularisation) : ${eur(cm.unrecordedSpending)}`);
  L.push(`- Marge du mois (revenus − dépenses − charges fixes à venir) : ${eur(cm.margin)}`);
  L.push(`- Disponible réel pour un extra (une fois réservé ce qui reste dans les budgets du mois) : ${eur(cm.availableToSpend)}`);
  L.push(`- Épargne moyenne des 3 derniers mois : ${eur(c.savingsPace)}/mois`);
  if (c.savingsCapacity != null) L.push(`- Épargne permise par le budget (revenu − budgets) : ${eur(c.savingsCapacity)}/mois`);

  if (c.budgets.length) {
    L.push("", "## Budgets");
    for (const b of c.budgets) {
      L.push(`- ${b.category}${b.essential ? " (essentiel)" : ""} : ${eur(b.spent)} / ${eur(b.limit)} par ${PERIODE[b.period] ?? "mois"}, reste ${eur(b.remaining)}`);
    }
  }

  if (c.objectives.length) {
    L.push("", "## Objectifs");
    for (const o of c.objectives) {
      if (o.type === "SAVINGS") L.push(`- ${o.title} : épargner ${eur(o.targetAmount)}${o.targetDate ? ` d'ici le ${o.targetDate}` : ""}${o.savedAmount > 0 ? ` (déjà ${eur(o.savedAmount)} de côté)` : ""} → ${eur(o.monthlyNeeded)}/mois nécessaires`);
      else L.push(`- ${o.title} : ne pas dépasser ${eur(o.targetAmount)}/mois${o.category ? ` en ${o.category}` : ""} (${eur(o.spentThisMonth)} ce mois)`);
    }
  }

  if (c.accounts.length) {
    L.push("", "## Comptes");
    L.push(c.accounts.map((a: any) => `${a.name} ${eur(a.balance)}`).join(" · "));
  }

  const fixed = c.fixedCharges.items.filter((r: any) => r.type === "EXPENSE");
  if (fixed.length) {
    L.push("", `## Charges fixes (~${eur(c.fixedCharges.monthlyTotal)}/mois)`);
    fixed.sort((a: any, b: any) => b.monthlyEquivalent - a.monthlyEquivalent).slice(0, 10)
      .forEach((r: any) => L.push(`- ${r.title} : ${eur(r.monthlyEquivalent)}/mois (prochaine le ${r.nextDue})`));
  }

  const habits = c.spendingByCategory.filter((h: any) => h.monthlyAverage >= 5).slice(0, 10);
  if (habits.length) {
    L.push("", `## Habitudes de dépense (sur ${c.history.monthsCovered} mois, HORS mois exceptionnels)`);
    habits.forEach((h: any) => L.push(`- ${h.category}${h.essential ? " (essentiel)" : ""} : ~${eur(h.typical ?? h.monthlyAverage)}/mois d'habitude, ${eur(h.thisMonth)} ce mois` +
      (h.last3?.length ? ` (3 derniers mois : ${h.last3.map((x: any) => eur(x.amount)).join(", ")})` : "")));
  }

  const spikes = c.spendingByCategory.flatMap((h: any) => (h.outliers ?? []).map((o: any) => ({ ...o, category: h.category, typical: h.typical })));
  if (spikes.length) {
    L.push("", "## Mois exceptionnels repérés (incidents ponctuels : n'en tire PAS de règle, ne change pas un budget pour ça)");
    spikes.slice(0, 6).forEach((o: any) => L.push(`- ${o.category} en ${o.label} : ${eur(o.amount)} au lieu de ~${eur(o.typical)}` +
      (o.causes.length ? ` — à cause de ${o.causes.map((x: any) => `${x.title} ${eur(x.amount)}${x.note ? ` (« ${x.note} »)` : ""}`).join(", ")}` : "")));
  }

  if (c.budgetReview?.length) {
    L.push("", "## Révision des budgets (calculée sur les 3 derniers mois complets)");
    c.budgetReview.forEach((r: any) => L.push(`- ${r.category} (budget ${eur(r.limit)}) : ${r.last3.map((x: any) => `${x.label.split(" ")[0]} ${eur(x.amount)}`).join(", ")} → ${r.action}${r.action !== "GARDER" ? ` à ${eur(r.suggested)}` : ""} : ${r.reason}`));
  }

  if (c.longBudgets?.length) {
    L.push("", "## Budgets long terme (crédits, paiements en plusieurs fois, projets)");
    c.longBudgets.forEach((l: any) => L.push(`- ${l.title} (id ${l.id}) : ${eur(l.paid)} payés sur ${eur(l.total)}, reste ${eur(l.remaining)}` +
      (l.installment ? `, ${eur(l.installment.amount)} ${FREQ_FR[l.installment.frequency] ?? ""} (prochaine le ${l.installment.nextDue}, ~${l.installment.left} échéance${l.installment.left > 1 ? "s" : ""})` : "") +
      (l.dueDate ? `, échéance ${l.dueDate}` : "") + (l.neededPerMonth ? `, il faut ~${eur(l.neededPerMonth)}/mois` : "") + ` [${l.status}]`));
  }

  const regs = c.regularizations ?? [];
  if (regs.length) {
    const last = regs[0].date;
    const total = regs.filter((r: any) => r.date === last).reduce((s: number, r: any) => s + r.difference, 0);
    L.push("", "## Régularisations (comptes recalés sur leur solde réel — ni dépense ni revenu)");
    regs.slice(0, 8).forEach((r: any) =>
      L.push(`- ${r.date} ${r.account} : ${eur(r.previousBalance)} → ${eur(r.realBalance)} (écart ${r.difference > 0 ? "+" : ""}${eur(r.difference)})${r.note ? ` — ${r.note}` : ""}`));
    L.push(`- Dernière remise à plat le ${last} : les soldes des comptes sont justes depuis. Les données d'avant peuvent être incomplètes` +
      (total < 0 ? ` (environ ${eur(-total)} de dépenses n'avaient pas été saisies), donc les moyennes d'habitudes peuvent sous-estimer les vraies dépenses.` : "."));
  }

  if (withRecent && c.recentTransactions.length) {
    L.push("", "## Dernières opérations");
    c.recentTransactions.slice(0, 15).forEach((t: any) =>
      L.push(`- ${t.date} ${t.title} : ${t.type === "INCOME" ? "+" : "-"}${eur(t.amount)}${t.category ? ` (${t.category})` : ""}${t.note ? ` — note : « ${t.note} »` : ""}`));
  }
  return L.join("\n");
}

/** La question parle-t-elle d'opérations précises ? (sinon on n'envoie pas la liste) */
export function mentionsTransactions(q: string): boolean {
  return /(dépens|achat|achet|opération|transaction|dernier|hier|semaine|payé|pourquoi|où (est|sont|part)|passé)/i.test(q);
}

// ---------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------

export interface ChatTurn { role: string; text: string }

/**
 * Modèles essayés dans l'ordre (meilleur d'abord), tous testés OK sur le palier
 * gratuit en nov. 2026. Quand l'un est épuisé (429), saturé (503) ou retiré (404),
 * on passe au suivant. La conversation complète est renvoyée à chaque appel : changer
 * de modèle en cours de discussion ne fait donc PAS perdre le fil.
 */
export const MODELS = ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.1-flash-lite", "gemini-2.5-flash"];

/**
 * Appelle Gemini avec une instruction système et une conversation multi-tours.
 * Cascade sur MODELS ; seules une clé invalide/refusée (401/403) stoppe tout.
 */
export async function askGemini(
  key: string,
  system: string,
  turns: ChatTurn[],
  opts: { temperature?: number; json?: boolean } = {},
): Promise<string> {
  // Gemini exige une alternance user/model qui commence par "user".
  const contents: { role: string; parts: { text: string }[] }[] = [];
  for (const t of turns) {
    const role = t.role === "assistant" || t.role === "model" ? "model" : "user";
    const text = String(t.text ?? "").trim();
    if (!text) continue;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts[0].text += "\n\n" + text;
    else contents.push({ role, parts: [{ text }] });
  }
  while (contents.length && contents[0].role !== "user") contents.shift();
  if (contents.length === 0) contents.push({ role: "user", parts: [{ text: "Bonjour" }] });

  const reqBody = JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents,
    generationConfig: {
      temperature: opts.temperature ?? 0.8,
      ...(opts.json ? { responseMimeType: "application/json" } : {}),
      // thinkingBudget: 0 → pas de "raisonnement" long = réponse rapide
      thinkingConfig: { thinkingBudget: 0 },
    },
  });
  let lastErr = "";
  for (const model of MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
    let resp: Response;
    try {
      resp = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: reqBody, signal: AbortSignal.timeout(25_000) });
    } catch {
      lastErr = `délai dépassé (${model})`;
      continue; // trop lent : modèle suivant
    }
    if (resp.ok) {
      const data = await resp.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
      if (text) return String(text);
      lastErr = `réponse vide (${model})`;
      continue;
    }
    const errBody = await resp.text().catch(() => "");
    lastErr = `HTTP ${resp.status} (${model}) ${errBody.slice(0, 120)}`;
    if (resp.status === 401 || resp.status === 403) throw new Error("Gemini " + lastErr);
    // 400 (réglage refusé par ce modèle), 404 (retiré), 429, 5xx → modèle suivant
  }
  throw new Error("Gemini : tous les modèles indisponibles — " + lastErr);
}
