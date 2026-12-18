// Graphiques (onglet Historique → « Graphiques ») : deux vues simples.
//   1. Où part ton argent : dépenses du mois par catégorie (barres classées, une couleur).
//   2. Revenus et dépenses sur 6 mois : colonnes groupées ; toucher un mois = ses chiffres.
// Les sommes viennent des opérations (virements exclus), comme les totaux de l'historique.
import { $, $$, esc, eur, catEmoji } from "../ui.js";
import { currentKey, cycleName as monthName, shortKey } from "../cycle.js";
import { openRecap } from "./recap.js";

const MAX_ROWS = 7; // au-delà : regroupé dans « Autres »
const short = shortKey;

/** [items] : opérations du mois ; [months] : [{ ym, income, expense }] (6 mois). */
export function chartsHtml(ym, items, months) {
  const recap = ym < currentKey() && items.length
    ? `<button class="btn ghost recap-link" type="button" data-recap>🎁 Voir le récap de ${monthName(ym)}</button>` : "";
  return `${recap}${categoryCard(ym, items)}${monthsCard(ym, months)}`;
}

// ---------------------------------------------------------------------------
// 1. Dépenses par catégorie
// ---------------------------------------------------------------------------
function categoryCard(ym, items) {
  const per = new Map();
  for (const t of items) {
    if (t.transaction_type !== "EXPENSE") continue;
    const key = t.category_id ?? 0;
    const row = per.get(key) ?? { cat: t.category || { name: "Sans catégorie" }, total: 0, n: 0 };
    row.total += Number(t.amount) || 0;
    row.n++;
    per.set(key, row);
  }
  let rows = [...per.values()].sort((a, b) => b.total - a.total);
  const total = rows.reduce((s, r) => s + r.total, 0);
  if (rows.length > MAX_ROWS) {
    const rest = rows.slice(MAX_ROWS - 1);
    rows = [...rows.slice(0, MAX_ROWS - 1), {
      cat: { name: `Autres (${rest.length})` }, other: true,
      total: rest.reduce((s, r) => s + r.total, 0), n: rest.reduce((s, r) => s + r.n, 0),
    }];
  }
  const max = rows[0]?.total || 1;
  const body = rows.length ? rows.map((r) => {
    const pct = total ? Math.round((r.total / total) * 100) : 0;
    return `
      <button class="meter" type="button" data-detail="${esc(`${r.cat.name} : ${eur(r.total)} · ${pct} % des dépenses · ${r.n} opération${r.n > 1 ? "s" : ""}`)}">
        <span class="ico">${r.other ? "…" : catEmoji(r.cat)}</span>
        <span class="meter-main">
          <span class="meter-name">${esc(r.cat.name)}</span>
          <span class="meter-track"><i style="width:${Math.max(2, (r.total / max) * 100)}%"></i></span>
        </span>
        <span class="meter-val">${eur(r.total)}</span>
      </button>`;
  }).join("") : `<p class="empty">Aucune dépense en ${monthName(ym)}.</p>`;
  return `
    <section class="card chart-card">
      <div class="card-head"><h3>Où part ton argent</h3></div>
      ${rows.length ? `<p class="muted">${eur(total)} dépensés en ${monthName(ym)} · touche une ligne pour le détail</p>` : ""}
      <div class="meters">${body}</div>
      <p class="chart-detail" data-out aria-live="polite"></p>
    </section>`;
}

// ---------------------------------------------------------------------------
// 2. Revenus et dépenses par mois (colonnes groupées, un seul axe)
// ---------------------------------------------------------------------------
const W = 340, H = 190, PAD_L = 40, PAD_R = 6, PAD_T = 10, PAD_B = 26;
const BAR = 14, GAP = 2; // barres fines, 2 px d'air entre la paire

/** Graduation « propre » : 0 / 500 / 1 000… */
function niceStep(max) {
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  return [1, 2, 2.5, 5, 10].map((k) => k * p).find((s) => s >= raw) || p;
}
const tick = (v) => v >= 10000 ? `${Math.round(v / 1000)} k` : v.toLocaleString("fr-FR");

