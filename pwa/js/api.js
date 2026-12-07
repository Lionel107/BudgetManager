// Accès aux données : Supabase (RLS = chacun ne voit que ses données) + état partagé.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cfg = window.SUPABASE_CONFIG;
export const supabase = createClient(cfg.url, cfg.anonKey);

/** État partagé par tous les écrans. */
export const state = {
  user: null,
  profile: null,
  accounts: [],
  categories: [],
  recurring: [],
  summary: null,        // chiffres du mois calculés côté serveur (copilot, mode summary)
  summaryError: false,
};

/** Message d'erreur lisible pour l'utilisateur. */
function fail(error, fallback = "Une erreur est survenue.") {
  if (!error) return;
  console.error(error);
  const m = String(error.message || "").toLowerCase();
  if (m.includes("failed to fetch") || m.includes("network")) throw new Error("Pas de connexion internet.");
  throw new Error(fallback);
}

// ---------------------------------------------------------------------------
// Authentification
// ---------------------------------------------------------------------------
export function authError(e) {
  const m = (e?.message || "").toLowerCase();
  if (m.includes("invalid login")) return "E-mail ou mot de passe incorrect.";
  if (m.includes("already registered")) return "Un compte existe déjà avec cet e-mail.";
  if (m.includes("email not confirmed")) return "Confirme d'abord ton e-mail (regarde ta boîte de réception).";
  if (m.includes("6 characters") || m.includes("password should")) return "Mot de passe trop court (6 caractères minimum).";
  if (m.includes("failed to fetch")) return "Pas de connexion internet.";
  return e?.message || "Une erreur est survenue.";
}

// ---------------------------------------------------------------------------
// Chargement
// ---------------------------------------------------------------------------
export async function loadBase() {
  const [acc, cat, prof, rec] = await Promise.all([
    supabase.from("accounts").select("id,name,balance,account_type,currency_code").eq("is_active", true).order("display_order").order("id"),
    supabase.from("categories").select("id,name,category_type,icon_name,color,is_essential").eq("is_active", true).order("display_order"),
    supabase.from("user_profiles").select("monthly_income,onboarding_done").maybeSingle(),
    supabase.from("recurring_transactions")
      .select("id,title,amount,transaction_type,frequency_type,repeat_interval,next_due_date,account_id,category_id,category:categories(name,icon_name,category_type)")
      .eq("is_active", true).order("next_due_date"),
  ]);
  fail(acc.error, "Impossible de charger tes comptes.");
  fail(cat.error, "Impossible de charger tes catégories.");
  state.accounts = acc.data || [];
  state.categories = cat.data || [];
  state.profile = prof.data || null;
  state.recurring = rec.error ? [] : (rec.data || []);
}

/** Génère les opérations récurrentes arrivées à échéance (une fois par ouverture). */
export async function processRecurring() {
  const { error } = await supabase.rpc("process_recurring_transactions");
  if (error) console.warn("[récurrences]", error);
}

const summaryKey = () => `bm_summary_${state.user?.id}`;

/** Résumé du mois en cache (affichage instantané avant le réseau). */
export function cachedSummary() {
  try { return JSON.parse(localStorage.getItem(summaryKey()) || "null"); } catch { return null; }
}

export async function loadSummary() {
  try {
    const data = await invoke({ mode: "summary" });
    state.summary = data;
    state.summaryError = false;
    try { localStorage.setItem(summaryKey(), JSON.stringify(data)); } catch { /* plein */ }
  } catch (e) {
    console.error("[summary]", e);
    state.summaryError = true;
    state.summary ??= cachedSummary();
  }
}

