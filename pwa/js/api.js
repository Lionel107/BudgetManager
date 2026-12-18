// Accès aux données : Supabase (RLS = chacun ne voit que ses données) + état partagé.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { cycleBounds, cycleKeyOf, shiftKey } from "./cycle.js";

const cfg = window.SUPABASE_CONFIG;
export const supabase = createClient(cfg.url, cfg.anonKey);

/** État partagé par tous les écrans. */
export const state = {
  user: null,
  profile: null,
  accounts: [],
  categories: [],
  recurring: [],
  longBudgets: [],      // [{ id, title, category_id }] pour les listes ; les chiffres viennent du résumé
  bankPending: [],      // opérations lues à la banque, à valider
  bankProblem: null,    // "EXPIRED" : accord bancaire à renouveler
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
  const [acc, cat, prof, rec, longs, bank] = await Promise.all([
    supabase.from("accounts").select("id,name,balance,account_type,currency_code").eq("is_active", true).order("display_order").order("id"),
    supabase.from("categories").select("id,name,category_type,icon_name,color,is_essential").eq("is_active", true).order("display_order"),
    supabase.from("user_profiles").select("monthly_income,onboarding_done,cycle_start_day").maybeSingle(),
    supabase.from("recurring_transactions")
      .select("id,title,amount,transaction_type,frequency_type,repeat_interval,next_due_date,account_id,category_id,category:categories(name,icon_name,category_type)")
      .eq("is_active", true).order("next_due_date"),
    supabase.from("long_budgets").select("id,title,category_id,recurring_transaction_id,final_recurring_id").eq("is_active", true).order("created_at"),
    supabase.from("bank_operations").select("id,account_id,date,amount,type,label").eq("status", "pending").order("date", { ascending: false }).order("id").limit(300),
  ]);
  fail(acc.error, "Impossible de charger tes comptes.");
  fail(cat.error, "Impossible de charger tes catégories.");
  state.accounts = acc.data || [];
  state.categories = cat.data || [];
  state.profile = prof.data || null;
  state.recurring = rec.error ? [] : (rec.data || []);
  state.longBudgets = longs.error ? [] : (longs.data || []);
  state.bankPending = bank.error ? [] : (bank.data || []);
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
const TX_COLS = "id,title,amount,transaction_type,date,notes,account_id,category_id,is_recurring,recurring_transaction_id,long_budget_id,category:categories(name,icon_name,category_type)";

/** Liste : un mois donné (« 2026-12 »), ou recherche texte sur tout l'historique. */
/** Toutes les lignes d'une requête : PostgREST en rend 1 000 au plus à la fois. */
export async function allRows(make, msg = "Impossible de charger tes données.", max = 20000) {
  const out = [];
  for (let from = 0; from < max; from += 1000) {
    const { data, error } = await make().range(from, from + 999);
    fail(error, msg);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

export async function listTransactions({ ym = null, search = "", limit = 300 } = {}) {
  if (limit > 1000) return (await allRows(() => txQuery({ ym, search }), "Impossible de charger l'historique.", limit)).slice(0, limit);
  const { data, error } = await txQuery({ ym, search }).limit(limit);
  fail(error, "Impossible de charger l'historique.");
  return data || [];
}

function txQuery({ ym, search }) {
  let q = supabase.from("transactions").select(TX_COLS).order("date", { ascending: false }).order("id", { ascending: false });
  if (search.trim()) {
    q = q.ilike("title", `%${search.trim().replace(/[%_]/g, "")}%`);
  } else if (ym) {
    // « ym » = mois budgétaire (il commence le jour de la paie)
    const b = cycleBounds(ym);
    q = q.gte("date", b.start.toISOString()).lt("date", b.end.toISOString());
  }
  return q;
}

/**
 * Revenus et dépenses par mois sur les [n] mois qui finissent par [endYm]
 * (virements exclus). Sert aux graphiques.
 */
export async function monthlyTotals(endYm, n = 6) {
  const months = [];
  for (let i = n - 1; i >= 0; i--) months.push(shiftKey(endYm, -i));
  const data = await allRows(() => supabase.from("transactions")
    .select("id,amount,transaction_type,date")
    .in("transaction_type", ["INCOME", "EXPENSE"])
    .gte("date", cycleBounds(months[0]).start.toISOString()).lt("date", cycleBounds(endYm).end.toISOString())
    .order("id"), "Impossible de charger les graphiques.");
  const by = Object.fromEntries(months.map((k) => [k, { ym: k, income: 0, expense: 0 }]));
  for (const t of data || []) {
    const row = by[cycleKeyOf(t.date)];
    if (row) row[t.transaction_type === "INCOME" ? "income" : "expense"] += Number(t.amount) || 0;
  }
  return months.map((k) => by[k]);
}

// ---------------------------------------------------------------------------
// Catégories
// ---------------------------------------------------------------------------
const CAT_COLORS = ["#0fb985", "#06b6d4", "#6366f1", "#f59e0b", "#ec4899", "#8b5cf6", "#14b8a6", "#f97316"];

/** Nouvelle catégorie (l'emoji choisi est rangé dans icon_name). Renvoie la catégorie créée. */
export async function createCategory({ name, type, emoji, essential = false }) {
  const clean = name.trim().slice(0, 40);
  const dup = state.categories.find((c) => c.category_type === type && c.name.toLowerCase() === clean.toLowerCase());
  if (dup) return dup;
  const { data, error } = await supabase.from("categories").insert({
    name: clean, category_type: type, icon_name: emoji || null, is_essential: essential,
    color: CAT_COLORS[state.categories.length % CAT_COLORS.length], display_order: 100 + state.categories.length,
  }).select("id,name,category_type,icon_name,color,is_essential").single();
  fail(error, "Impossible de créer la catégorie.");
  state.categories.push(data);
  return data;
}

// Midi UTC : la date reste la même quel que soit le fuseau du téléphone.
const noonUtc = (isoDay) => `${isoDay}T12:00:00Z`;

export async function createTransaction({ accountId, title, amount, type, date, categoryId, notes, longBudgetId = null }) {
  const { data: id, error } = await supabase.rpc("create_transaction", {
    p_account_id: accountId, p_title: title, p_amount: amount, p_type: type,
    p_date: noonUtc(date), p_category_id: categoryId ?? null, p_notes: notes || null,
  });
  fail(error, "L'enregistrement a échoué.");
  if (longBudgetId && id) await setLongBudget(id, longBudgetId);
  return id;
}

/** Rattache (ou détache, avec null) une opération à un budget long terme. */
export async function setLongBudget(txId, longBudgetId) {
  const { error } = await supabase.from("transactions").update({ long_budget_id: longBudgetId || null }).eq("id", txId);
  fail(error, "Impossible de rattacher l'opération au budget long terme.");
}

export async function updateTransaction(id, { accountId, title, amount, type, date, categoryId, notes, isRecurring = false, recurringId = null, longBudgetId }) {
  const { error } = await supabase.rpc("update_transaction", {
    p_id: id, p_account_id: accountId, p_title: title, p_amount: amount, p_type: type,
    p_date: noonUtc(date), p_category_id: categoryId ?? null, p_notes: notes || null,
    p_is_recurring: isRecurring, p_recurring_id: recurringId,
  });
  fail(error, "La modification a échoué.");
  if (longBudgetId !== undefined) await setLongBudget(id, longBudgetId);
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

/** [image] : { mime, data (base64) } — photo d'un ticket, lue par Gemini (jamais stockée). */
// Le modèle qui a répondu la dernière fois est essayé en premier (pas de temps perdu sur un modèle saturé).
const MODEL_STORE = "bm_ai_model";
export async function askCopilot(history, question, image = null) {
  const model = localStorage.getItem(MODEL_STORE) || undefined;
  const data = await invoke({ mode: "chat", history, question, model, geminiKey: geminiKey.get() || undefined, ...(image ? { image } : {}) });
  if (data?.model) localStorage.setItem(MODEL_STORE, data.model);
  return data;
}

// ---------------------------------------------------------------------------
// Notifications push (le copilote vient vers toi)
// ---------------------------------------------------------------------------
const b64ToBytes = (s) => {
  const raw = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

/** "unsupported" | "ios-install" (iPhone : ajouter à l'écran d'accueil d'abord) | "denied" | "on" | "off". */
export async function pushStatus() {
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return ios && !standalone ? "ios-install" : "unsupported";
  }
  if (Notification.permission === "denied") return "denied";
  const reg = await navigator.serviceWorker.ready;
  return (await reg.pushManager.getSubscription()) ? "on" : "off";
}

export async function enablePush(evening = true) {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notifications refusées. Tu peux les autoriser dans les réglages du téléphone.");
  const { data, error } = await supabase.functions.invoke("notify", { body: { mode: "vapid" } });
  if (error || !data?.publicKey) throw new Error("Notifications pas encore disponibles côté serveur.");
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription()
    ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(data.publicKey) });
  const j = sub.toJSON();
  const { error: e2 } = await supabase.rpc("save_push_subscription", { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_evening: evening });
  fail(e2, "Impossible d'activer les notifications.");
}

export async function disablePush() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;
  await supabase.from("push_subscriptions").delete().eq("endpoint", sub.endpoint);
  await sub.unsubscribe();
}

export async function setEveningReminder(on) {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;
  const { error } = await supabase.from("push_subscriptions").update({ evening: on }).eq("endpoint", sub.endpoint);
  fail(error, "Impossible d'enregistrer ce réglage.");
}

export async function eveningReminder() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return true;
  const { data } = await supabase.from("push_subscriptions").select("evening").eq("endpoint", sub.endpoint).maybeSingle();
  return data?.evening ?? true;
}

