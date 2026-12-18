// Saisie en 3 gestes : montant → catégorie → Ajouter.
// Tout le reste (libellé, date, compte, répétition) est replié sous « Plus d'options ».
// Sert aussi à MODIFIER une opération existante (depuis l'historique).
import { state, createTransaction, updateTransaction, deleteTransaction, createRecurring, processRecurring, createCategory } from "../api.js";
import { $, $$, esc, catEmoji, CAT_CHOICES, parseAmount, todayIso, openSheet, closeSheet, confirmSheet, toast, busy } from "../ui.js";

const FREQS = [["", "Non"], ["MONTHLY", "Chaque mois"], ["WEEKLY", "Chaque semaine"], ["YEARLY", "Chaque année"]];

export const dataChanged = () => document.dispatchEvent(new CustomEvent("data-changed"));

/**
 * [tx]     : opération à modifier (sinon création).
 * [preset] : { type, recurring } pour pré-régler la saisie (ex. depuis « Charges fixes »).
 */
export function openAdd({ tx = null, preset = {} } = {}) {
  if (!state.accounts.length) { toast("Crée d'abord un compte.", "err"); return; }
  const editing = !!tx;
  const f = {
    type: tx?.transaction_type ?? preset.type ?? "EXPENSE",
    amount: tx ? String(tx.amount).replace(".", ",") : "",
    categoryId: tx?.category_id ?? null,
    title: tx?.title ?? "",
    date: tx ? String(tx.date).slice(0, 10) : todayIso(),
    accountId: tx?.account_id ?? state.accounts[0].id,
    frequency: preset.recurring ? "MONTHLY" : "",
    notes: tx?.notes ?? "",
    longBudgetId: tx?.long_budget_id ?? preset.longBudgetId ?? null,
    more: !!preset.recurring || !!preset.longBudgetId || (editing && (tx.title !== catName(tx.category_id) || !!tx.long_budget_id)),
  };

  openSheet(`
    <div class="sheet-head">
      <h2>${editing ? "Modifier" : "Ajouter"}</h2>
      <button class="icon-btn" data-close aria-label="Fermer">✕</button>
    </div>
    <div class="seg" data-type>
      <button data-t="EXPENSE">Dépense</button>
      <button data-t="INCOME">Revenu</button>
    </div>
    <div class="amount-field">
      <input id="f-amount" inputmode="decimal" autocomplete="off" placeholder="0" value="${esc(f.amount)}" aria-label="Montant" />
      <span>€</span>
    </div>
    <div class="cat-grid" id="f-cats"></div>
    <div class="newcat hidden" id="f-newcat"></div>
    <input id="f-note" class="note-field" maxlength="200" autocomplete="off" value="${esc(f.notes)}"
      placeholder="💬 Une note ? (ex. dentiste, remboursé en partie)" />
    <button class="more-toggle" data-more>Plus d'options <span>▾</span></button>
    <div class="more ${f.more ? "" : "hidden"}" id="f-more">
      <label>Libellé</label>
      <input id="f-title" maxlength="80" placeholder="Ex. Courses Leclerc" value="${esc(f.title)}" />
      <label>Date</label>
      <input id="f-date" type="date" value="${f.date}" />
      ${state.accounts.length > 1 ? `
        <label>Compte</label>
        <select id="f-account">${state.accounts.map((a) => `<option value="${a.id}" ${a.id === f.accountId ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</select>` : ""}
      ${state.longBudgets.length ? `
        <label>Fait partie d'un budget long terme ?</label>
        <select id="f-long"><option value="">Non</option>${state.longBudgets.map((l) => `<option value="${l.id}" ${l.id === f.longBudgetId ? "selected" : ""}>📆 ${esc(l.title)}</option>`).join("")}</select>` : ""}
      ${editing ? "" : `
        <label>Revient automatiquement ?</label>
        <select id="f-freq">${FREQS.map(([v, l]) => `<option value="${v}" ${v === f.frequency ? "selected" : ""}>${l}</option>`).join("")}</select>`}
    </div>
    <button class="btn" id="f-save">${editing ? "Enregistrer" : "Ajouter"}</button>
    ${editing ? `<button class="btn ghost danger-text" id="f-del">Supprimer</button>` : ""}
  `, mount, { full: true });

  function catName(id) { return state.categories.find((c) => c.id === id)?.name; }

  function mount(el) {
    $("[data-close]", el).onclick = closeSheet;

    const renderType = () => {
      $$("[data-t]", el).forEach((b) => { b.className = b.dataset.t === f.type ? `on ${f.type === "INCOME" ? "inc" : "exp"}` : ""; });
      renderCats();
    };
    const renderCats = () => {
      const cats = state.categories.filter((c) => c.category_type === f.type);
      if (!cats.some((c) => c.id === f.categoryId)) f.categoryId = null;
      $("#f-cats", el).innerHTML = cats.map((c) => `
        <button class="cat ${c.id === f.categoryId ? "on" : ""}" data-cat="${c.id}">
          <span class="e">${catEmoji(c)}</span><span class="n">${esc(c.name)}</span>
        </button>`).join("") + `
        <button class="cat new" data-newcat><span class="e">＋</span><span class="n">Nouvelle</span></button>`;
      $$("[data-cat]", el).forEach((b) => b.onclick = () => {
        f.categoryId = Number(b.dataset.cat);
        $$("[data-cat]", el).forEach((x) => x.classList.toggle("on", x === b));
        const t = $("#f-title", el);
        if (t && !t.value.trim()) t.placeholder = catName(f.categoryId) || "";
      });
      $("[data-newcat]", el).onclick = () => openNewCat();
    };

    // Nouvelle catégorie : petit formulaire sous la grille, sans quitter la saisie.
    const openNewCat = () => {
      let emoji = CAT_CHOICES[0];
      const box = $("#f-newcat", el);
      box.classList.remove("hidden");
      box.innerHTML = `
        <div class="emoji-row">${CAT_CHOICES.map((e, i) => `<button type="button" class="emo ${i ? "" : "on"}" data-emo="${e}">${e}</button>`).join("")}</div>
        <input id="nc-name" maxlength="40" placeholder="${f.type === "INCOME" ? "Ex. Prime, Aides…" : "Ex. Coiffeur, Tabac, Cadeaux…"}" autocomplete="off" />
        ${f.type === "EXPENSE" ? `<label class="check"><input type="checkbox" id="nc-ess"> Dépense indispensable (santé, logement…)</label>` : ""}
        <div class="row-2">
          <button type="button" class="btn ghost" data-nc-cancel>Annuler</button>
          <button type="button" class="btn" data-nc-ok>Créer</button>
        </div>`;
      $$("[data-emo]", box).forEach((b) => b.onclick = () => {
        emoji = b.dataset.emo;
        $$("[data-emo]", box).forEach((x) => x.classList.toggle("on", x === b));
      });
      const close = () => { box.classList.add("hidden"); box.innerHTML = ""; };
      $("[data-nc-cancel]", box).onclick = close;
      $("[data-nc-ok]", box).onclick = (e) => busy(e.currentTarget, async () => {
        const name = $("#nc-name", box).value.trim();
        if (!name) { toast("Donne un nom à la catégorie.", "err"); $("#nc-name", box).focus(); return; }
        const cat = await createCategory({ name, type: f.type, emoji, essential: !!$("#nc-ess", box)?.checked });
        f.categoryId = cat.id;
        close();
        renderCats();
        toast(`Catégorie « ${cat.name} » créée ✓`);
      });
      setTimeout(() => $("#nc-name", box)?.focus(), 50);
    };
    $$("[data-t]", el).forEach((b) => b.onclick = () => {
      f.type = b.dataset.t;
      $("#f-newcat", el).classList.add("hidden");
      renderType();
    });
    renderType();

    $("[data-more]", el).onclick = (e) => {
      $("#f-more", el).classList.toggle("hidden");
      e.currentTarget.classList.toggle("open");
    };

    const amountEl = $("#f-amount", el);
    if (!editing) setTimeout(() => amountEl.focus(), 250);

    $("#f-save", el).onclick = (e) => busy(e.currentTarget, async () => {
      const amount = parseAmount(amountEl.value);
      if (!(amount > 0)) { toast("Indique un montant.", "err"); amountEl.focus(); return; }
      if (!f.categoryId && !$("#f-title", el).value.trim()) { toast("Choisis une catégorie.", "err"); return; }
      const data = {
        type: f.type,
        amount,
        categoryId: f.categoryId,
        // Sans libellé, la catégorie fait office de titre : rien à taper.
        title: $("#f-title", el).value.trim() || catName(f.categoryId) || "Opération",
        date: $("#f-date", el).value || todayIso(),
        accountId: Number($("#f-account", el)?.value || f.accountId),
        notes: $("#f-note", el).value.trim() || null,
      };
      const freq = $("#f-freq", el)?.value || "";
      if (editing) {
        await updateTransaction(tx.id, { ...data, isRecurring: tx.is_recurring, recurringId: tx.recurring_transaction_id ?? null,
          longBudgetId: $("#f-long", el) ? Number($("#f-long", el).value) || null : undefined });
        toast("Modifié ✓");
      } else if (freq) {
        await createRecurring({ ...data, frequency: freq });
        await processRecurring(); // l'échéance du jour (ou passée) apparaît tout de suite
        toast("C'est noté, ça s'ajoutera tout seul ✓");
      } else {
        await createTransaction({ ...data, longBudgetId: Number($("#f-long", el)?.value) || null });
        toast(f.type === "INCOME" ? "Revenu ajouté ✓" : "Dépense ajoutée ✓");
      }
      closeSheet();
      dataChanged();
    });

    if (editing) {
      $("#f-del", el).onclick = async () => {
        if (!(await confirmSheet("Supprimer cette opération ?", `${tx.title} — le solde du compte sera recalculé.`, "Supprimer"))) {
          openAdd({ tx }); // rouvre la fiche si on annule
          return;
        }
        try { await deleteTransaction(tx.id); toast("Supprimé"); dataChanged(); }
        catch (err) { toast(err.message, "err"); }
      };
    }
  }
}
