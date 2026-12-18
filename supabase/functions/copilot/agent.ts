// ============================================================================
// Agent du copilote mobile : Gemini appelle des OUTILS qui agissent vraiment
// dans le budget de l'utilisateur (avec SON jeton : la RLS s'applique, l'agent
// ne peut rien faire de plus que l'utilisateur lui-même dans l'app).
//
//   • lecture        : exécutée tout de suite (chercher_operations).
//   • écriture simple: exécutée tout de suite, renvoie une action « Annuler »
//                      (ajouter une dépense, créer un budget, un objectif…).
//   • écriture risquée (CONFIRM) : PAS exécutée ; l'app affiche « Confirmer »,
//                      qui rappelle la fonction en mode "action".
//   • interface      : boutons de réponse, réaction emoji, effet (confettis…),
//                      plan de budget modifiable. Aucun accès aux données.
//
// Les montants, dates, catégories et comptes sont vérifiés ICI, jamais crus sur
// parole : une erreur est renvoyée au modèle, qui reformule ou demande.
// ============================================================================

// deno-lint-ignore-file no-explicit-any

import { ChatTurn, MODELS } from "../_shared/coach.ts";

export interface Act { name: string; args: Record<string, any> }
export interface ActionResult {
  label: string;
  status: "done" | "pending" | "error";
  undo?: Act;     // action inverse (bouton « Annuler »)
  confirm?: Act;  // action à exécuter si l'utilisateur confirme
}
export interface AgentOut {
  actions: ActionResult[];
  quickReplies: string[];
  fx: string | null;
  reaction: string | null;
  memory?: string;   // résumé des résultats d'outils, renvoyé par le téléphone au message suivant
  model?: string;
  plan: any;
  changed: boolean; // des données ont changé : l'app doit recharger
}

interface Ctx {
  sb: any;
  userId: string;
  today: string;
  cats: any[];
  accounts: any[];
  objectives: any[];
  longs: any[];
  checkPlan: (plan: any) => any;
}

/** Ces outils ne s'exécutent qu'après un « Confirmer » de l'utilisateur. */
const CONFIRM = new Set(["supprimer_operation", "arreter_charge_fixe", "supprimer_budget", "supprimer_objectif", "corriger_solde", "virement", "supprimer_budget_long"]);

// ---------------------------------------------------------------------------
// Déclarations d'outils (format Gemini)
// ---------------------------------------------------------------------------
const S = (description: string, extra: any = {}) => ({ type: "STRING", description, ...extra });
const N = (description: string) => ({ type: "NUMBER", description });
const TYPE = S("EXPENSE (dépense) ou INCOME (revenu)", { enum: ["EXPENSE", "INCOME"] });
const fn = (name: string, description: string, properties: any = {}, required: string[] = []) =>
  ({ name, description, parameters: { type: "OBJECT", properties, ...(required.length ? { required } : {}) } });

export const TOOLS = [{
  functionDeclarations: [
    fn("chercher_operations", "Cherche des opérations (pour en retrouver l'id avant de modifier/supprimer, ou pour répondre à une question précise).", {
      texte: S("mot du libellé, ex. « Leclerc »"), mois: S("AAAA-MM"), categorie: S("nom de catégorie"), type: TYPE,
      limite: { type: "INTEGER", description: "10 par défaut, 30 max" },
    }),
    fn("ajouter_operation", "Enregistre une dépense ou un revenu qui a déjà eu lieu.", {
      type: TYPE, montant: N("en euros, positif"), categorie: S("une catégorie EXISTANTE"),
      libelle: S("facultatif, ex. « Kebab »"), date: S("AAAA-MM-JJ, aujourd'hui par défaut"), compte: S("nom du compte, facultatif"),
      note: S("petit message de contexte, facultatif (« dentiste, remboursé en partie »)"),
      budget_long: S("titre ou id d'un budget long terme si ce paiement en fait partie"),
    }, ["type", "montant"]),
    fn("modifier_operation", "Corrige une opération existante (montant, catégorie, libellé ou date).", {
      id: { type: "INTEGER" }, montant: N("nouveau montant"), categorie: S("nouvelle catégorie"), libelle: S("nouveau libellé"), date: S("AAAA-MM-JJ"),
      note: S("note (texte vide pour l'effacer)"),
    }, ["id"]),
    fn("supprimer_operation", "Supprime une opération (l'utilisateur devra confirmer).", { id: { type: "INTEGER" } }, ["id"]),
    fn("ajouter_charge_fixe", "Ajoute une dépense ou un revenu qui revient tout seul (loyer, abonnement, salaire…).", {
      type: TYPE, montant: N("montant de chaque échéance"), libelle: S("ex. « Loyer »"), categorie: S("catégorie existante"),
      frequence: S("rythme", { enum: ["MONTHLY", "WEEKLY", "YEARLY"] }), prochaine_date: S("AAAA-MM-JJ de la prochaine échéance"), compte: S("facultatif"),
    }, ["type", "montant", "libelle", "frequence"]),
    fn("arreter_charge_fixe", "Arrête une charge fixe / un revenu récurrent (l'utilisateur devra confirmer).", { charge: S("libellé ou id") }, ["charge"]),
    fn("creer_categorie", "Crée une nouvelle catégorie.", {
      nom: S("ex. « Coiffeur »"), type: TYPE, emoji: S("un seul emoji"), essentielle: { type: "BOOLEAN", description: "dépense indispensable (santé, logement…)" },
    }, ["nom", "type"]),
    fn("definir_budget", "Crée ou change le budget mensuel d'une catégorie de dépense.", { categorie: S("catégorie de dépense"), montant: N("par mois") }, ["categorie", "montant"]),
    fn("supprimer_budget", "Supprime le budget d'une catégorie (l'utilisateur devra confirmer).", { categorie: S("catégorie") }, ["categorie"]),
    fn("creer_objectif", "Crée un objectif d'épargne.", {
      titre: S("ex. « Vacances au Portugal »"), montant: N("montant visé"), date: S("AAAA-MM-JJ, facultatif"), deja: N("déjà mis de côté, facultatif"),
    }, ["titre", "montant"]),
    fn("epargner_pour_objectif", "Ajoute (ou retire, si négatif) de l'argent mis de côté sur un objectif.", { objectif: S("titre ou id"), montant: N("en euros") }, ["objectif", "montant"]),
    fn("modifier_objectif", "Change le titre, le montant visé ou la date d'un objectif.", { objectif: S("titre ou id"), titre: S("nouveau titre"), montant: N("nouveau montant visé"), date: S("AAAA-MM-JJ") }, ["objectif"]),
    fn("supprimer_objectif", "Supprime un objectif (l'utilisateur devra confirmer).", { objectif: S("titre ou id") }, ["objectif"]),
    fn("virement", "Virement entre deux comptes de l'utilisateur (il devra confirmer).", { de: S("compte de départ"), vers: S("compte d'arrivée"), montant: N("en euros") }, ["de", "vers", "montant"]),
    fn("corriger_solde", "Recale un compte sur son solde réel en banque (il devra confirmer).", { compte: S("nom du compte"), solde_reel: N("solde affiché par la banque") }, ["compte", "solde_reel"]),
    fn("creer_compte", "Crée un compte (courant ou épargne).", { nom: S("ex. « Livret A »"), type: S("type", { enum: ["CHECKING", "SAVINGS"] }), solde: N("solde actuel") }, ["nom"]),
    fn("definir_revenu", "Enregistre le revenu net mensuel habituel de l'utilisateur.", { montant: N("par mois") }, ["montant"]),
    fn("definir_debut_mois", "Fixe le jour où commence son mois budgétaire (jour de sa paie, 1 à 28).", { jour: { type: "INTEGER", description: "1 à 28" } }, ["jour"]),
    fn("creer_budget_long", "Crée un budget long terme : crédit, achat en plusieurs fois, gros projet à financer. Avec mensualité → prélèvements automatiques jusqu'à la fin.", {
      titre: S("ex. « Crédit auto », « Canapé en 4x », « Travaux salle de bain »"), total: N("montant total"), deja_paye: N("déjà payé avant aujourd'hui, facultatif"),
      echeance: S("AAAA-MM-JJ de fin, facultatif (calculée s'il y a une mensualité)"), mensualite: N("montant de chaque prélèvement, facultatif"),
      frequence: S("rythme des prélèvements", { enum: ["MONTHLY", "WEEKLY", "YEARLY"] }), prochaine_date: S("AAAA-MM-JJ du prochain prélèvement"),
      categorie: S("catégorie de dépense, facultatif"), compte: S("compte prélevé, facultatif"),
    }, ["titre", "total"]),
    fn("payer_budget_long", "Enregistre un paiement pour un budget long terme (compte dans « déjà payé »).", {
      budget: S("titre ou id"), montant: N("en euros"), date: S("AAAA-MM-JJ"), note: S("facultatif"),
    }, ["budget", "montant"]),
    fn("supprimer_budget_long", "Supprime un budget long terme et arrête ses prélèvements (l'utilisateur devra confirmer).", { budget: S("titre ou id") }, ["budget"]),
    fn("proposer_plan", "Affiche un plan de budget complet que l'utilisateur ajuste puis applique (pour construire ou refaire son budget).", {
      revenu_mensuel: N("facultatif"),
      budgets: { type: "ARRAY", items: { type: "OBJECT", properties: { categorie: S("catégorie existante"), montant: N("par mois") }, required: ["categorie", "montant"] } },
      objectifs: { type: "ARRAY", items: { type: "OBJECT", properties: { id: { type: "INTEGER", description: "si objectif existant" }, titre: S(""), montant: N("visé"), date: S("AAAA-MM-JJ"), deja: N("déjà de côté") }, required: ["titre", "montant"] } },
    }),
  ],
}];

