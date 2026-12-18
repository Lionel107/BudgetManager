// Accueil : UNE réponse en 2 secondes — « combien il me reste ce mois-ci ? ».
// Puis : ce qui mérite attention, mes comptes, mes dernières opérations.
import { state, listTransactions, createAccount, transfer, correctBalance } from "../api.js";
import { $, $$, esc, eur, catEmoji, dayLabel, parseAmount, openSheet, closeSheet, toast, busy } from "../ui.js";
import { currentKey } from "../cycle.js";
import { openAdd, dataChanged } from "./add.js";
import { bankCard, openBankCard } from "./bank.js";
import { openRecap, previousYm, recapSeen, daysIntoCycle, cycleName } from "./recap.js";

const SHOW_KEY = "bm_show_balances";
let showBalances = localStorage.getItem(SHOW_KEY) === "1";
let recent = [];

const ACCOUNT_TYPES = [["CHECKING", "Compte courant"], ["SAVINGS", "Épargne"], ["CASH", "Espèces"], ["CREDIT_CARD", "Carte de crédit"]];

export async function loadHome() {
  recent = (await listTransactions({ ym: currentKey(), limit: 5 })).filter((t) => t.transaction_type !== "TRANSFER").slice(0, 5);
}

export function renderHome(el, { goHistory }) {
  const s = state.summary;
  const cm = s?.currentMonth;
  const hello = greeting();

  let hero;
  if (!cm) {
    hero = `<div class="hero"><p class="hero-label">Il te reste ce mois-ci</p>
      <p class="hero-num muted">${state.summaryError ? "—" : `<span class="skeleton"></span>`}</p>
      ${state.summaryError ? `<p class="hero-sub">Calcul indisponible pour le moment.</p>` : ""}</div>`;
  } else {
    const neg = cm.margin < 0;
    const pct = Math.round((s.dayOfMonth / s.daysInMonth) * 100);
    const hasBudgets = (s.budgets || []).some((b) => b.period === "MONTHLY");
    hero = `
      <div class="hero ${neg ? "neg" : ""}">
        <p class="hero-label">${neg ? "Ce mois-ci, il te manque" : "Il te reste ce mois-ci"}</p>
        <p class="hero-num">${eur(Math.abs(cm.margin))}</p>
        <p class="hero-sub">${cm.fixedChargesStillDue > 0 ? `après ${eur(cm.fixedChargesStillDue)} de charges fixes à venir` : "charges fixes du mois déjà payées"}</p>
        ${hasBudgets && !neg ? `<p class="hero-sub">dont <strong>${eur(Math.max(0, cm.availableToSpend))}</strong> libres une fois tes budgets réservés</p>` : ""}
        <div class="month-bar" aria-label="Avancement du mois"><i style="width:${pct}%"></i></div>
        <p class="hero-foot"><span>${eur(cm.expenses)} dépensés</span><span>jour ${s.dayOfMonth}/${s.daysInMonth}</span></p>
      </div>`;
  }

  const alerts = (s?.alerts || []).slice(0, 2);
  const alertHtml = s ? (alerts.length
    ? alerts.map((a) => `<div class="note warn">⚠️ ${esc(a)}</div>`).join("")
    : `<div class="note ok">✓ Tout est dans les clous ce mois-ci.</div>`) : "";

  const total = state.accounts.reduce((sum, a) => sum + Number(a.balance || 0), 0);
  const accountsHtml = state.accounts.map((a) => `
    <button class="row-btn" data-acc="${a.id}">
      <span class="row-main"><strong>${esc(a.name)}</strong>${typeLabel(a.account_type) && typeLabel(a.account_type) !== a.name ? `<small>${typeLabel(a.account_type)}</small>` : ""}</span>
      <span class="bal ${showBalances ? "" : "masked"}">${showBalances ? eur(a.balance) : "•••••"}</span>
    </button>`).join("");

  const recentHtml = recent.length ? recent.map((t) => txRow(t)).join("")
    : `<p class="empty">Aucune opération ce mois-ci.<br>Touche <strong>+</strong> pour ajouter ta première dépense.</p>`;

  el.innerHTML = `
    <header class="page-head">
      <div><p class="muted">${hello}</p><h1>${s ? cap(s.month) : "Ce mois-ci"}</h1>${s?.period ? `<p class="muted small">${esc(s.period)}</p>` : ""}</div>
      <button class="avatar" data-settings aria-label="Réglages">${esc((state.user?.email || "?")[0].toUpperCase())}</button>
    </header>
    ${hero}
    ${bankCard()}
    ${recapCard()}
    ${alertHtml}
    <section class="card">
      <div class="card-head">
        <h3>Mes comptes</h3>
        <button class="chip-btn" data-eye>${showBalances ? "Masquer" : "Afficher"}</button>
      </div>
      ${accountsHtml}
      ${state.accounts.length > 1 ? `<div class="row total"><span>Total</span><span class="bal ${showBalances ? "" : "masked"}">${showBalances ? eur(total) : "•••••"}</span></div>` : ""}
      <div class="btn-row">
        ${state.accounts.length > 1 ? `<button class="btn small ghost" data-transfer>⇄ Virement</button>` : ""}
        <button class="btn small ghost" data-new-acc>+ Compte</button>
      </div>
    </section>
    <section class="card">
      <div class="card-head"><h3>Dernières opérations</h3><button class="chip-btn" data-all>Tout voir</button></div>
      ${recentHtml}
    </section>`;

  $("[data-eye]", el).onclick = () => {
    showBalances = !showBalances;
    localStorage.setItem(SHOW_KEY, showBalances ? "1" : "0");
    renderHome(el, { goHistory });
  };
  $("[data-all]", el).onclick = goHistory;
  $("[data-recap]", el)?.addEventListener("click", () => openRecap(previousYm()));
  $$("[data-bank-card]", el).forEach((b) => b.onclick = () => openBankCard(b));
  $("[data-new-acc]", el).onclick = () => openNewAccount();
  $("[data-transfer]", el)?.addEventListener("click", () => openTransfer());
  $$("[data-acc]", el).forEach((b) => b.onclick = () => openAccount(state.accounts.find((a) => a.id === Number(b.dataset.acc))));
  $$("[data-tx]", el).forEach((b) => b.onclick = () => openAdd({ tx: recent.find((t) => t.id === Number(b.dataset.tx)) }));
}

