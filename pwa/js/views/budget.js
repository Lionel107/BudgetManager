// Onglet Budget : 3 sections simples.
//   1. Budgets du mois   — une barre par catégorie ; toucher = changer le montant.
//   2. Objectifs         — « Vacances : 600 / 1 500 € » ; toucher = ajouter de l'argent.
//   3. Charges fixes     — ce qui revient tout seul (loyer, abonnements…).
// Les chiffres viennent du serveur (même calcul que le copilote).
import { state, saveBudget, deleteBudget, suggestBudgets, createObjective, updateObjective, updateRecurringAmount, stopRecurring } from "../api.js";
import { $, $$, esc, eur, catEmoji, parseAmount, shortDate, openSheet, closeSheet, confirmSheet, toast, busy } from "../ui.js";
import { openAdd, dataChanged } from "./add.js";

const PERIOD = { MONTHLY: "", YEARLY: " / an", WEEKLY: " / sem." };
const FREQ = { DAILY: "chaque jour", WEEKLY: "chaque semaine", BI_WEEKLY: "toutes les 2 semaines", MONTHLY: "chaque mois", QUARTERLY: "chaque trimestre", YEARLY: "chaque année" };

const catById = (id) => state.categories.find((c) => c.id === id);
const catByName = (n) => state.categories.find((c) => c.name === n && c.category_type === "EXPENSE");