/** Récap d'un mois (« AAAA-MM »). La clé, si présente, sert seulement à la phrase de fin. */
export async function loadRecap(ym) {
  return invoke({ mode: "recap", ym, geminiKey: geminiKey.get() || undefined });
}

/** Exécute une action de l'agent validée par un bouton (Confirmer / Annuler). Pas d'IA, pas de clé. */
export async function runAction(action) {
  return invoke({ mode: "action", action });
}

/**
 * Applique un plan proposé par le copilote (après validation et retouches de
 * l'utilisateur) : revenu, budgets (création ou mise à jour), objectifs.
 */
export async function applyPlan(plan) {
  if (plan.monthlyIncome > 0) await saveProfile({ monthly_income: plan.monthlyIncome });
  const current = new Map((state.summary?.budgets || []).filter((b) => b.period === "MONTHLY").map((b) => [b.categoryId, b.id]));
  for (const b of plan.budgets) {
    await saveBudget({ id: current.get(b.categoryId) ?? null, categoryId: b.categoryId, amount: b.amount });
  }
  for (const o of plan.objectives) {
    if (o.id) await updateObjective(o.id, { title: o.title, target_amount: o.target, target_date: o.date || null });
    else await createObjective({ title: o.title, target: o.target, date: o.date, saved: o.saved || 0 });
  }
}