/** Ligne d'opération (partagée avec l'historique). */
export function txRow(t, { withDate = true } = {}) {
  const inc = t.transaction_type === "INCOME";
  const tr = t.transaction_type === "TRANSFER";
  const cat = t.category ? { ...t.category } : null;
  // Sous-titre : date · catégorie (sauf si le titre EST la catégorie) · 🔁
  const sub = [withDate ? dayLabel(t.date) : "", cat && cat.name !== t.title ? esc(cat.name) : "", t.is_recurring ? "🔁" : "", t.long_budget_id ? "📆" : ""]
    .filter(Boolean).join(" · ");
  const note = t.notes ? `<small class="tx-note">💬 ${esc(t.notes)}</small>` : "";
  return `
    <button class="row-btn" ${tr ? "disabled" : `data-tx="${t.id}"`}>
      <span class="ico">${tr ? "⇄" : catEmoji(cat)}</span>
      <span class="row-main"><strong>${esc(t.title)}</strong>${sub ? `<small>${sub}</small>` : ""}${note}</span>
      <span class="amt ${inc ? "inc" : tr ? "" : "exp"}">${inc ? "+" : tr ? "" : "−"}${eur(t.amount)}</span>
    </button>`;
}

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? "Bonne nuit" : h < 18 ? "Bonjour 👋" : "Bonsoir 👋";
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const typeLabel = (t) => (ACCOUNT_TYPES.find(([k]) => k === t) || [, ""])[1];