export function renderBudget(el) {
  const s = state.summary;
  const budgets = s?.budgets || [];
  const objectives = (s?.objectives || []).filter((o) => o.type === "SAVINGS");
  const monthly = budgets.filter((b) => b.period === "MONTHLY");
  const spent = monthly.reduce((x, b) => x + b.spent, 0);
  const limit = monthly.reduce((x, b) => x + b.limit, 0);

  const budgetRows = budgets.map((b) => {
    const pct = Math.min(100, b.limit > 0 ? (b.spent / b.limit) * 100 : 0);
    const cls = b.status === "DÉPASSÉ" ? "over" : b.status === "OK" ? "" : "warn";
    return `
      <button class="budget" data-b="${b.id}">
        <span class="ico">${catEmoji(catById(b.categoryId) || { name: b.category })}</span>
        <span class="budget-main">
          <span class="row"><strong>${esc(b.category)}</strong><span>${eur(b.spent)} <small>/ ${eur(b.limit)}${PERIOD[b.period] ?? ""}</small></span></span>
          <span class="bar ${cls}"><i style="width:${pct}%"></i></span>
          <small class="${cls}">${b.remaining >= 0 ? `Reste ${eur(b.remaining)}` : `Dépassé de ${eur(-b.remaining)}`}</small>
        </span>
      </button>`;
  }).join("");

  const objRows = objectives.map((o) => {
    const pct = Math.min(100, o.targetAmount > 0 ? (o.savedAmount / o.targetAmount) * 100 : 0);
    const done = o.savedAmount >= o.targetAmount;
    return `
      <button class="budget" data-o="${o.id}">
        <span class="ico">${done ? "🎉" : "🎯"}</span>
        <span class="budget-main">
          <span class="row"><strong>${esc(o.title)}</strong><span>${eur(o.savedAmount)} <small>/ ${eur(o.targetAmount)}</small></span></span>
          <span class="bar goal"><i style="width:${pct}%"></i></span>
          <small>${done ? "Objectif atteint, bravo !" : `${o.targetDate ? `Pour le ${shortDate(o.targetDate)} · ` : ""}${eur(o.monthlyNeeded)}/mois à mettre de côté`}</small>
        </span>
      </button>`;
  }).join("");

  const fixed = state.recurring;
  const fixedRows = fixed.map((r) => `
    <button class="row-btn" data-r="${r.id}">
      <span class="ico">${r.transaction_type === "TRANSFER" ? "⇄" : catEmoji(r.category)}</span>
      <span class="row-main"><strong>${esc(r.title)}</strong><small>${FREQ[r.frequency_type] || ""} · prochain le ${shortDate(r.next_due_date)}</small></span>
      <span class="amt ${r.transaction_type === "INCOME" ? "inc" : ""}">${r.transaction_type === "INCOME" ? "+" : ""}${eur(r.amount)}</span>
    </button>`).join("");

  el.innerHTML = `
    <header class="page-head"><h1>Budget</h1></header>

    <section class="card">
      <div class="card-head"><h3>Budgets du mois</h3>${budgets.length ? `<button class="chip-btn" data-add-b>+ Ajouter</button>` : ""}</div>
      ${monthly.length ? `
        <p class="muted">${eur(spent)} dépensés sur ${eur(limit)} prévus</p>
        <div class="bar big ${spent > limit ? "over" : ""}"><i style="width:${limit > 0 ? Math.min(100, (spent / limit) * 100) : 0}%"></i></div>` : ""}
      ${budgetRows || (s ? `
        <p class="empty">Un budget = une limite par catégorie (ex. 400 € de courses par mois).</p>
        <button class="btn" data-suggest>✨ Proposer mes budgets</button>
        <button class="btn ghost" data-add-b>Ajouter à la main</button>` : `<p class="empty"><span class="skeleton"></span></p>`)}
    </section>

    <section class="card">
      <div class="card-head"><h3>Objectifs d'épargne</h3><button class="chip-btn" data-add-o>+ Nouveau</button></div>
      ${objRows || `<p class="empty">Un projet en tête (vacances, voiture, coussin de sécurité) ? Crée un objectif pour suivre ta progression.</p>`}
    </section>

    <section class="card">
      <div class="card-head"><h3>Charges fixes</h3><button class="chip-btn" data-add-r>+ Ajouter</button></div>
      ${s?.fixedChargesMonthly ? `<p class="muted">≈ ${eur(s.fixedChargesMonthly)} par mois au total</p>` : ""}
      ${fixedRows || `<p class="empty">Loyer, abonnements, salaire… ajoute-les une fois, ils s'enregistreront tout seuls.</p>`}
    </section>`;

  $$("[data-add-b]", el).forEach((b) => b.onclick = () => openBudgetEditor());
  $("[data-suggest]", el)?.addEventListener("click", (e) => openSuggestions(e.currentTarget));
  $("[data-add-o]", el).onclick = () => openObjectiveEditor();
  $("[data-add-r]", el).onclick = () => openAdd({ preset: { recurring: true } });
  $$("[data-b]", el).forEach((b) => b.onclick = () => openBudgetEditor(budgets.find((x) => x.id === Number(b.dataset.b))));
  $$("[data-o]", el).forEach((b) => b.onclick = () => openObjective(objectives.find((x) => x.id === Number(b.dataset.o))));
  $$("[data-r]", el).forEach((b) => b.onclick = () => openRecurring(fixed.find((x) => x.id === Number(b.dataset.r))));
}

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------
function openBudgetEditor(b = null) {
  const used = new Set((state.summary?.budgets || []).map((x) => x.categoryId));
  const free = state.categories.filter((c) => c.category_type === "EXPENSE" && !used.has(c.id));
  if (!b && !free.length) { toast("Toutes tes catégories ont déjà un budget.", "err"); return; }
  let categoryId = b?.categoryId ?? null;

  openSheet(`
    <h2>${b ? esc(b.category) : "Nouveau budget"}</h2>
    ${b ? `<p class="muted">${eur(b.spent)} dépensés ce mois-ci.</p>` : `
      <label>Catégorie</label>
      <div class="cat-grid">${free.map((c) => `<button class="cat" data-cat="${c.id}"><span class="e">${catEmoji(c)}</span><span class="n">${esc(c.name)}</span></button>`).join("")}</div>`}
    <label>Montant par ${b && b.period !== "MONTHLY" ? (b.period === "YEARLY" ? "an" : "semaine") : "mois"}</label>
    <input id="b-amt" inputmode="decimal" placeholder="Ex. 300" value="${b ? esc(String(b.limit).replace(".", ",")) : ""}" />
    <button class="btn" id="b-save">Enregistrer</button>
    ${b ? `<button class="btn ghost danger-text" id="b-del">Supprimer ce budget</button>` : ""}`,
  (el) => {
    $$("[data-cat]", el).forEach((x) => x.onclick = () => {
      categoryId = Number(x.dataset.cat);
      $$("[data-cat]", el).forEach((y) => y.classList.toggle("on", y === x));
      $("#b-amt", el).focus();
    });
    $("#b-save", el).onclick = (e) => busy(e.currentTarget, async () => {
      const amount = parseAmount($("#b-amt", el).value);
      if (!categoryId) { toast("Choisis une catégorie.", "err"); return; }
      if (!(amount > 0)) { toast("Indique un montant.", "err"); return; }
      await saveBudget({ id: b?.id ?? null, categoryId, amount });
      toast("Budget enregistré ✓"); closeSheet(); dataChanged();
    });
    $("#b-del", el)?.addEventListener("click", async () => {
      if (!(await confirmSheet(`Supprimer le budget ${b.category} ?`, "Tes dépenses ne sont pas supprimées.", "Supprimer"))) return;
      try { await deleteBudget(b.id); toast("Budget supprimé"); dataChanged(); }
      catch (err) { toast(err.message, "err"); }
    });
  });
}

/** Budgets proposés d'après les habitudes réelles (sans IA) ; on coche ce qu'on garde. */
async function openSuggestions(btn) {
  const res = await busy(btn, () => suggestBudgets());
  if (!res) return;
  const list = res.suggestions.map((x) => ({ ...x, cat: catByName(x.category), keep: true })).filter((x) => x.cat);
  openSheet(`
    <h2>✨ Budgets proposés</h2>
    <p class="muted">${esc(res.message)}</p>
    ${list.length ? `
      <div class="suggest">${list.map((x, i) => `
        <label class="check">
          <input type="checkbox" data-i="${i}" checked />
          <span class="ico">${catEmoji(x.cat)}</span>
          <span class="row-main"><strong>${esc(x.category)}</strong><small>tu dépenses ~${eur(x.monthlyAverage)}/mois</small></span>
          <input class="mini" data-amt="${i}" inputmode="decimal" value="${x.amount}" aria-label="Montant ${esc(x.category)}" />
        </label>`).join("")}
      </div>
      <button class="btn" id="s-apply">Créer ces budgets</button>` : `<button class="btn ghost" id="s-manual">Ajouter à la main</button>`}`,
  (el) => {
    $("#s-manual", el)?.addEventListener("click", () => openBudgetEditor());
    $("#s-apply", el)?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
      const chosen = list
        .map((x, i) => ({ ...x, keep: $(`[data-i="${i}"]`, el).checked, amount: parseAmount($(`[data-amt="${i}"]`, el).value) }))
        .filter((x) => x.keep && x.amount > 0);
      if (!chosen.length) { toast("Coche au moins un budget.", "err"); return; }
      for (const x of chosen) await saveBudget({ categoryId: x.cat.id, amount: x.amount });
      toast(`${chosen.length} budget${chosen.length > 1 ? "s" : ""} créé${chosen.length > 1 ? "s" : ""} ✓`);
      closeSheet(); dataChanged();
    }));
  });
}

// ---------------------------------------------------------------------------
// Objectifs
// ---------------------------------------------------------------------------
function openObjective(o) {
  openSheet(`
    <h2>🎯 ${esc(o.title)}</h2>
    <p class="big-num">${eur(o.savedAmount)} <small>/ ${eur(o.targetAmount)}</small></p>
    <label>J'ai mis de côté</label>
    <input id="o-add" inputmode="decimal" placeholder="Ex. 50" />
    <button class="btn" id="o-save">Ajouter à l'objectif</button>
    <button class="btn ghost" id="o-edit">Modifier l'objectif</button>
    <button class="btn ghost danger-text" id="o-del">Supprimer</button>`,
  (el) => {
    setTimeout(() => $("#o-add", el).focus(), 250);
    $("#o-save", el).onclick = (e) => busy(e.currentTarget, async () => {
      const v = parseAmount($("#o-add", el).value);
      if (!Number.isFinite(v) || v === 0) { toast("Indique un montant.", "err"); return; }
      const saved = Math.max(0, o.savedAmount + v);
      await updateObjective(o.id, { saved_amount: saved });
      toast(saved >= o.targetAmount ? "Objectif atteint ! 🎉" : "C'est noté ✓"); closeSheet(); dataChanged();
    });
    $("#o-edit", el).onclick = () => openObjectiveEditor(o);
    $("#o-del", el).onclick = async () => {
      if (!(await confirmSheet(`Supprimer « ${o.title} » ?`, "L'objectif disparaîtra de ton suivi.", "Supprimer"))) return;
      try { await updateObjective(o.id, { is_active: false }); toast("Objectif supprimé"); dataChanged(); }
      catch (err) { toast(err.message, "err"); }
    };
  });
}

function openObjectiveEditor(o = null) {
  openSheet(`
    <h2>${o ? "Modifier l'objectif" : "Nouvel objectif"}</h2>
    <label>Pour quoi ?</label>
    <input id="g-title" maxlength="60" placeholder="Ex. Vacances d'été" value="${esc(o?.title ?? "")}" />
    <label>Combien ?</label>
    <input id="g-target" inputmode="decimal" placeholder="Ex. 1500" value="${o ? esc(String(o.targetAmount).replace(".", ",")) : ""}" />
    <label>Pour quand ? <span class="muted">(facultatif)</span></label>
    <input id="g-date" type="date" value="${o?.targetDate ?? ""}" />
    ${o ? "" : `<label>Déjà de côté <span class="muted">(facultatif)</span></label><input id="g-saved" inputmode="decimal" placeholder="0" />`}
    <button class="btn" id="g-save">${o ? "Enregistrer" : "Créer l'objectif"}</button>`,
  (el) => {
    $("#g-save", el).onclick = (e) => busy(e.currentTarget, async () => {
      const title = $("#g-title", el).value.trim();
      const target = parseAmount($("#g-target", el).value);
      const date = $("#g-date", el).value || null;
      if (!title) { toast("Donne un nom à ton objectif.", "err"); return; }
      if (!(target > 0)) { toast("Indique un montant.", "err"); return; }
      if (o) await updateObjective(o.id, { title, target_amount: target, target_date: date });
      else {
        const saved = parseAmount($("#g-saved", el).value);
        await createObjective({ title, target, date, saved: saved > 0 ? saved : 0 });
      }
      toast("Objectif enregistré ✓"); closeSheet(); dataChanged();
    });
  });
}

// ---------------------------------------------------------------------------
// Charges fixes
// ---------------------------------------------------------------------------
function openRecurring(r) {
  openSheet(`
    <h2>${esc(r.title)}</h2>
    <p class="muted">${FREQ[r.frequency_type] || ""} · prochain le ${shortDate(r.next_due_date)}</p>
    <label>Montant</label>
    <input id="r-amt" inputmode="decimal" value="${esc(String(r.amount).replace(".", ","))}" />
    <button class="btn" id="r-save">Enregistrer</button>
    <button class="btn ghost danger-text" id="r-stop">Arrêter (résilié, terminé…)</button>`,
  (el) => {
    $("#r-save", el).onclick = (e) => busy(e.currentTarget, async () => {
      const v = parseAmount($("#r-amt", el).value);
      if (!(v > 0)) { toast("Indique un montant.", "err"); return; }
      await updateRecurringAmount(r.id, v);
      toast("Modifié ✓"); closeSheet(); dataChanged();
    });
    $("#r-stop", el).onclick = async () => {
      if (!(await confirmSheet(`Arrêter « ${r.title} » ?`, "Plus rien ne sera ajouté automatiquement. Les opérations passées restent.", "Arrêter"))) return;
      try { await stopRecurring(r.id); toast("Arrêté"); dataChanged(); }
      catch (err) { toast(err.message, "err"); }
    };
  });
}