// ---------------------------------------------------------------------------
// Budgets long terme (crédit, paiement en plusieurs fois, enveloppe projet)
// ---------------------------------------------------------------------------
const FREQ_STEP = { MONTHLY: [0, 1, 0], WEEKLY: [7, 0, 0], YEARLY: [0, 0, 1] };
/** Date de la n-ième échéance après [iso] (n = 0 : la première). */
export function nthDue(iso, freq, n) {
  const d = new Date(iso + "T12:00:00Z");
  const [days, months, years] = FREQ_STEP[freq] || FREQ_STEP.MONTHLY;
  d.setUTCDate(d.getUTCDate() + days * n);
  d.setUTCMonth(d.getUTCMonth() + months * n);
  d.setUTCFullYear(d.getUTCFullYear() + years * n);
  return d.toISOString().slice(0, 10);
}

/**
 * [installment] facultatif : { amount, frequency, nextDate, accountId } → crée la charge fixe
 * qui prélève automatiquement jusqu'à ce que tout soit payé.
 */
export async function createLongBudget({ title, total, alreadyPaid = 0, dueDate = null, categoryId = null, installment = null }) {
  let recId = null, finalId = null, due = dueDate || null;
  if (installment) {
    const plan = splitInstallments(total - alreadyPaid, installment.amount);
    const n = plan.full;
    installment = { ...installment, amount: plan.amount };
    const end = nthDue(installment.nextDate, installment.frequency, n - 1);
    const { data, error } = await supabase.from("recurring_transactions").insert({
      title, amount: installment.amount, account_id: installment.accountId, category_id: categoryId,
      frequency_type: installment.frequency, repeat_interval: 1, start_date: installment.nextDate,
      next_due_date: installment.nextDate, end_date: end, transaction_type: "EXPENSE", is_active: true,
    }).select("id").single();
    fail(error, "Impossible de créer les prélèvements.");
    recId = data.id;
    let last = end;
    if (plan.rest) { // dernière échéance plus petite : un seul prélèvement
      last = nthDue(installment.nextDate, installment.frequency, n);
      const { data: fin, error: e2 } = await supabase.from("recurring_transactions").insert({
        title, amount: plan.rest, account_id: installment.accountId, category_id: categoryId,
        frequency_type: installment.frequency, repeat_interval: 1, start_date: last, next_due_date: last, end_date: last,
        transaction_type: "EXPENSE", is_active: true,
      }).select("id").single();
      fail(e2, "Impossible de créer la dernière échéance.");
      finalId = fin.id;
    }
    due = due || last;
  }
  const { error } = await supabase.from("long_budgets").insert({
    title, total_amount: total, already_paid: alreadyPaid, due_date: due, category_id: categoryId, recurring_transaction_id: recId,
    ...(finalId ? { final_recurring_id: finalId } : {}),
  });
  fail(error, "Impossible de créer le budget long terme.");
  if (recId) await processRecurring();
}

export async function updateLongBudget(id, fields) {
  const { error } = await supabase.from("long_budgets").update(fields).eq("id", id);
  fail(error, "Impossible de modifier le budget long terme.");
}

/** 1 000 € à 300 € → { full: 3, amount: 300, rest: 100 } : jamais plus que ce qui reste dû. */
export function splitInstallments(rest, amount) {
  const r = Math.round(rest * 100) / 100;
  if (amount >= r) return { full: 1, amount: r, rest: 0 };
  const full = Math.floor((r + 0.004) / amount);
  const left = Math.round((r - full * amount) * 100) / 100;
  return { full, amount, rest: left >= 0.01 ? left : 0 };
}

/** Supprime (masque) le budget long terme et arrête ses prélèvements. */
export async function deleteLongBudget(lb) {
  const { error } = await supabase.from("long_budgets").update({ is_active: false }).eq("id", lb.id);
  fail(error, "Impossible de supprimer le budget long terme.");
  const row = state.longBudgets.find((x) => x.id === lb.id);
  for (const rec of [row?.recurring_transaction_id, row?.final_recurring_id].filter(Boolean)) await stopRecurring(rec);
}