// ---------------------------------------------------------------------------
// Comptes
// ---------------------------------------------------------------------------
function openAccount(a) {
  openSheet(`
    <h2>${esc(a.name)}</h2>
    <p class="big-num">${eur(a.balance)}</p>
    <p class="muted">Le solde ne correspond pas à celui de ta banque ? Corrige-le : l'écart ne comptera ni comme une dépense ni comme un revenu.</p>
    <label>Solde réel aujourd'hui</label>
    <input id="a-real" inputmode="decimal" placeholder="${esc(String(a.balance).replace(".", ","))}" />
    <button class="btn" id="a-fix">Corriger le solde</button>
    ${state.accounts.length > 1 ? `<button class="btn ghost" id="a-tr">⇄ Faire un virement depuis ce compte</button>` : ""}`,
  (el) => {
    $("#a-fix", el).onclick = (e) => busy(e.currentTarget, async () => {
      const v = parseAmount($("#a-real", el).value);
      if (!Number.isFinite(v)) { toast("Indique le solde réel.", "err"); return; }
      await correctBalance(a.id, v);
      toast("Solde corrigé ✓"); closeSheet(); dataChanged();
    });
    $("#a-tr", el)?.addEventListener("click", () => openTransfer(a.id));
  });
}

export function openNewAccount() {
  openSheet(`
    <h2>Nouveau compte</h2>
    <label>Nom</label>
    <input id="n-name" maxlength="40" placeholder="Ex. Livret A" />
    <label>Type</label>
    <div class="seg wrap" id="n-type">${ACCOUNT_TYPES.map(([k, l], i) => `<button data-k="${k}" class="${i === 0 ? "on" : ""}">${l}</button>`).join("")}</div>
    <label>Solde actuel</label>
    <input id="n-bal" inputmode="decimal" placeholder="0" />
    <button class="btn" id="n-save">Créer le compte</button>`,
  (el) => {
    let type = "CHECKING";
    $$("[data-k]", el).forEach((b) => b.onclick = () => { type = b.dataset.k; $$("[data-k]", el).forEach((x) => x.classList.toggle("on", x === b)); });
    $("#n-save", el).onclick = (e) => busy(e.currentTarget, async () => {
      const name = $("#n-name", el).value.trim();
      if (!name) { toast("Donne un nom au compte.", "err"); return; }
      const bal = parseAmount($("#n-bal", el).value);
      await createAccount({ name, type, balance: Number.isFinite(bal) ? bal : 0 });
      toast("Compte créé ✓"); closeSheet(); dataChanged();
    });
  });
}

function openTransfer(fromId = state.accounts[0]?.id) {
  const opts = (sel) => state.accounts.map((a) => `<option value="${a.id}" ${a.id === sel ? "selected" : ""}>${esc(a.name)}</option>`).join("");
  const toId = state.accounts.find((a) => a.id !== fromId)?.id;
  openSheet(`
    <h2>Virement</h2>
    <label>De</label><select id="t-from">${opts(fromId)}</select>
    <label>Vers</label><select id="t-to">${opts(toId)}</select>
    <label>Montant</label><input id="t-amt" inputmode="decimal" placeholder="0" />
    <button class="btn" id="t-go">Virer</button>`,
  (el) => {
    $("#t-go", el).onclick = (e) => busy(e.currentTarget, async () => {
      const from = Number($("#t-from", el).value), to = Number($("#t-to", el).value);
      const amt = parseAmount($("#t-amt", el).value);
      if (from === to) { toast("Choisis deux comptes différents.", "err"); return; }
      if (!(amt > 0)) { toast("Indique un montant.", "err"); return; }
      await transfer(from, to, amt);
      toast("Virement fait ✓"); closeSheet(); dataChanged();
    });
  });
}

/** Les 10 premiers jours du mois budgétaire (à partir du jour de paie) : « Ton récap de <mois dernier> est prêt ». */
function recapCard() {
  if (daysIntoCycle() > 9) return "";
  const ym = previousYm();
  const name = cycleName(ym).split(" ")[0];
  const seen = recapSeen(ym);
  return `
    <button class="recap-card ${seen ? "seen" : ""}" data-recap>
      <span class="ico">🎁</span>
      <span class="row-main"><strong>${seen ? `Revoir ton récap de ${name}` : `Ton récap de ${name} est prêt !`}</strong>
        <small>${seen ? "Tes chiffres du mois en un coup d'œil" : "Ta catégorie n°1, ta plus grosse dépense, ton épargne…"}</small></span>
      <span class="chev">›</span>
    </button>`;
}
