// Historique : un mois à la fois (flèches ‹ ›), regroupé par jour, avec recherche.
// Toucher une opération l'ouvre pour la modifier ou la supprimer.
// Bascule « Graphiques » : le même mois en diagrammes (voir charts.js).
import { listTransactions, monthlyTotals } from "../api.js";
import { chartsHtml, mountCharts } from "./charts.js";
import { $, $$, esc, eur, dayLabel, toast } from "../ui.js";
import { currentKey, cycleName, cyclePeriod, shiftKey } from "../cycle.js";
import { openAdd } from "./add.js";
import { txRow } from "./home.js";

let ym = null; // mois budgétaire affiché (clé « AAAA-MM »), fixé au premier affichage

/** Après un changement du jour de paie : on revient au mois en cours. */
export function resetHistoryMonth() { ym = null; }
let search = "";
let items = [];
let searchTimer;
let mode = "list";   // "list" | "charts"
let months = null;   // revenus/dépenses des 6 mois finissant par ym (graphiques)
let monthsFor = null;

export async function loadHistory() {
  ym ??= currentKey();
  const q = mode === "charts" ? "" : search;
  const wantMonths = mode === "charts"; // rechargé à chaque fois : une saisie change les totaux
  try {
    const [list, m] = await Promise.all([
      listTransactions({ ym, search: q, limit: mode === "charts" ? 20000 : 300 }),
      wantMonths ? monthlyTotals(ym, 6) : Promise.resolve(months),
    ]);
    items = list;
    if (wantMonths) { months = m; monthsFor = ym; }
  } catch (e) { items = []; toast(e.message, "err"); }
}

function shiftMonth(delta) { ym = shiftKey(ym ?? currentKey(), delta); }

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
    <div class="seg view-seg">
      <button data-mode="list" class="${mode === "list" ? "on" : ""}">☰ Liste</button>
      <button data-mode="charts" class="${mode === "charts" ? "on" : ""}">📊 Graphiques</button>
    </div>
    ${mode === "charts" ? "" : `<div class="search">
      <span>🔍</span>
      <input id="h-search" type="search" placeholder="Rechercher (ex. loyer, Amazon…)" value="${esc(search)}" autocomplete="off" />
    </div>`}
    ${search && mode === "list" ? `<p class="muted center">${items.length} résultat${items.length > 1 ? "s" : ""} sur tout l'historique</p>` : `
      <div class="month-nav">
        <button class="icon-btn" data-prev aria-label="Mois précédent">‹</button>
        <span class="month-label"><strong>${cycleName(ym)}</strong>${cyclePeriod(ym) ? `<small>${cyclePeriod(ym)}</small>` : ""}</span>
        <button class="icon-btn" data-next aria-label="Mois suivant" ${ym >= currentKey() ? "disabled" : ""}>›</button>
      </div>
      <div class="totals">
        <div><small>Dépenses</small><strong class="exp">−${eur(exp)}</strong></div>
        <div><small>Revenus</small><strong class="inc">+${eur(inc)}</strong></div>
      </div>`}
    ${mode === "charts" ? chartsHtml(ym, items, monthsFor === ym ? months : null) : groups.length ? groups.map((g) => `
      <p class="day-label">${dayLabel(g.day)}</p>
      <section class="card tight">${g.list.map((t) => txRow(t, { withDate: false })).join("")}</section>`).join("")
    : `<p class="empty">${search ? "Rien trouvé." : "Aucune opération ce mois-ci."}</p>`}`;

  $$("[data-mode]", el).forEach((b) => b.onclick = async () => {
    if (b.dataset.mode === mode) return;
    mode = b.dataset.mode;
    renderHistory(el);
    await loadHistory();
    renderHistory(el);
  });
  if (mode === "charts") mountCharts(el, ym);
  const input = $("#h-search", el);
  if (input) input.oninput = () => {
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