/** Colonne à bout arrondi (4 px) en haut, carrée sur la ligne de base. */
function col(x, y, w, h) {
  if (h <= 0) return "";
  const r = Math.min(4, h, w / 2);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function monthsCard(ym, months) {
  if (!months) return `<section class="card chart-card"><div class="card-head"><h3>Revenus et dépenses</h3></div><p class="empty"><span class="skeleton"></span></p></section>`;
  const max = Math.max(1, ...months.flatMap((m) => [m.income, m.expense]));
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const plotH = H - PAD_T - PAD_B, plotW = W - PAD_L - PAD_R;
  const slot = plotW / months.length;
  const y = (v) => PAD_T + plotH - (v / top) * plotH;

  let grid = "";
  for (let v = 0; v <= top + 0.1; v += step) {
    grid += `<line x1="${PAD_L}" x2="${W - PAD_R}" y1="${y(v)}" y2="${y(v)}" class="${v === 0 ? "base" : "grid"}"/>
      <text x="${PAD_L - 6}" y="${y(v) + 3.5}" class="tick" text-anchor="end">${tick(v)}</text>`;
  }
  const groups = months.map((m, i) => {
    const cx = PAD_L + slot * i + slot / 2;
    const x1 = cx - BAR - GAP / 2, x2 = cx + GAP / 2;
    return `
      <g class="mgroup ${m.ym === ym ? "sel" : ""}" data-m="${i}">
        <rect class="hit" x="${PAD_L + slot * i}" y="${PAD_T}" width="${slot}" height="${plotH + PAD_B}"/>
        <path class="inc" d="${col(x1, y(m.income), BAR, y(0) - y(m.income))}"/>
        <path class="exp" d="${col(x2, y(m.expense), BAR, y(0) - y(m.expense))}"/>
        <text x="${cx}" y="${H - 8}" class="xlab" text-anchor="middle">${short(m.ym)}</text>
      </g>`;
  }).join("");

  const rows = months.map((m) => `<tr><td>${monthName(m.ym)}</td><td>+${eur(m.income)}</td><td>−${eur(m.expense)}</td><td>${m.income - m.expense >= 0 ? "+" : "−"}${eur(Math.abs(m.income - m.expense))}</td></tr>`).join("");
  return `
    <section class="card chart-card" data-months='${JSON.stringify(months)}'>
      <div class="card-head"><h3>Revenus et dépenses</h3><small class="muted">6 mois</small></div>
      <div class="legend"><span><i class="sw inc"></i>Revenus</span><span><i class="sw exp"></i>Dépenses</span></div>
      <svg class="colchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Revenus et dépenses des 6 derniers mois">${grid}${groups}</svg>
      <p class="chart-detail on" data-mout></p>
      <details class="chart-table"><summary>Voir les chiffres</summary>
        <table><thead><tr><th>Mois</th><th>Revenus</th><th>Dépenses</th><th>Solde</th></tr></thead><tbody>${rows}</tbody></table>
      </details>
    </section>`;
}

function monthDetail(m) {
  const net = m.income - m.expense;
  return `<strong>${monthName(m.ym)}</strong> : +${eur(m.income)} de revenus · −${eur(m.expense)} de dépenses · `
    + `<span class="${net >= 0 ? "inc" : "exp"}">${net >= 0 ? "mis de côté" : "dépassement"} ${eur(Math.abs(net))}</span>`;
}

/** Interactions : toucher une ligne / un mois affiche ses chiffres. */
export function mountCharts(el, ym) {
  $("[data-recap]", el)?.addEventListener("click", () => openRecap(ym));
  const out = $("[data-out]", el);
  $$("[data-detail]", el).forEach((b) => b.onclick = () => {
    const was = b.classList.contains("on");
    $$("[data-detail]", el).forEach((x) => x.classList.remove("on"));
    if (was) { out.classList.remove("on"); out.textContent = ""; return; }
    b.classList.add("on");
    out.textContent = b.dataset.detail;
    out.classList.add("on");
  });

  const card = $("[data-months]", el);
  if (!card) return;
  const months = JSON.parse(card.dataset.months);
  const mout = $("[data-mout]", card);
  const select = (i) => {
    $$(".mgroup", card).forEach((g) => g.classList.toggle("sel", Number(g.dataset.m) === i));
    mout.innerHTML = monthDetail(months[i]);
  };
  $$(".mgroup", card).forEach((g) => g.addEventListener("click", () => select(Number(g.dataset.m))));
  const cur = months.findIndex((m) => m.ym === ym);
  select(cur >= 0 ? cur : months.length - 1);
}

