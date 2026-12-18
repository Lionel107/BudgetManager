// ============================================================================
// Récap du mois (« Wrapped ») : tous les chiffres sont calculés ICI par le code.
// L'IA (facultative, clé de l'utilisateur) n'écrit qu'UNE phrase de conclusion.
// ============================================================================

// deno-lint-ignore-file no-explicit-any

import { fetchAll, askGemini, PERSONA } from "../_shared/coach.ts";
import { clampDay, cycleBounds, cycleKeyOf, cycleLabel, shiftKey } from "../_shared/cycle.ts";

const MOIS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const JOURS = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
const r2 = (n: number) => Math.round(n * 100) / 100;
const eur = (n: number) => `${Math.round(n).toLocaleString("fr-FR")} €`;

/** [ym] : clé du cycle (« AAAA-MM ») ; null = le cycle budgétaire précédent. */
export async function computeRecap(sb: any, ymIn: string | null, geminiKey = ""): Promise<any> {
  const { data: prof } = await sb.from("user_profiles").select("cycle_start_day").maybeSingle();
  const sd = clampDay(prof?.cycle_start_day ?? 1);
  const ym = ymIn ?? shiftKey(cycleKeyOf(new Date(), sd), -1);
  const cb = cycleBounds(ym, sd), pb = cycleBounds(shiftKey(ym, -1), sd);
  const [y, m] = ym.split("-").map(Number);
  const b = { y, m, start: cb.start, end: cb.end, prev: pb.start, days: cb.days, prevYm: pb.key };
  const [txr, budr, objr] = await Promise.all([
    fetchAll(() => sb.from("transactions").select("id,title,amount,transaction_type,date,category:categories(name,icon_name,is_essential)")
      .in("transaction_type", ["INCOME", "EXPENSE"]).gte("date", b.prev.toISOString()).lt("date", b.end.toISOString()).order("id")),
    sb.from("budgets").select("budget_limit,period_type,category:categories(name)").eq("period_type", "MONTHLY"),
    sb.from("objectives").select("title,target_amount,saved_amount").eq("is_active", true).eq("type", "SAVINGS"),
  ]);
  const all = (txr.data ?? []) as any[];
  const cur = all.filter((t) => cycleKeyOf(String(t.date), sd) === ym);
  const prev = all.filter((t) => cycleKeyOf(String(t.date), sd) === b.prevYm);
  const exp = cur.filter((t) => t.transaction_type === "EXPENSE");
  const income = r2(cur.filter((t) => t.transaction_type === "INCOME").reduce((s, t) => s + Number(t.amount), 0));
  const spent = r2(exp.reduce((s, t) => s + Number(t.amount), 0));
  const monthLabel = `${MOIS[b.m - 1]} ${b.y}`;
  const period = cycleLabel(ym, sd).period;
  if (!exp.length && !income) return { ym, month: monthLabel, empty: true };

  // Par catégorie (ce mois / mois d'avant)
  const perCat = (list: any[]) => {
    const o: Record<string, { amount: number; icon: string | null }> = {};
    for (const t of list) {
      if (t.transaction_type !== "EXPENSE") continue;
      const k = t.category?.name ?? "Sans catégorie";
      (o[k] ??= { amount: 0, icon: t.category?.icon_name ?? null }).amount += Number(t.amount);
    }
    return o;
  };
  const cats = perCat(cur), prevCats = perCat(prev);
  const ranked = Object.entries(cats).map(([name, v]) => ({ name, icon: v.icon, amount: r2(v.amount) })).sort((a, b2) => b2.amount - a.amount);
  const top = ranked[0] ? { ...ranked[0], pct: spent ? Math.round((ranked[0].amount / spent) * 100) : 0 } : null;

  // Plus grosse dépense
  const big = exp.slice().sort((a, b2) => Number(b2.amount) - Number(a.amount))[0];
  const biggest = big ? { title: big.title, amount: r2(Number(big.amount)), date: String(big.date).slice(0, 10), category: big.category?.name ?? null, icon: big.category?.icon_name ?? null } : null;

  // Évolutions vs mois d'avant (seulement si le mois d'avant a des dépenses)
  let drop = null, rise = null;
  if (Object.keys(prevCats).length) {
    const diffs = [...new Set([...Object.keys(cats), ...Object.keys(prevCats)])].map((name) => ({
      name, icon: (cats[name] ?? prevCats[name]).icon,
      before: r2(prevCats[name]?.amount ?? 0), now: r2(cats[name]?.amount ?? 0),
    })).map((d) => ({ ...d, diff: r2(d.now - d.before) }));
    const d1 = diffs.filter((d) => d.diff <= -20).sort((a, b2) => a.diff - b2.diff)[0];
    const d2 = diffs.filter((d) => d.diff >= 20).sort((a, b2) => b2.diff - a.diff)[0];
    drop = d1 ?? null;
    rise = d2 ?? null;
  }
  const prevSpent = r2(prev.filter((t) => t.transaction_type === "EXPENSE").reduce((s, t) => s + Number(t.amount), 0));

  // Petits faits amusants
  const spendDays = new Set(exp.map((t) => String(t.date).slice(0, 10)));
  const elapsed = cycleKeyOf(new Date(), sd) === ym ? Math.floor((Date.now() - b.start.getTime()) / 86400000) + 1 : b.days;
  const noSpendDays = Math.max(0, elapsed - spendDays.size);
  const byWeekday = Array(7).fill(0);
  for (const t of exp) byWeekday[new Date(String(t.date).slice(0, 10) + "T12:00:00Z").getUTCDay()] += Number(t.amount);
  const wd = byWeekday.indexOf(Math.max(...byWeekday));
  const favoriteDay = exp.length >= 5 ? { day: JOURS[wd], amount: r2(byWeekday[wd]) } : null;

  // Budgets tenus sur ce mois-là
  const budgets = ((budr.data ?? []) as any[]).filter((x) => x.category?.name);
  const kept = budgets.filter((x) => (cats[x.category.name]?.amount ?? 0) <= Number(x.budget_limit) + 0.5).length;

  const objectives = ((objr.data ?? []) as any[]).map((o) => ({
    title: o.title, saved: r2(Number(o.saved_amount) || 0), target: r2(Number(o.target_amount) || 0),
  })).filter((o) => o.target > 0).sort((a, b2) => b2.saved / b2.target - a.saved / a.target).slice(0, 2);

  const recap: any = {
    ym, month: monthLabel, monthName: MOIS[b.m - 1], period,
    count: cur.length, income, spent, net: r2(income - spent), prevSpent,
    top, biggest, drop, rise, noSpendDays, favoriteDay,
    budgets: { kept, total: budgets.length }, objectives,
  };
  recap.line = await punchline(recap, geminiKey);
  return recap;
}