// ---------------------------------------------------------------------------
// Outils de vérification
// ---------------------------------------------------------------------------
const norm = (s: any) => String(s ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
const eur = (n: number) => `${(Math.round(n * 100) / 100).toLocaleString("fr-FR", { maximumFractionDigits: 2 })} €`;
const fail = (msg: string): never => { throw new Error(msg); };

function money(v: any, what = "montant", allowNegative = false): number {
  const n = Number(String(v ?? "").replace(",", ".").replace(/[^\d.-]/g, ""));
  if (!Number.isFinite(n) || (!allowNegative && n <= 0) || n === 0 || Math.abs(n) > 10_000_000) fail(`${what} invalide`);
  return Math.round(n * 100) / 100;
}

function day(v: any, today: string): string {
  const s = String(v ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(Date.parse(s))) return today;
  return s;
}

/** Recherche tolérante (accents, casse) : exact, puis début, puis contient — si un seul candidat. */
function pick<T>(list: T[], key: (x: T) => string, ref: any): T | null {
  const q = norm(ref);
  if (!q) return null;
  const exact = list.filter((x) => norm(key(x)) === q);
  if (exact.length) return exact[0];
  const starts = list.filter((x) => norm(key(x)).startsWith(q));
  if (starts.length === 1) return starts[0];
  const has = list.filter((x) => norm(key(x)).includes(q) || q.includes(norm(key(x))));
  return has.length === 1 ? has[0] : null;
}

function category(c: Ctx, name: any, type?: string): any {
  const pool = c.cats.filter((x) => !type || x.category_type === type);
  const found = pick(pool, (x) => x.name, name);
  if (!found) fail(`catégorie « ${name} » introuvable. Existantes : ${pool.map((x) => x.name).join(", ")}. Propose de la créer (creer_categorie) ou choisis-en une.`);
  return found;
}

function account(c: Ctx, name?: any): any {
  if (!c.accounts.length) fail("aucun compte : propose d'en créer un (creer_compte)");
  if (name == null || name === "") return c.accounts.find((a) => a.account_type === "CHECKING") ?? c.accounts[0];
  const byId = c.accounts.find((a) => a.id === Number(name));
  const found = byId ?? pick(c.accounts, (a) => a.name, name);
  if (!found) fail(`compte « ${name} » introuvable. Comptes : ${c.accounts.map((a) => a.name).join(", ")}`);
  return found;
}

function objective(c: Ctx, ref: any): any {
  const byId = c.objectives.find((o) => o.id === Number(ref));
  const found = byId ?? pick(c.objectives, (o) => o.title, ref);
  if (!found) fail(`objectif « ${ref} » introuvable. Objectifs : ${c.objectives.map((o) => o.title).join(", ") || "aucun"}`);
  return found;
}

const must = (r: any, what: string) => { if (r?.error) { console.error(what, r.error); fail(`${what} a échoué`); } return r?.data; };
const noon = (d: string) => `${d}T12:00:00Z`;
const FREQ_FR: Record<string, string> = { MONTHLY: "chaque mois", WEEKLY: "chaque semaine", YEARLY: "chaque année" };
const shortDay = (d: string) => new Date(noon(d)).toLocaleDateString("fr-FR", { day: "numeric", month: "short" });

function longBudget(c: Ctx, ref: any): any {
  const byId = c.longs.find((l) => l.id === Number(ref));
  const found = byId ?? pick(c.longs, (l) => l.title, ref);
  if (!found) fail(`budget long terme « ${ref} » introuvable. Existants : ${c.longs.map((l) => l.title).join(", ") || "aucun"}`);
  return found;
}

/** 1 000 € à 300 € → 3 × 300 € puis 100 € (jamais plus que ce qui reste dû). */
export function splitInstallments(rest: number, amount: number): { full: number; amount: number; rest: number } {
  const r = Math.round(rest * 100) / 100;
  if (amount >= r) return { full: 1, amount: r, rest: 0 };
  const full = Math.floor((r + 0.004) / amount);
  const left = Math.round((r - full * amount) * 100) / 100;
  return { full, amount, rest: left >= 0.01 ? left : 0 };
}

/**
 * Supprime les opérations générées par ces charges fixes AU MOMENT de leur création ([at] ± quelques minutes).
 * Plus tard, les prélèvements réellement passés restent : on ne réécrit pas l'historique.
 */
async function purgeCreatedWith(c: Ctx, recIds: number[], at: unknown): Promise<{ removed: number; kept: number }> {
  const all = must(await c.sb.from("transactions").select("id,created_at").in("recurring_transaction_id", recIds), "lecture") ?? [];
  const t0 = Date.parse(String(at ?? ""));
  const fresh = Number.isFinite(t0) ? all.filter((t: any) => Math.abs(Date.parse(t.created_at) - t0) < 10 * 60_000) : [];
  for (const t of fresh) must(await c.sb.rpc("delete_transaction", { p_id: t.id }), "l'annulation");
  return { removed: fresh.length, kept: all.length - fresh.length };
}

function addPeriod(iso: string, freq: string, n: number): string {
  const d = new Date(iso + "T12:00:00Z");
  if (freq === "WEEKLY") d.setUTCDate(d.getUTCDate() + 7 * n);
  else if (freq === "YEARLY") d.setUTCFullYear(d.getUTCFullYear() + n);
  else d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}

async function fetchTx(c: Ctx, id: any) {
  const r = await c.sb.from("transactions")
    .select("id,account_id,title,amount,transaction_type,date,category_id,notes,is_recurring,recurring_transaction_id,long_budget_id")
    .eq("id", Number(id)).maybeSingle();
  const tx = must(r, "lecture de l'opération");
  if (!tx) fail(`opération ${id} introuvable : cherche-la d'abord avec chercher_operations`);
  if (tx.transaction_type === "TRANSFER") fail("c'est un virement : il se modifie depuis l'historique de l'app");
  return tx;
}

async function monthlyBudget(c: Ctx, categoryId: number) {
  const r = await c.sb.from("budgets").select("id,budget_limit").eq("category_id", categoryId).eq("period_type", "MONTHLY").limit(1);
  return (must(r, "lecture du budget") ?? [])[0] ?? null;
}

// ---------------------------------------------------------------------------
// Exécution d'un outil
// ---------------------------------------------------------------------------
type Exec = { result: any; action?: ActionResult; ui?: Partial<AgentOut>; changed?: boolean };

/**
 * [confirmed] : l'utilisateur a validé (bouton) → les outils CONFIRM s'exécutent.
 * [internal]  : appel venant d'un bouton de l'app (Annuler / Confirmer), qui peut
 *               utiliser les outils internes « _… » ; jamais proposés au modèle.
 */
export async function execTool(c: Ctx, name: string, args: any, { confirmed = false, internal = false } = {}): Promise<Exec> {
  args = args ?? {};
  if (name.startsWith("_") && !internal) fail("outil inconnu");
  const pending = (label: string, confirmArgs: any): Exec => ({
    result: { statut: "en attente : un bouton « Confirmer » est affiché à l'utilisateur. Ne dis pas que c'est fait." },
    action: { label, status: "pending", confirm: { name, args: confirmArgs } },
  });
  const done = (label: string, undo?: Act, extra: any = {}): Exec =>
    ({ result: { ok: true, fait: label, ...extra }, action: { label, status: "done", ...(undo ? { undo } : {}) }, changed: true });

  switch (name) {
    // ---- lecture ----
    case "chercher_operations": {
      let q = c.sb.from("transactions")
        .select("id,title,amount,transaction_type,date,notes,account:accounts(name),category:categories(name)")
        .order("date", { ascending: false }).order("id", { ascending: false })
        .limit(Math.min(30, Math.max(1, Number(args.limite) || 10)));
      if (args.texte) q = q.ilike("title", `%${String(args.texte).replace(/[%_]/g, "").slice(0, 60)}%`);
      if (/^\d{4}-\d{2}$/.test(String(args.mois ?? ""))) {
        const [y, m] = String(args.mois).split("-").map(Number);
        q = q.gte("date", `${args.mois}-01T00:00:00Z`).lt("date", new Date(Date.UTC(y, m, 1)).toISOString());
      }
      if (args.categorie) q = q.eq("category_id", category(c, args.categorie).id);
      if (args.type === "EXPENSE" || args.type === "INCOME") q = q.eq("transaction_type", args.type);
      const rows = must(await q, "recherche") ?? [];
      return {
        result: {
          operations: rows.map((t: any) => ({
            id: t.id, date: String(t.date).slice(0, 10), libelle: t.title, montant: Number(t.amount),
            type: t.transaction_type, categorie: t.category?.name ?? null, compte: t.account?.name ?? null, note: t.notes ?? null,
          })),
        },
      };
    }

    // ---- opérations ----
    case "ajouter_operation": {
      const type = args.type === "INCOME" ? "INCOME" : "EXPENSE";
      const amount = money(args.montant);
      const cat = args.categorie_id !== undefined
        ? c.cats.find((x) => x.id === args.categorie_id) ?? null
        : args.categorie ? category(c, args.categorie, type) : null;
      const acc = account(c, args.compte_id ?? args.compte);
      const date = day(args.date, c.today);
      const lb = args.budget_long_id ? c.longs.find((l) => l.id === args.budget_long_id) ?? null
        : args.budget_long ? longBudget(c, args.budget_long) : null;
      const title = String(args.libelle ?? "").trim().slice(0, 80) || cat?.name || lb?.title || (type === "INCOME" ? "Revenu" : "Dépense");
      const note = String(args.note ?? "").trim().slice(0, 200) || null;
      const id = must(await c.sb.rpc("create_transaction", {
        p_account_id: acc.id, p_title: title, p_amount: amount, p_type: type, p_date: noon(date),
        p_category_id: cat?.id ?? lb?.category_id ?? null, p_notes: note,
      }), "l'ajout");
      if (lb) must(await c.sb.from("transactions").update({ long_budget_id: lb.id }).eq("id", id), "le rattachement au budget long terme");
      const when = date === c.today ? "" : ` (${shortDay(date)})`;
      return done(`${type === "INCOME" ? "Revenu ajouté" : "Dépense ajoutée"} : ${title} ${type === "INCOME" ? "+" : "−"}${eur(amount)}${when}${lb ? ` · ${lb.title}` : ""}${note ? ` · « ${note} »` : ""}`,
        { name: "supprimer_operation", args: { id } }, { id });
    }

    case "modifier_operation": {
      const tx = await fetchTx(c, args.id);
      const cat = args.categorie_id !== undefined
        ? c.cats.find((x) => x.id === args.categorie_id) ?? null
        : args.categorie ? category(c, args.categorie, tx.transaction_type) : null;
      const next = {
        amount: args.montant != null ? money(args.montant) : Number(tx.amount),
        title: args.libelle ? String(args.libelle).trim().slice(0, 80) : tx.title,
        date: args.date ? day(args.date, c.today) : String(tx.date).slice(0, 10),
        categoryId: args.categorie_id !== undefined || args.categorie ? cat?.id ?? null : tx.category_id,
        notes: args.note !== undefined ? (String(args.note ?? "").trim().slice(0, 200) || null) : tx.notes,
      };
      must(await c.sb.rpc("update_transaction", {
        p_id: tx.id, p_account_id: tx.account_id, p_title: next.title, p_amount: next.amount, p_type: tx.transaction_type,
        p_date: noon(next.date), p_category_id: next.categoryId, p_notes: next.notes,
        p_is_recurring: tx.is_recurring ?? false, p_recurring_id: tx.recurring_transaction_id ?? null,
      }), "la modification");
      return done(`Modifié : ${next.title} ${eur(next.amount)}${next.date !== String(tx.date).slice(0, 10) ? ` (${shortDay(next.date)})` : ""}`, {
        name: "modifier_operation",
        args: { id: tx.id, montant: Number(tx.amount), libelle: tx.title, date: String(tx.date).slice(0, 10), categorie_id: tx.category_id, note: tx.notes ?? "" },
      });
    }

    case "supprimer_operation": {
      const tx = await fetchTx(c, args.id);
      const label = `${tx.title} ${tx.transaction_type === "INCOME" ? "+" : "−"}${eur(Number(tx.amount))} du ${shortDay(String(tx.date).slice(0, 10))}`;
      if (!confirmed) return pending(`Supprimer « ${label} » ?`, { id: tx.id });
      must(await c.sb.rpc("delete_transaction", { p_id: tx.id }), "la suppression");
      return done(`Supprimé : ${label}`, {
        name: "ajouter_operation",
        args: { type: tx.transaction_type, montant: Number(tx.amount), libelle: tx.title, date: String(tx.date).slice(0, 10), categorie_id: tx.category_id, compte_id: tx.account_id, note: tx.notes ?? "", budget_long_id: tx.long_budget_id ?? undefined },
      });
    }

    // ---- charges fixes ----
    case "ajouter_charge_fixe": {
      const type = args.type === "INCOME" ? "INCOME" : "EXPENSE";
      const amount = money(args.montant);
      const freq = ["MONTHLY", "WEEKLY", "YEARLY"].includes(args.frequence) ? args.frequence : "MONTHLY";
      const cat = args.categorie ? category(c, args.categorie, type) : null;
      const acc = account(c, args.compte);
      const title = String(args.libelle ?? "").trim().slice(0, 80) || cat?.name || "Charge fixe";
      const date = day(args.prochaine_date, c.today);
      const row = must(await c.sb.from("recurring_transactions").insert({
        title, amount, account_id: acc.id, category_id: cat?.id ?? null, frequency_type: freq, repeat_interval: 1,
        start_date: date, next_due_date: date, transaction_type: type, is_active: true,
      }).select("id").single(), "la création de la charge fixe");
      await c.sb.rpc("process_recurring_transactions"); // l'échéance du jour apparaît tout de suite
      return done(`${type === "INCOME" ? "Revenu régulier" : "Charge fixe"} : ${title} ${eur(amount)} ${FREQ_FR[freq]} (prochaine le ${shortDay(date)})`,
        { name: "_annuler_charge_fixe", args: { id: row.id, at: new Date().toISOString() } });
    }

    case "arreter_charge_fixe": {
      const list = must(await c.sb.from("recurring_transactions").select("id,title,amount,frequency_type").eq("is_active", true), "lecture des charges fixes") ?? [];
      const r = list.find((x: any) => x.id === Number(args.charge)) ?? pick(list, (x: any) => x.title, args.charge);
      if (!r) fail(`charge fixe « ${args.charge} » introuvable. Actives : ${list.map((x: any) => x.title).join(", ") || "aucune"}`);
      const label = `${r.title} (${eur(Number(r.amount))} ${FREQ_FR[r.frequency_type] ?? ""})`;
      if (!confirmed) return pending(`Arrêter « ${label} » ?`, { charge: r.id });
      must(await c.sb.from("recurring_transactions").update({ is_active: false }).eq("id", r.id), "l'arrêt");
      return done(`Arrêté : ${label}`, { name: "_reactiver_charge_fixe", args: { id: r.id } });
    }

    case "_annuler_charge_fixe": {
      must(await c.sb.from("recurring_transactions").update({ is_active: false }).eq("id", Number(args.id)), "l'annulation");
      const n = await purgeCreatedWith(c, [Number(args.id)], args.at);
      return done(n.kept ? `Charge fixe arrêtée (les ${n.kept} prélèvement${n.kept > 1 ? "s" : ""} déjà passé${n.kept > 1 ? "s" : ""} restent)` : "Charge fixe annulée");
    }
    case "_reactiver_charge_fixe": {
      must(await c.sb.from("recurring_transactions").update({ is_active: true }).eq("id", Number(args.id)), "la réactivation");
      return done("Charge fixe réactivée");
    }

    // ---- catégories ----
    case "creer_categorie": {
      const type = args.type === "INCOME" ? "INCOME" : "EXPENSE";
      const nom = String(args.nom ?? "").trim().slice(0, 40);
      if (!nom) fail("nom manquant");
      const exists = c.cats.find((x) => x.category_type === type && norm(x.name) === norm(nom));
      if (exists) return { result: { ok: true, info: `la catégorie « ${exists.name} » existe déjà` } };
      const emoji = /\p{Extended_Pictographic}/u.test(String(args.emoji ?? "")) ? String(args.emoji).slice(0, 8) : null;
      const row = must(await c.sb.from("categories").insert({
        name: nom, category_type: type, icon_name: emoji, is_essential: !!args.essentielle,
        color: "#0fb985", display_order: 100 + c.cats.length,
      }).select("id,name,category_type").single(), "la création de la catégorie");
      c.cats.push(row);
      return done(`Catégorie créée : ${emoji ? emoji + " " : ""}${nom}`, { name: "_desactiver_categorie", args: { id: row.id } });
    }
    case "_desactiver_categorie": {
      must(await c.sb.from("categories").update({ is_active: false }).eq("id", Number(args.id)), "l'annulation");
      return done("Catégorie retirée");
    }

    // ---- budgets ----
    case "definir_budget": {
      const cat = args.categorie_id ? c.cats.find((x) => x.id === args.categorie_id) : category(c, args.categorie, "EXPENSE");
      if (!cat) fail("catégorie introuvable");
      const amount = money(args.montant);
      const cur = await monthlyBudget(c, cat.id);
      if (cur) must(await c.sb.from("budgets").update({ budget_limit: amount }).eq("id", cur.id), "le budget");
      else must(await c.sb.from("budgets").insert({ category_id: cat.id, period_type: "MONTHLY", budget_limit: amount }), "le budget");
      return done(`Budget ${cat.name} : ${eur(amount)}/mois${cur ? ` (avant ${eur(Number(cur.budget_limit))})` : ""}`,
        cur ? { name: "definir_budget", args: { categorie_id: cat.id, montant: Number(cur.budget_limit) } }
          : { name: "supprimer_budget", args: { categorie_id: cat.id } });
    }

    case "supprimer_budget": {
      const cat = args.categorie_id ? c.cats.find((x) => x.id === args.categorie_id) : category(c, args.categorie, "EXPENSE");
      if (!cat) fail("catégorie introuvable");
      const cur = await monthlyBudget(c, cat.id);
      if (!cur) fail(`pas de budget pour ${cat.name}`);
      if (!confirmed) return pending(`Supprimer le budget ${cat.name} (${eur(Number(cur.budget_limit))}/mois) ?`, { categorie_id: cat.id });
      must(await c.sb.from("budgets").delete().eq("id", cur.id), "la suppression du budget");
      return done(`Budget ${cat.name} supprimé`, { name: "definir_budget", args: { categorie_id: cat.id, montant: Number(cur.budget_limit) } });
    }

    // ---- objectifs ----
    case "creer_objectif": {
      const titre = String(args.titre ?? "").trim().slice(0, 60);
      if (!titre) fail("titre manquant");
      const target = money(args.montant, "montant visé");
      const date = args.date && day(args.date, "") > c.today ? day(args.date, "") : null;
      const saved = args.deja != null ? Math.max(0, Number(args.deja) || 0) : 0;
      const row = must(await c.sb.from("objectives").insert({
        title: titre, type: "SAVINGS", target_amount: target, target_date: date, saved_amount: saved,
      }).select("id,title,target_amount,saved_amount,target_date").single(), "la création de l'objectif");
      c.objectives.push(row);
      return done(`Objectif créé : 🎯 ${titre} ${eur(target)}${date ? ` pour ${new Date(noon(date)).toLocaleDateString("fr-FR", { month: "long", year: "numeric" })}` : ""}`,
        { name: "_desactiver_objectif", args: { id: row.id } });
    }

    case "epargner_pour_objectif": {
      const o = args.objectif_id ? c.objectives.find((x) => x.id === args.objectif_id) : objective(c, args.objectif);
      if (!o) fail("objectif introuvable");
      const delta = money(args.montant, "montant", true);
      const before = Number(o.saved_amount) || 0;
      const after = Math.max(0, Math.round((before + delta) * 100) / 100);
      must(await c.sb.from("objectives").update({ saved_amount: after }).eq("id", o.id), "la mise à jour de l'objectif");
      o.saved_amount = after;
      const target = Number(o.target_amount) || 0;
      const reached = before < target && after >= target;
      return done(`${delta > 0 ? "+" : "−"}${eur(Math.abs(delta))} pour « ${o.title} » (${eur(after)} / ${eur(target)})`,
        { name: "epargner_pour_objectif", args: { objectif_id: o.id, montant: -(after - before) } },
        reached ? { objectif_atteint: true } : {});
    }

    case "modifier_objectif": {
      const o = args.objectif_id ? c.objectives.find((x) => x.id === args.objectif_id) : objective(c, args.objectif);
      if (!o) fail("objectif introuvable");
      const fields: any = {};
      if (args.titre) fields.title = String(args.titre).trim().slice(0, 60);
      if (args.montant != null) fields.target_amount = money(args.montant, "montant visé");
      if (args.date !== undefined) fields.target_date = args.date ? day(args.date, c.today) : null;
      if (!Object.keys(fields).length) fail("rien à modifier");
      must(await c.sb.from("objectives").update(fields).eq("id", o.id), "la modification de l'objectif");
      const undo = { name: "modifier_objectif", args: { objectif_id: o.id, titre: o.title, montant: Number(o.target_amount), date: o.target_date ?? null } };
      Object.assign(o, fields);
      return done(`Objectif « ${o.title} » : ${eur(Number(o.target_amount))}${o.target_date ? ` pour le ${shortDay(o.target_date)}` : ""}`, undo);
    }

    case "supprimer_objectif": {
      const o = args.objectif_id ? c.objectives.find((x) => x.id === args.objectif_id) : objective(c, args.objectif);
      if (!o) fail("objectif introuvable");
      if (!confirmed) return pending(`Supprimer l'objectif « ${o.title} » ?`, { objectif_id: o.id });
      must(await c.sb.from("objectives").update({ is_active: false }).eq("id", o.id), "la suppression");
      return done(`Objectif « ${o.title} » supprimé`, { name: "_reactiver_objectif", args: { id: o.id } });
    }
    case "_desactiver_objectif":
    case "_reactiver_objectif": {
      must(await c.sb.from("objectives").update({ is_active: name === "_reactiver_objectif" }).eq("id", Number(args.id)), "l'objectif");
      return done(name === "_reactiver_objectif" ? "Objectif rétabli" : "Objectif retiré");
    }

    // ---- comptes ----
    case "virement": {
      const from = account(c, args.de), to = account(c, args.vers);
      if (from.id === to.id) fail("les deux comptes sont identiques");
      const amount = money(args.montant);
      if (!confirmed) return pending(`Virer ${eur(amount)} de ${from.name} vers ${to.name} ?`, { de: from.id, vers: to.id, montant: amount });
      must(await c.sb.rpc("transfer_between_accounts", { p_from_id: from.id, p_to_id: to.id, p_amount: amount }), "le virement");
      return done(`Virement : ${eur(amount)} de ${from.name} vers ${to.name}`);
    }

    case "corriger_solde": {
      const acc = account(c, args.compte);
      const real = Number(String(args.solde_reel ?? "").replace(",", "."));
      if (!Number.isFinite(real) || Math.abs(real) > 10_000_000) fail("solde invalide");
      if (!confirmed) return pending(`Recaler ${acc.name} sur ${eur(real)} (actuellement ${eur(Number(acc.balance))}) ?`, { compte: acc.id, solde_reel: real });
      must(await c.sb.rpc("regularize_account", { p_account_id: acc.id, p_real_balance: real, p_note: "Corrigé par le copilote" }), "la correction");
      return done(`${acc.name} recalé sur ${eur(real)}`);
    }

    case "creer_compte": {
      const nom = String(args.nom ?? "").trim().slice(0, 60);
      if (!nom) fail("nom manquant");
      const balance = Number(String(args.solde ?? 0).replace(",", ".")) || 0;
      const row = must(await c.sb.from("accounts").insert({
        name: nom, account_type: args.type === "SAVINGS" ? "SAVINGS" : "CHECKING", balance, initial_capital: balance, display_order: c.accounts.length,
      }).select("id,name,account_type,balance").single(), "la création du compte");
      c.accounts.push(row);
      return done(`Compte créé : ${nom} (${eur(balance)})`, { name: "_desactiver_compte", args: { id: row.id } });
    }
    case "_desactiver_compte": {
      must(await c.sb.from("accounts").update({ is_active: false }).eq("id", Number(args.id)), "l'annulation");
      return done("Compte retiré");
    }

    case "definir_revenu": {
      const amount = args.montant === null ? null : money(args.montant, "revenu");
      const prev = must(await c.sb.from("user_profiles").select("monthly_income").maybeSingle(), "lecture du profil");
      must(await c.sb.from("user_profiles").upsert({ user_id: c.userId, monthly_income: amount }, { onConflict: "user_id" }), "le revenu");
      return done(amount ? `Revenu mensuel : ${eur(amount)}` : "Revenu mensuel retiré",
        { name: "definir_revenu", args: { montant: prev?.monthly_income != null ? Number(prev.monthly_income) : null } });
    }

    case "definir_debut_mois": {
      const jour = Math.round(Number(args.jour));
      if (!(jour >= 1 && jour <= 28)) fail("jour entre 1 et 28 (au-delà, prends 28)");
      const prev = must(await c.sb.from("user_profiles").select("cycle_start_day").maybeSingle(), "lecture du profil");
      must(await c.sb.from("user_profiles").upsert({ user_id: c.userId, cycle_start_day: jour }, { onConflict: "user_id" }), "le réglage");
      return done(jour === 1 ? "Ton mois commence le 1er" : `Ton mois commence désormais le ${jour} (jour de paie)`,
        { name: "definir_debut_mois", args: { jour: prev?.cycle_start_day ?? 1 } });
    }

    case "creer_budget_long": {
      const titre = String(args.titre ?? "").trim().slice(0, 120);
      if (!titre) fail("titre manquant");
      const total = money(args.total, "montant total");
      const already = args.deja_paye != null && args.deja_paye !== "" ? Math.max(0, Number(String(args.deja_paye).replace(",", ".")) || 0) : 0;
      if (already >= total) fail("déjà tout payé : rien à suivre");
      const cat = args.categorie ? category(c, args.categorie, "EXPENSE") : null;
      let recId: number | null = null, finalId: number | null = null, due = args.echeance ? day(args.echeance, "") || null : null, detail = "";
      if (args.mensualite != null && args.mensualite !== "") {
        const amount = money(args.mensualite, "mensualité");
        const freq = ["MONTHLY", "WEEKLY", "YEARLY"].includes(args.frequence) ? args.frequence : "MONTHLY";
        const next = day(args.prochaine_date, c.today);
        const plan = splitInstallments(total - already, amount);
        const end = addPeriod(next, freq, plan.full - 1);
        const acc = account(c, args.compte);
        const base = { title: titre, account_id: acc.id, category_id: cat?.id ?? null, frequency_type: freq, repeat_interval: 1, transaction_type: "EXPENSE", is_active: true };
        const row = must(await c.sb.from("recurring_transactions").insert({
          ...base, amount: plan.amount, start_date: next, next_due_date: next, end_date: end,
        }).select("id").single(), "la création des prélèvements");
        recId = row.id;
        let last = end;
        if (plan.rest) { // dernière échéance plus petite : un seul prélèvement
          last = addPeriod(next, freq, plan.full);
          finalId = must(await c.sb.from("recurring_transactions").insert({
            ...base, amount: plan.rest, start_date: last, next_due_date: last, end_date: last,
          }).select("id").single(), "la dernière échéance").id;
        }
        due = due ?? last;
        detail = ` · ${plan.full} × ${eur(plan.amount)} ${FREQ_FR[freq]}${plan.rest ? ` puis ${eur(plan.rest)}` : ""}, jusqu'au ${shortDay(last)}`;
      }
      const lb = must(await c.sb.from("long_budgets").insert({
        title: titre, total_amount: total, already_paid: already, due_date: due, category_id: cat?.id ?? null, recurring_transaction_id: recId,
        ...(finalId ? { final_recurring_id: finalId } : {}),
      }).select("id,title,category_id,recurring_transaction_id").single(), "la création du budget long terme");
      c.longs.push(lb);
      if (recId) await c.sb.rpc("process_recurring_transactions");
      return done(`Budget long terme : ${titre} ${eur(total)}${already ? ` (déjà ${eur(already)} payés)` : ""}${detail}${!recId && due ? ` · échéance ${shortDay(due)}` : ""}`,
        { name: "_supprimer_budget_long", args: { id: lb.id, purge: true, at: new Date().toISOString() } });
    }

    case "payer_budget_long": {
      const lb = longBudget(c, args.budget);
      return execTool(c, "ajouter_operation", {
        type: "EXPENSE", montant: args.montant, date: args.date, note: args.note, libelle: lb.title,
        categorie_id: lb.category_id ?? null, budget_long_id: lb.id,
      }, { internal: true });
    }

    case "supprimer_budget_long": {
      const lb = longBudget(c, args.budget);
      if (!confirmed) return pending(`Supprimer le budget long terme « ${lb.title} »${lb.recurring_transaction_id ? " et arrêter ses prélèvements" : ""} ?`, { budget: lb.id });
      return execTool(c, "_supprimer_budget_long", { id: lb.id }, { internal: true });
    }

    case "_supprimer_budget_long":
    case "_reactiver_budget_long": {
      const on = name === "_reactiver_budget_long";
      const row = must(await c.sb.from("long_budgets").select("id,title,recurring_transaction_id,final_recurring_id").eq("id", Number(args.id)).maybeSingle(), "lecture");
      if (!row) fail("budget long terme introuvable");
      must(await c.sb.from("long_budgets").update({ is_active: on }).eq("id", row.id), "la mise à jour");
      const recs = [row.recurring_transaction_id, row.final_recurring_id].filter(Boolean);
      if (recs.length) {
        must(await c.sb.from("recurring_transactions").update({ is_active: on }).in("id", recs), "les prélèvements");
        // Annulation de la création : on retire seulement les échéances générées à ce moment-là.
        if (args.purge) await purgeCreatedWith(c, recs, args.at);
      }
      return done(on ? `« ${row.title} » rétabli` : `« ${row.title} » supprimé`, on || args.purge ? undefined : { name: "_reactiver_budget_long", args: { id: row.id } });
    }

    // ---- interface ----
    case "proposer_plan": {
      const plan = c.checkPlan({
        monthlyIncome: args.revenu_mensuel ?? null,
        budgets: (args.budgets ?? []).map((b: any) => ({ category: b.categorie, amount: b.montant })),
        objectives: (args.objectifs ?? []).map((o: any) => ({ id: o.id ?? null, title: o.titre, target: o.montant, date: o.date, saved: o.deja ?? 0 })),
      });
      if (!plan) return { result: { erreur: "plan vide ou catégories inconnues (rien de différent de l'existant ?)" } };
      return { result: { ok: true, info: "carte du plan affichée sous ton message, l'utilisateur peut ajuster puis appliquer" }, ui: { plan } };
    }
    case "boutons_reponse": {
      const options = (Array.isArray(args.options) ? args.options : []).map((o: any) => String(o).trim().slice(0, 40)).filter(Boolean).slice(0, 4);
      return { result: { ok: true }, ui: { quickReplies: options } };
    }
    case "reagir": {
      const e = String(args.emoji ?? "").trim();
      return { result: { ok: true }, ui: /\p{Extended_Pictographic}/u.test(e) ? { reaction: [...e].slice(0, 2).join("") } : {} };
    }
    case "celebrer": {
      const fx = ["confettis", "billets", "coeurs", "etoiles"].includes(args.effet) ? args.effet : "confettis";
      return { result: { ok: true }, ui: { fx } };
    }
  }
  return fail(`outil inconnu : ${name}`);
}

/** Charge ce dont les outils ont besoin pour résoudre les noms (catégories, comptes, objectifs). */
export async function loadAgentCtx(sb: any, userId: string, checkPlan: (p: any) => any): Promise<Ctx> {
  const [cats, accounts, objectives, longs] = await Promise.all([
    sb.from("categories").select("id,name,category_type,is_essential").eq("is_active", true),
    sb.from("accounts").select("id,name,account_type,balance").eq("is_active", true).order("display_order"),
    sb.from("objectives").select("id,title,target_amount,saved_amount,target_date").eq("is_active", true).eq("type", "SAVINGS"),
    sb.from("long_budgets").select("id,title,category_id,recurring_transaction_id").eq("is_active", true),
  ]);
  return {
    sb, userId, checkPlan, today: new Date().toISOString().slice(0, 10),
    cats: cats.data ?? [], accounts: accounts.data ?? [], objectives: objectives.data ?? [], longs: longs.data ?? [],
  };
}

// ---------------------------------------------------------------------------
// Boucle agent : Gemini ↔ outils, jusqu'à la réponse finale
// ---------------------------------------------------------------------------
const MAX_STEPS = 6;
const FIRST_TIMEOUT = 20_000;  // par modèle, au premier appel (sinon : modèle suivant)
const NEXT_TIMEOUT = 25_000;   // appels suivants (même modèle)
const BUDGET_MS = 110_000;     // au-delà, on rend la main (la fonction est coupée vers 150 s)

/** Erreur à montrer telle quelle à l'utilisateur. */
export class AgentError extends Error {
  constructor(message: string, readonly status = 503) { super(message); }
}

type Call = { ok: boolean; status: number; data?: any; err?: string; ms: number };
async function gemini(key: string, model: string, body: any, timeout: number): Promise<Call> {
  const t0 = Date.now();
  try {
    const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    if (resp.ok) return { ok: true, status: 200, data: await resp.json(), ms: Date.now() - t0 };
    return { ok: false, status: resp.status, err: (await resp.text().catch(() => "")).slice(0, 160), ms: Date.now() - t0 };
  } catch (e) {
    const timedOut = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
    return { ok: false, status: timedOut ? 408 : 0, err: timedOut ? "délai dépassé" : String((e as Error)?.message ?? e).slice(0, 120), ms: Date.now() - t0 };
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Un peu de réflexion : il enchaîne mieux les étapes (réglage selon la famille de modèle). */
const generation = (model: string, thinking = true) => ({
  temperature: 0.5,
  ...(thinking ? { thinkingConfig: model.startsWith("gemini-3") ? { thinkingLevel: "low" } : { thinkingBudget: 512 } } : {}),
});

// Boutons, réaction et fête : écrits À LA FIN de la réponse ([[boutons: A | B]]…), pas en appels d'outils,
// pour éviter un aller-retour de plus avec Gemini à chaque message.
const TAG = /\[\[\s*(boutons?|r[ée]action|f[êe]te)\s*:\s*([^\]]*?)\s*\]\]/gi;
const FX = ["confettis", "billets", "coeurs", "etoiles"];
export function takeExtras(text: string, out: AgentOut): string {
  return text.replace(TAG, (_m, kind: string, val: string) => {
    const k = kind.toLowerCase();
    if (k.startsWith("bouton")) out.quickReplies = val.split("|").map((x) => x.trim().slice(0, 40)).filter(Boolean).slice(0, 4);
    else if (k.startsWith("f")) out.fx = FX.find((f) => val.toLowerCase().replace("œ", "oe").includes(f)) ?? "confettis";
    else if (/\p{Extended_Pictographic}/u.test(val)) out.reaction = [...val.trim()].slice(0, 2).join("");
    return "";
  }).replace(/^\s*\[(Mémo|Actions)[^\]]*\]\s*$/gim, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** Ce que l'agent doit retenir d'un outil pour le message suivant (ids, montants…), en bref. */
function remember(name: string, args: any, r: Exec): string {
  const res: any = r.result ?? {};
  if (res.erreur) return `${name} → erreur : ${String(res.erreur).slice(0, 120)}`;
  if (name === "chercher_operations") {
    const ops = (res.operations ?? []).slice(0, 12);
    return `chercher_operations(${JSON.stringify(args).slice(0, 80)}) → ${ops.length ? ops.map((o: any) => `#${o.id} ${o.date} ${o.libelle} ${o.montant} €`).join(" ; ") : "rien trouvé"}`;
  }
  return `${name} → ${JSON.stringify(res).slice(0, 160)}`;
}

export async function runAgent(
  key: string, system: string, turns: ChatTurn[], c: Ctx,
  image: { mime: string; data: string } | null = null,
  prefer = "",
): Promise<{ reply: string; out: AgentOut }> {
  const t0 = Date.now();
  const contents: any[] = [];
  for (const t of turns) {
    const role = t.role === "assistant" || t.role === "model" ? "model" : "user";
    const text = String(t.text ?? "").trim().slice(0, 4000);
    if (!text) continue;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts[0].text += "\n\n" + text;
    else contents.push({ role, parts: [{ text }] });
  }
  while (contents.length && contents[0].role !== "user") contents.shift();
  // Photo (ticket de caisse…) : jointe au dernier message de l'utilisateur, jamais stockée.
  const lastUser = contents[contents.length - 1];
  if (image && lastUser?.role === "user") lastUser.parts.push({ inlineData: { mimeType: image.mime, data: image.data } });

  const out: AgentOut = { actions: [], quickReplies: [], fx: null, reaction: null, plan: null, changed: false, memory: "", model: "" };
  const notes: string[] = [];
  const log: any[] = [];
  let thinking = true;
  const body = (m: string) => ({ systemInstruction: { parts: [{ text: system }] }, contents, tools: TOOLS, generationConfig: generation(m, thinking) });
  const done = (reply: string) => {
    out.memory = notes.join("\n").slice(0, 1500);
    // Mesures seulement (aucun contenu de message) : durée, modèle, statut, outils.
    console.log(JSON.stringify({ ev: "agent", ms: Date.now() - t0, model: out.model, steps: log }));
    return { reply: takeExtras(reply, out) || (out.actions.length ? "C'est fait ✓" : "…"), out };
  };

  // Premier appel : le modèle qui a marché la dernière fois d'abord, puis la cascade.
  const order = MODELS.includes(prefer) ? [prefer, ...MODELS.filter((m) => m !== prefer)] : [...MODELS];
  let model = "", res: Call | null = null, limited = false;
  for (const m of order) {
    if (Date.now() - t0 > BUDGET_MS - FIRST_TIMEOUT) break;
    res = await gemini(key, m, body(m), FIRST_TIMEOUT);
    if (!res.ok && res.status === 400 && /thinking/i.test(res.err ?? "")) { thinking = false; res = await gemini(key, m, body(m), FIRST_TIMEOUT); }
    log.push({ m, s: res.status, ms: res.ms });
    if (res.ok) { model = m; break; }
    if (res.status === 401 || res.status === 403) throw new Error(`Gemini HTTP ${res.status}`);
    if (res.status === 429) limited = true;
  }
  if (!model || !res) {
    console.log(JSON.stringify({ ev: "agent", ms: Date.now() - t0, model: null, steps: log }));
    throw new AgentError(limited
      ? "Google limite ta clé Gemini pour le moment (trop de messages d'un coup). Réessaie dans une minute."
      : "Google met trop de temps à répondre en ce moment. Réessaie dans un instant.");
  }
  out.model = model;

  for (let step = 0; step < MAX_STEPS; step++) {
    const content = res.data?.candidates?.[0]?.content;
    const parts: any[] = content?.parts ?? [];
    const calls = parts.filter((p) => p.functionCall);
    if (!calls.length) return done(parts.map((p) => (p.thought ? "" : p.text ?? "")).join("").trim());
    contents.push(content); // tel quel (garde les signatures de raisonnement)
    const responses = [];
    for (const p of calls) {
      const { name, args } = p.functionCall;
      let r: Exec;
      try {
        r = await execTool(c, name, args);
      } catch (e) {
        r = { result: { erreur: e instanceof Error ? e.message : String(e) } };
      }
      if (r.action) out.actions.push(r.action);
      if (r.changed) out.changed = true;
      if (r.ui) Object.assign(out, r.ui);
      notes.push(remember(name, args, r));
      responses.push({ functionResponse: { name, response: r.result } });
    }
    log[log.length - 1].t = calls.map((p) => p.functionCall.name);
    contents.push({ role: "user", parts: responses });

    // Suite : même modèle (ses signatures de raisonnement l'exigent). Une seconde chance après une courte pause.
    res = null;
    for (let attempt = 0; attempt < 2 && Date.now() - t0 < BUDGET_MS - NEXT_TIMEOUT; attempt++) {
      if (attempt) await sleep(res?.status === 429 ? 4000 : 1500);
      res = await gemini(key, model, body(model), NEXT_TIMEOUT);
      log.push({ m: model, s: res.status, ms: res.ms });
      if (res.ok || ![0, 408, 429, 500, 502, 503, 504].includes(res.status)) break;
    }
    if (!res?.ok) {
      // Les actions déjà faites restent faites : on le dit simplement.
      if (out.actions.length) return done("C'est fait ✓");
      return done(res?.status === 429
        ? "Google limite ta clé pour le moment. Réessaie dans une minute, je reprendrai où on en était."
        : "Google n'a pas répondu à temps. Tu peux renvoyer ton message ?");
    }
  }
  return done(out.actions.length ? "C'est fait ✓" : "Je n'ai pas réussi à finir, reformule-moi ça ?");
}
