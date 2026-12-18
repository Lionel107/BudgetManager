// Onglet Budget : 4 sections simples.
//   1. Budgets du mois   — une barre par catégorie ; toucher = changer le montant.
//                          + suggestions d'ajustement (3 mois complets, calculées par le serveur).
//   2. Objectifs         — « Vacances : 600 / 1 500 € » ; toucher = ajouter de l'argent.
//   3. Budgets long terme— crédit, paiement en plusieurs fois, projet : payé / reste / échéances.
//   4. Charges fixes     — ce qui revient tout seul (loyer, abonnements…).
// Les chiffres viennent du serveur (même calcul que le copilote).
import { state, splitInstallments, saveBudget, deleteBudget, suggestBudgets, createObjective, updateObjective, updateRecurringAmount, stopRecurring,
  createLongBudget, updateLongBudget, deleteLongBudget, createTransaction } from "../api.js";
import { $, $$, esc, eur, catEmoji, parseAmount, shortDate, todayIso, openSheet, closeSheet, confirmSheet, toast, busy } from "../ui.js";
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

  const longs = s?.longBudgets || [];
  const longRows = longs.map((l) => {
    const pct = Math.min(100, l.pct || 0);
    const done = l.status === "TERMINÉ";
    const warn = l.status === "EN_RETARD" || l.status === "ÉCHÉANCE_DÉPASSÉE";
    const sub = done ? "Tout est payé 🎉"
      : l.installment ? `${eur(l.installment.amount)} ${FREQ[l.installment.frequency] || ""} · prochaine le ${shortDate(l.installment.nextDue)}${l.installment.left ? ` · encore ${l.installment.left}` : ""}`
      : l.neededPerMonth ? `~${eur(l.neededPerMonth)}/mois pour finir le ${shortDate(l.dueDate)}`
      : l.dueDate ? `Échéance le ${shortDate(l.dueDate)}` : `Reste ${eur(l.remaining)}`;
    return `
      <button class="budget" data-l="${l.id}">
        <span class="ico">${done ? "🎉" : "📆"}</span>
        <span class="budget-main">
          <span class="row"><strong>${esc(l.title)}</strong><span>${eur(l.paid)} <small>/ ${eur(l.total)}</small></span></span>
          <span class="bar long ${warn ? "warn" : ""}"><i style="width:${pct}%"></i></span>
          <small class="${warn ? "warn" : ""}">${done ? "" : `Reste ${eur(l.remaining)} · `}${sub}</small>
        </span>
      </button>`;
  }).join("");

  // Ajustements calculés sur 3 mois complets (un mois exceptionnel ne suffit pas)
  const review = (s?.budgetReview || []).filter((r) => r.action !== "GARDER").map((r) => {
    const b = budgets.find((x) => x.category === r.category && x.period === "MONTHLY");
    return `
      <div class="tip">
        <span>💡 <strong>${esc(r.category)}</strong> : ${r.action === "AUGMENTER" ? "dépassé" : "largement sous le budget"} 3 mois de suite
          (${r.last3.map((x) => eur(x.amount)).join(", ")}). Passer de ${eur(r.limit)} à <strong>${eur(r.suggested)}</strong> ?</span>
        ${b ? `<button class="chip-btn" data-tip="${b.id}" data-amt="${r.suggested}">Appliquer</button>` : ""}
      </div>`;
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

    <button class="build-card" data-build>
      <span class="ico">🧭</span>
      <span class="row-main"><strong>${budgets.length ? "Revoir mon budget avec l'IA" : "Construire mon budget avec l'IA"}</strong>
        <small>Quelques questions, puis un plan réaliste que tu valides et ajustes</small></span>
      <span class="chev">›</span>
    </button>

    <section class="card">
      <div class="card-head"><h3>Budgets du mois</h3>${budgets.length ? `<button class="chip-btn" data-add-b>+ Ajouter</button>` : ""}</div>
      ${monthly.length ? `
        <p class="muted">${eur(spent)} dépensés sur ${eur(limit)} prévus</p>
        <div class="bar big ${spent > limit ? "over" : ""}"><i style="width:${limit > 0 ? Math.min(100, (spent / limit) * 100) : 0}%"></i></div>` : ""}
      ${budgetRows || (s ? `
        <p class="empty">Un budget = une limite par catégorie (ex. 400 € de courses par mois).</p>
        <button class="btn" data-suggest>✨ Proposer mes budgets</button>
        <button class="btn ghost" data-add-b>Ajouter à la main</button>` : `<p class="empty"><span class="skeleton"></span></p>`)}
      ${review}
    </section>

    <section class="card">
      <div class="card-head"><h3>Objectifs d'épargne</h3><button class="chip-btn" data-add-o>+ Nouveau</button></div>
      ${objRows || `<p class="empty">Un projet en tête (vacances, voiture, coussin de sécurité) ? Crée un objectif pour suivre ta progression.</p>`}
    </section>

    <section class="card">
      <div class="card-head"><h3>Budgets long terme</h3><button class="chip-btn" data-add-l>+ Nouveau</button></div>
      ${longRows || `<p class="empty">Un crédit, un achat en plusieurs fois, des travaux à financer ? Suis ce qui est payé, ce qui reste et les échéances.</p>`}
    </section>

    <section class="card">
      <div class="card-head"><h3>Charges fixes</h3><button class="chip-btn" data-add-r>+ Ajouter</button></div>
      ${s?.fixedChargesMonthly ? `<p class="muted">≈ ${eur(s.fixedChargesMonthly)} par mois au total</p>` : ""}
      ${fixedRows || `<p class="empty">Loyer, abonnements, salaire… ajoute-les une fois, ils s'enregistreront tout seuls.</p>`}
    </section>`;

  $("[data-build]", el).onclick = () => document.dispatchEvent(new CustomEvent("ask-copilot", {
    detail: budgets.length ? "Aide-moi à revoir mon budget et mes objectifs" : "Construis mon budget avec moi",
  }));
  $$("[data-add-b]", el).forEach((b) => b.onclick = () => openBudgetEditor());
  $("[data-suggest]", el)?.addEventListener("click", (e) => openSuggestions(e.currentTarget));
  $("[data-add-o]", el).onclick = () => openObjectiveEditor();
  $("[data-add-l]", el).onclick = () => openLongEditor();
  $$("[data-l]", el).forEach((b) => b.onclick = () => openLong(longs.find((x) => x.id === Number(b.dataset.l))));
  $$("[data-tip]", el).forEach((b) => b.onclick = () => busy(b, async () => {
    await saveBudget({ id: Number(b.dataset.tip), amount: Number(b.dataset.amt) });
    toast("Budget ajusté ✓"); dataChanged();
  }));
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

// ---------------------------------------------------------------------------
// Budgets long terme
// ---------------------------------------------------------------------------
function openLong(l) {
  if (!l) return;
  const info = [
    ["Payé", `${eur(l.paid)} sur ${eur(l.total)} (${l.pct} %)`],
    ["Reste à payer", eur(l.remaining)],
    l.installment ? ["Prélèvements", `${eur(l.installment.amount)} ${FREQ[l.installment.frequency] || ""}, prochain le ${shortDate(l.installment.nextDue)}`] : null,
    l.installment?.left ? ["Échéances restantes", String(l.installment.left)] : null,
    l.dueDate ? ["Fin prévue", shortDate(l.dueDate)] : null,
    l.neededPerMonth ? ["Pour finir à temps", `~${eur(l.neededPerMonth)} par mois`] : null,
  ].filter(Boolean);
  openSheet(`
    <h2>📆 ${esc(l.title)}</h2>
    <div class="bar big long"><i style="width:${Math.min(100, l.pct)}%"></i></div>
    <dl class="kv">${info.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
    ${l.status === "TERMINÉ" ? "" : `
      <label>Ajouter un paiement</label>
      <div class="inline">
        <input id="l-pay" inputmode="decimal" placeholder="Montant" />
        <button class="btn" id="l-pay-go">Ajouter</button>
      </div>
      <p class="hint">Il sera enregistré comme dépense du jour et comptera dans « payé ».</p>`}
    <button class="btn ghost" id="l-edit">Modifier</button>
    <button class="btn ghost danger-text" id="l-del">Supprimer</button>`,
  (el) => {
    $("#l-pay-go", el)?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
      const amount = parseAmount($("#l-pay", el).value);
      if (!(amount > 0)) { toast("Indique un montant.", "err"); return; }
      const meta = state.longBudgets.find((x) => x.id === l.id);
      await createTransaction({ accountId: state.accounts[0].id, title: l.title, amount, type: "EXPENSE", date: todayIso(),
        categoryId: meta?.category_id ?? null, notes: null, longBudgetId: l.id });
      toast("Paiement ajouté ✓"); closeSheet(); dataChanged();
    }));
    $("#l-edit", el).onclick = () => openLongEditor(l);
    $("#l-del", el).onclick = async () => {
      const auto = state.longBudgets.find((x) => x.id === l.id)?.recurring_transaction_id;
      if (!(await confirmSheet(`Supprimer « ${l.title} » ?`, auto ? "Les prélèvements automatiques s'arrêtent aussi. Les paiements déjà faits restent dans l'historique." : "Les paiements déjà faits restent dans l'historique.", "Supprimer"))) { openLong(l); return; }
      try { await deleteLongBudget(l); toast("Supprimé"); dataChanged(); } catch (e) { toast(e.message, "err"); }
    };
  });
}

function openLongEditor(l = null) {
  const cats = state.categories.filter((c) => c.category_type === "EXPENSE");
  openSheet(`
    <h2>${l ? "Modifier" : "Nouveau budget long terme"}</h2>
    <label>C'est quoi ?</label>
    <input id="n-title" maxlength="120" placeholder="Ex. Crédit auto, Canapé en 4x, Travaux" value="${esc(l?.title ?? "")}" />
    <label>Montant total</label>
    <input id="n-total" inputmode="decimal" placeholder="Ex. 1200" value="${l ? esc(String(l.total).replace(".", ",")) : ""}" />
    ${l ? `
      <label>Échéance <span class="muted">(facultatif)</span></label>
      <input id="n-due" type="date" value="${l.dueDate ?? ""}" />` : `
      <label>Déjà payé <span class="muted">(facultatif)</span></label>
      <input id="n-paid" inputmode="decimal" placeholder="0" />
      <div class="seg" id="n-kind">
        <button type="button" data-k="auto" class="on">Prélèvements réguliers</button>
        <button type="button" data-k="free">Je paie quand je peux</button>
      </div>
      <div id="n-auto">
        <label>Montant de chaque prélèvement</label>
        <input id="n-amount" inputmode="decimal" placeholder="Ex. 300" />
        <label>Rythme</label>
        <select id="n-freq"><option value="MONTHLY">Chaque mois</option><option value="WEEKLY">Chaque semaine</option><option value="YEARLY">Chaque année</option></select>
        <label>Prochain prélèvement</label>
        <input id="n-next" type="date" value="${todayIso()}" />
        <p class="hint" id="n-calc"></p>
      </div>
      <div id="n-free" class="hidden">
        <label>À finir pour quand ? <span class="muted">(facultatif)</span></label>
        <input id="n-due" type="date" />
      </div>
      <label>Catégorie <span class="muted">(facultatif)</span></label>
      <select id="n-cat"><option value="">—</option>${cats.map((c) => `<option value="${c.id}">${catEmoji(c)} ${esc(c.name)}</option>`).join("")}</select>`}
    <button class="btn" id="n-save">${l ? "Enregistrer" : "Créer"}</button>`,
  (el) => {
    let kind = "auto";
    $$("#n-kind [data-k]", el).forEach((b) => b.onclick = () => {
      kind = b.dataset.k;
      $$("#n-kind [data-k]", el).forEach((x) => x.classList.toggle("on", x === b));
      $("#n-auto", el).classList.toggle("hidden", kind !== "auto");
      $("#n-free", el).classList.toggle("hidden", kind !== "free");
    });
    // Aperçu : nombre d'échéances (simple division, le reste se fait côté serveur)
    const calc = () => {
      const out = $("#n-calc", el);
      if (!out) return;
      const total = parseAmount($("#n-total", el).value), paid = parseAmount($("#n-paid", el).value) || 0, amt = parseAmount($("#n-amount", el).value);
      if (!(total > 0 && amt > 0 && total > paid)) { out.textContent = ""; return; }
      const p = splitInstallments(total - paid, amt);
      out.textContent = `${p.full} prélèvement${p.full > 1 ? "s" : ""} de ${eur(p.amount)}${p.rest ? `, puis un dernier de ${eur(p.rest)}` : ""}.`;
    };
    ["#n-total", "#n-paid", "#n-amount"].forEach((q) => $(q, el)?.addEventListener("input", calc));

    $("#n-save", el).onclick = (e) => busy(e.currentTarget, async () => {
      const title = $("#n-title", el).value.trim();
      const total = parseAmount($("#n-total", el).value);
      if (!title) { toast("Donne-lui un nom.", "err"); return; }
      if (!(total > 0)) { toast("Indique le montant total.", "err"); return; }
      if (l) {
        await updateLongBudget(l.id, { title, total_amount: total, due_date: $("#n-due", el).value || null });
      } else {
        const paid = Math.max(0, parseAmount($("#n-paid", el).value) || 0);
        if (paid >= total) { toast("Déjà tout payé : rien à suivre 🙂", "err"); return; }
        const categoryId = Number($("#n-cat", el).value) || null;
        let installment = null;
        if (kind === "auto") {
          const amount = parseAmount($("#n-amount", el).value);
          if (!(amount > 0)) { toast("Indique le montant de chaque prélèvement.", "err"); return; }
          installment = { amount, frequency: $("#n-freq", el).value, nextDate: $("#n-next", el).value || todayIso(), accountId: state.accounts[0].id };
        }
        await createLongBudget({ title, total, alreadyPaid: paid, dueDate: kind === "free" ? ($("#n-due", el).value || null) : null, categoryId, installment });
      }
      toast("Enregistré ✓"); closeSheet(); dataChanged();
    });
  });
}