async function invoke(body) {
  const { data, error } = await supabase.functions.invoke("copilot", { body });
  if (error) {
    let msg = error.message;
    let status = error.context?.status;
    let needKey = false;
    try { const j = await error.context.json(); msg = j.error || msg; needKey = !!j.needKey; } catch { /* non JSON */ }
    const err = new Error(msg);
    err.status = status;
    err.needKey = needKey;
    throw err;
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------
const TX_COLS = "id,title,amount,transaction_type,date,notes,account_id,category_id,is_recurring,recurring_transaction_id,category:categories(name,icon_name,category_type)";

/** Liste : un mois donné (« 2026-12 »), ou recherche texte sur tout l'historique. */
export async function listTransactions({ ym = null, search = "", limit = 300 } = {}) {
  let q = supabase.from("transactions").select(TX_COLS).order("date", { ascending: false }).order("id", { ascending: false }).limit(limit);
  if (search.trim()) {
    q = q.ilike("title", `%${search.trim().replace(/[%_]/g, "")}%`);
  } else if (ym) {
    const [y, m] = ym.split("-").map(Number);
    const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
    q = q.gte("date", `${ym}-01T00:00:00Z`).lt("date", `${next}-01T00:00:00Z`);
  }
  const { data, error } = await q;
  fail(error, "Impossible de charger l'historique.");
  return data || [];
}

// Midi UTC : la date reste la même quel que soit le fuseau du téléphone.
const noonUtc = (isoDay) => `${isoDay}T12:00:00Z`;

export async function createTransaction({ accountId, title, amount, type, date, categoryId, notes }) {
  const { error } = await supabase.rpc("create_transaction", {
    p_account_id: accountId, p_title: title, p_amount: amount, p_type: type,
    p_date: noonUtc(date), p_category_id: categoryId ?? null, p_notes: notes || null,
  });
  fail(error, "L'enregistrement a échoué.");
}

export async function updateTransaction(id, { accountId, title, amount, type, date, categoryId, notes, isRecurring = false, recurringId = null }) {
  const { error } = await supabase.rpc("update_transaction", {
    p_id: id, p_account_id: accountId, p_title: title, p_amount: amount, p_type: type,
    p_date: noonUtc(date), p_category_id: categoryId ?? null, p_notes: notes || null,
    p_is_recurring: isRecurring, p_recurring_id: recurringId,
  });
  fail(error, "La modification a échoué.");
}

export async function deleteTransaction(id) {
  const { error } = await supabase.rpc("delete_transaction", { p_id: id });
  fail(error, "La suppression a échoué.");
}

// ---------------------------------------------------------------------------
// Récurrences (« revient chaque mois »)
// ---------------------------------------------------------------------------
export async function createRecurring({ accountId, title, amount, type, date, categoryId, frequency }) {
  const { error } = await supabase.from("recurring_transactions").insert({
    title, amount, account_id: accountId, category_id: categoryId ?? null,
    frequency_type: frequency, repeat_interval: 1, start_date: date, next_due_date: date,
    transaction_type: type, is_active: true,
  });
  fail(error, "Impossible de créer la récurrence.");
}

export async function updateRecurringAmount(id, amount) {
  const { error } = await supabase.from("recurring_transactions").update({ amount }).eq("id", id);
  fail(error, "La modification a échoué.");
}

export async function stopRecurring(id) {
  const { error } = await supabase.from("recurring_transactions").update({ is_active: false }).eq("id", id);
  fail(error, "Impossible d'arrêter la récurrence.");
}

// ---------------------------------------------------------------------------
// Comptes
// ---------------------------------------------------------------------------
export async function createAccount({ name, type = "CHECKING", balance = 0 }) {
  const { error } = await supabase.from("accounts").insert({
    name, account_type: type, balance, initial_capital: balance, display_order: state.accounts.length,
  });
  fail(error, "Impossible de créer le compte.");
}

export async function transfer(fromId, toId, amount) {
  const { error } = await supabase.rpc("transfer_between_accounts", { p_from_id: fromId, p_to_id: toId, p_amount: amount });
  fail(error, "Le virement a échoué.");
}

/** Recale le solde sur le solde réel (vu sur l'appli de la banque). */
export async function correctBalance(accountId, realBalance) {
  const { error } = await supabase.rpc("regularize_account", { p_account_id: accountId, p_real_balance: realBalance, p_note: "Corrigé depuis le mobile" });
  fail(error, "Impossible de corriger le solde.");
}

// ---------------------------------------------------------------------------
// Budgets (mensuels)
// ---------------------------------------------------------------------------
export async function saveBudget({ id = null, categoryId, amount }) {
  const { error } = id
    ? await supabase.from("budgets").update({ budget_limit: amount }).eq("id", id)
    : await supabase.from("budgets").insert({ category_id: categoryId, period_type: "MONTHLY", budget_limit: amount });
  fail(error, "Impossible d'enregistrer le budget.");
}

export async function deleteBudget(id) {
  const { error } = await supabase.from("budgets").delete().eq("id", id);
  fail(error, "Impossible de supprimer le budget.");
}

export async function suggestBudgets() {
  return invoke({ mode: "suggest" });
}

// ---------------------------------------------------------------------------
// Objectifs d'épargne
// ---------------------------------------------------------------------------
export async function createObjective({ title, target, date, saved = 0 }) {
  const { error } = await supabase.from("objectives").insert({
    title, type: "SAVINGS", target_amount: target, target_date: date || null, saved_amount: saved,
  });
  fail(error, "Impossible de créer l'objectif.");
}

export async function updateObjective(id, fields) {
  const { error } = await supabase.from("objectives").update(fields).eq("id", id);
  fail(error, "Impossible de modifier l'objectif.");
}

// ---------------------------------------------------------------------------
// Profil
// ---------------------------------------------------------------------------
export async function saveProfile(fields) {
  const { error } = await supabase.from("user_profiles")
    .upsert({ user_id: state.user.id, ...fields }, { onConflict: "user_id" });
  fail(error, "Impossible d'enregistrer ton profil.");
}

// ---------------------------------------------------------------------------
// Copilote
// ---------------------------------------------------------------------------
// La clé Gemini de l'utilisateur reste sur CE téléphone (même nom que l'ancienne
// PWA : ceux qui l'avaient déjà saisie n'ont rien à refaire). Envoyée à chaque
// message, jamais stockée côté serveur.
const KEY_STORE = "bm_gemini_key";
export const geminiKey = {
  get() { try { return localStorage.getItem(KEY_STORE) || ""; } catch { return ""; } },
  set(k) { try { k ? localStorage.setItem(KEY_STORE, k) : localStorage.removeItem(KEY_STORE); } catch { /* indisponible */ } },
};

export async function askCopilot(history, question) {
  return invoke({ mode: "chat", history, question, geminiKey: geminiKey.get() || undefined });
}
