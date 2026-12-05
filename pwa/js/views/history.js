// Historique : un mois à la fois (flèches ‹ ›), regroupé par jour, avec recherche.
// Toucher une opération l'ouvre pour la modifier ou la supprimer.
import { listTransactions } from "../api.js";
import { $, $$, esc, eur, dayLabel, monthName, currentYm, toast } from "../ui.js";
import { openAdd } from "./add.js";
import { txRow } from "./home.js";

let ym = currentYm();
let search = "";
let items = [];
let searchTimer;

export async function loadHistory() {
  try { items = await listTransactions({ ym, search }); }
  catch (e) { items = []; toast(e.message, "err"); }
}

function shiftMonth(delta) {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function renderHistory(el) {
  const exp = items.filter((t) => t.transaction_type === "EXPENSE").reduce((s, t) => s + Number(t.amount), 0);
  const inc = items.filter((t) => t.transaction_type === "INCOME").reduce((s, t) => s + Number(t.amount), 0);

  // Regroupement par jour
  const groups = [];
  for (const t of items) {
    const d = String(t.date).slice(0, 10);
    if (groups.at(-1)?.day !== d) groups.push({ day: d, list: [] });
    groups.at(-1).list.push(t);
  }

  el.innerHTML = `
    <header class="page-head"><h1>Historique</h1></header>
    <div class="search">
      <span>🔍</span>
      <input id="h-search" type="search" placeholder="Rechercher (ex. loyer, Amazon…)" value="${esc(search)}" autocomplete="off" />
    </div>
    ${search ? `<p class="muted center">${items.length} résultat${items.length > 1 ? "s" : ""} sur tout l'historique</p>` : `
      <div class="month-nav">
        <button class="icon-btn" data-prev aria-label="Mois précédent">‹</button>
        <strong>${monthName(ym)}</strong>
        <button class="icon-btn" data-next aria-label="Mois suivant" ${ym >= currentYm() ? "disabled" : ""}>›</button>
      </div>
      <div class="totals">
        <div><small>Dépenses</small><strong class="exp">−${eur(exp)}</strong></div>
        <div><small>Revenus</small><strong class="inc">+${eur(inc)}</strong></div>
      </div>`}
    ${groups.length ? groups.map((g) => `
      <p class="day-label">${dayLabel(g.day)}</p>
      <section class="card tight">${g.list.map((t) => txRow(t, { withDate: false })).join("")}</section>`).join("")
    : `<p class="empty">${search ? "Rien trouvé." : "Aucune opération ce mois-ci."}</p>`}`;

  const input = $("#h-search", el);
  input.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      search = input.value;
      await loadHistory();
      renderHistory(el);
      const again = $("#h-search", el);
      again.focus();
      again.setSelectionRange(again.value.length, again.value.length);
    }, 300);
  };
  $("[data-prev]", el)?.addEventListener("click", async () => { shiftMonth(-1); await loadHistory(); renderHistory(el); });
  $("[data-next]", el)?.addEventListener("click", async () => { shiftMonth(1); await loadHistory(); renderHistory(el); });
  $$("[data-tx]", el).forEach((b) => b.onclick = () => openAdd({ tx: items.find((t) => t.id === Number(b.dataset.tx)) }));
}
