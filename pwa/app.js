// Budget Manager — app mobile (PWA). Point d'entrée : connexion, premier lancement,
// onglets, rafraîchissement. Chaque écran vit dans js/views/.
import { supabase, state, loadBase, loadSummary, cachedSummary, processRecurring, authError, saveProfile, createAccount } from "./js/api.js";
import { $, $$, esc, parseAmount, closeSheet, openSheet, toast, busy } from "./js/ui.js";
import { openAdd } from "./js/views/add.js";
import { loadHome, renderHome } from "./js/views/home.js";
import { loadHistory, renderHistory } from "./js/views/history.js";
import { renderBudget } from "./js/views/budget.js";
import { loadChat, clearChat, renderCopilot } from "./js/views/copilot.js";

const show = (el) => el.classList.remove("hidden");
const hide = (el) => el.classList.add("hidden");

let tab = "home";
let startedFor = null;   // id de l'utilisateur pour qui l'app est démarrée
let lastRefresh = 0;

// ===================== CONNEXION =====================
let signUp = false;
$("#auth-toggle").onclick = () => {
  signUp = !signUp;
  $("#auth-sub").textContent = signUp ? "Crée ton compte en 10 secondes" : "Content de te revoir 👋";
  $("#auth-btn").textContent = signUp ? "Créer mon compte" : "Se connecter";
  $("#auth-toggle").innerHTML = signUp ? "Déjà un compte ? <strong>Se connecter</strong>" : "Pas encore de compte ? <strong>En créer un</strong>";
  $("#password").autocomplete = signUp ? "new-password" : "current-password";
};

$("#auth-form").onsubmit = (e) => {
  e.preventDefault();
  busy($("#auth-btn"), async () => {
    const email = $("#email").value.trim();
    const password = $("#password").value;
    try {
      if (signUp) {
        const { data, error } = await supabase.auth.signUp({ email, password });
        if (error) throw error;
        // Sans confirmation d'e-mail, la session arrive directement.
        if (!data.session) toast("Compte créé ! Confirme ton e-mail puis connecte-toi.");
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (err) {
      throw new Error(authError(err));
    }
  });
};

// ===================== ONGLETS =====================
const views = {
  home: (el) => renderHome(el, { goHistory: () => go("history") }),
  history: renderHistory,
  budget: renderBudget,
  copilot: renderCopilot,
};

async function go(name) {
  tab = name;
  $$("#tabbar [data-tab]").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  document.body.classList.toggle("chat-mode", name === "copilot");
  if (name === "history") await loadHistory();
  render();
  window.scrollTo(0, 0);
}

function render() {
  if (!startedFor || !state.accounts.length) return;
  views[tab]($("#view"));
}

$$("#tabbar [data-tab]").forEach((b) => b.onclick = () => go(b.dataset.tab));
$("#add-btn").onclick = () => openAdd();
$("#scrim").onclick = closeSheet;

/** Recharge tout (après une saisie, au retour dans l'app…). */
async function refresh() {
  lastRefresh = Date.now();
  try {
    await Promise.all([loadBase(), loadSummary(), loadHome(), tab === "history" ? loadHistory() : null]);
  } catch (e) {
    toast(e.message, "err");
  }
  render();
}
document.addEventListener("data-changed", refresh);

// Retour dans l'app après un moment : les chiffres ont pu changer (PC, minuit…).
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && startedFor && Date.now() - lastRefresh > 60_000) refresh();
});

// ===================== RÉGLAGES =====================
document.addEventListener("click", (e) => {
  if (!e.target.closest("[data-settings]")) return;
  const income = state.profile?.monthly_income;
  openSheet(`
    <h2>Réglages</h2>
    <p class="muted">${esc(state.user?.email || "")}</p>
    <label>Mon revenu mensuel</label>
    <input id="s-income" inputmode="decimal" placeholder="Ex. 2000" value="${income ? esc(String(income).replace(".", ",")) : ""}" />
    <p class="hint">Sert à calculer ce qu'il te reste tant que ton salaire du mois n'est pas tombé.</p>
    <button class="btn" id="s-save">Enregistrer</button>
    <button class="btn ghost danger-text" id="s-logout">Se déconnecter</button>
    <p class="hint center">Les fonctions avancées (export, catégories, analyses détaillées) sont dans l'application PC.</p>`,
  (el) => {
    $("#s-save", el).onclick = (ev) => busy(ev.currentTarget, async () => {
      const v = parseAmount($("#s-income", el).value);
      await saveProfile({ monthly_income: Number.isFinite(v) && v > 0 ? v : null });
      toast("Enregistré ✓"); closeSheet(); refresh();
    });
    $("#s-logout", el).onclick = async () => { closeSheet(); await supabase.auth.signOut(); };
  });
});

// ===================== PREMIER LANCEMENT =====================
// Deux questions, pas de formulaire : le reste se règle plus tard, si on veut.
function renderOnboarding() {
  hide($("#tabbar"));
  $("#view").innerHTML = `
    <div class="onboarding">
      <div class="logo">€</div>
      <h1>Bienvenue ! 👋</h1>
      <p class="muted">Deux questions et c'est parti.</p>
      <label>Combien as-tu sur ton compte en banque aujourd'hui ?</label>
      <div class="amount-field small"><input id="o-bal" inputmode="decimal" placeholder="0" /><span>€</span></div>
      <label>Combien gagnes-tu par mois ? <span class="muted">(facultatif)</span></label>
      <div class="amount-field small"><input id="o-inc" inputmode="decimal" placeholder="0" /><span>€</span></div>
      <p class="hint">Ça permet de te dire chaque mois combien il te reste. Tu pourras le changer dans les réglages.</p>
      <button class="btn" id="o-go">C'est parti</button>
    </div>`;
  $("#o-go").onclick = (e) => busy(e.currentTarget, async () => {
    const bal = parseAmount($("#o-bal").value);
    const inc = parseAmount($("#o-inc").value);
    await createAccount({ name: "Compte courant", type: "CHECKING", balance: Number.isFinite(bal) ? bal : 0 });
    await saveProfile({ monthly_income: inc > 0 ? inc : null, onboarding_done: true });
    await loadBase();
    await start();
    toast(`C'est prêt ! Touche + pour ta première dépense.`);
  });
}

// ===================== DÉMARRAGE =====================
async function start() {
  show($("#tabbar"));
  state.summary = cachedSummary();
  loadChat();
  await loadHome().catch(() => {});
  render();
  // Récurrences dues d'abord (loyer du jour…), puis les chiffres à jour.
  await processRecurring();
  await refresh();
}

async function route(session) {
  hide($("#loading"));
  if (!session) {
    startedFor = null;
    clearChat();
    hide($("#app")); show($("#auth"));
    return;
  }
  // Rafraîchissement de jeton : même utilisateur, rien à refaire.
  if (startedFor === session.user.id) return;
  startedFor = session.user.id;
  state.user = session.user;
  hide($("#auth")); show($("#app"));
  $("#view").innerHTML = `<div class="splash inline"><div class="logo">€</div></div>`;
  try {
    await loadBase();
  } catch (e) {
    $("#view").innerHTML = `<p class="empty">${esc(e.message)}</p><button class="btn" onclick="location.reload()">Réessayer</button>`;
    return;
  }
  if (!state.accounts.length) renderOnboarding();
  else await start();
}

supabase.auth.onAuthStateChange((_event, session) => { setTimeout(() => route(session), 0); });

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