/** Phrase de fin : écrite par l'IA si l'utilisateur a sa clé, sinon choisie par le code. */
async function punchline(r: any, key: string): Promise<string> {
  const facts = [
    `Mois : ${r.month}. Dépensé ${eur(r.spent)}, gagné ${eur(r.income)}, solde ${r.net >= 0 ? "+" : "−"}${eur(Math.abs(r.net))}.`,
    r.top ? `Catégorie n°1 : ${r.top.name} (${eur(r.top.amount)}, ${r.top.pct} %).` : "",
    r.biggest ? `Plus grosse dépense : ${r.biggest.title} ${eur(r.biggest.amount)}.` : "",
    r.drop ? `En baisse : ${r.drop.name} (${eur(Math.abs(r.drop.diff))} de moins).` : "",
    r.noSpendDays ? `${r.noSpendDays} jours sans dépense.` : "",
    r.budgets.total ? `Budgets tenus : ${r.budgets.kept}/${r.budgets.total}.` : "",
  ].filter(Boolean).join(" ");
  if (key) {
    try {
      const t = await askGemini(key, PERSONA,
        [{ role: "user", text: `Voici le récap de mon mois : ${facts}\nÉcris UNE seule phrase de conclusion (25 mots max), drôle et bienveillante, avec 1 emoji, comme la fin d'un « Wrapped ». Pas de chiffre inventé, pas de guillemets.` }],
        { temperature: 1 });
      const line = t.trim().split("\n")[0].replace(/^["«\s]+|["»\s]+$/g, "");
      if (line) return line.slice(0, 200);
    } catch { /* repli ci-dessous */ }
  }
  if (r.net > 0 && r.budgets.total && r.budgets.kept === r.budgets.total) return "Budgets tenus ET de l'épargne : tu es officiellement en mode boss 😎";
  if (r.net > 0) return `${eur(r.net)} de côté ce mois-ci. Ton futur toi te dit merci 🙏`;
  if (r.drop) return `Mention spéciale à ${r.drop.name}, qui a fondu de ${eur(Math.abs(r.drop.diff))}. On continue comme ça 💪`;
  return "Un mois plus serré, ça arrive à tout le monde. Le prochain sera le bon 🌱";
}
