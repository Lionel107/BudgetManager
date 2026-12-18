// Copilote : LE seul assistant IA de l'app. Chaque utilisateur utilise SA clé Gemini,
// enregistrée sur son téléphone. Il voit tout le budget, recalculé à chaque message.
// C'est un AGENT : il agit dans l'app (dépenses, budgets, objectifs…). Sous son message :
//   • actions faites   → « ✓ Dépense ajoutée … » + bouton Annuler ;
//   • actions risquées → carte « Supprimer … ? » + Confirmer / Non ;
//   • plan de budget   → carte modifiable + « Appliquer ce plan » ;
//   • boutons de réponse rapide, réaction emoji sur ton message, confettis.
import { state, askCopilot, runAction, geminiKey, applyPlan } from "../api.js";
import { $, $$, esc, eur, parseAmount, catEmoji, toast, busy } from "../ui.js";
import { dataChanged } from "./add.js";

export const BUILD_PROMPT = "Construis mon budget avec moi";

const SUGGESTIONS = [
  "Ajoute une dépense",
  "Fais-moi le bilan de mon mois",
  "Je veux mettre de côté pour un projet",
  "Je peux me faire un resto ce week-end ?",
];

let history = [];      // [{ role: "user" | "assistant", text, error? }]
let sending = false;
let remaining = null;  // messages restants (seulement avec la clé du projet, en secours)
let host = null;
let askingKey = false; // encart de saisie de clé affiché
let pending = null;    // message à envoyer à l'ouverture (bouton de l'onglet Budget)

/** Ouvre le copilote avec un message déjà envoyé (ex. « Construis mon budget avec moi »). */
export function startWith(text) { pending = text; }

const storeKey = () => `bm_chat_${state.user?.id}`;

export function loadChat() {
  try { history = JSON.parse(localStorage.getItem(storeKey()) || "[]"); } catch { history = []; }
}
function save() {
  try { localStorage.setItem(storeKey(), JSON.stringify(history.slice(-40))); } catch { /* plein */ }
}
export function clearChat() { history = []; remaining = null; try { localStorage.removeItem(storeKey()); } catch { /* */ } }

/** Markdown léger et sûr : échappement puis **gras**, *italique*, listes, retours ligne. */
function md(text) {
  let html = "", inList = false;
  for (const raw of esc(text).split("\n")) {
    const line = raw.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/(^|\s)\*(\S.+?)\*/g, "$1<em>$2</em>");
    const li = line.match(/^\s*(?:[-*•]|\d+\.)\s+(.*)$/);
    if (li) { if (!inList) { html += "<ul>"; inList = true; } html += `<li>${li[1]}</li>`; continue; }
    if (inList) { html += "</ul>"; inList = false; }
    html += line.trim() ? `${line}<br>` : "<br>";
  }
  if (inList) html += "</ul>";
  return html.replace(/(<br>)+$/, "");
}

export function renderCopilot(el) {
  host = el;
  el.innerHTML = `
    <div class="chat">
      <header class="page-head">
        <div><h1>Copilote</h1><p class="muted" id="c-sub">${subtitle()}</p></div>
        <div class="head-actions">
          ${history.length ? `<button class="chip-btn" data-new>Nouvelle discussion</button>` : ""}
          <button class="icon-btn" data-key aria-label="Ma clé Gemini">🔑</button>
        </div>
      </header>
      <div class="chat-body" id="c-body"></div>
      <form class="chat-foot" id="c-form">
        <button class="foot-btn" type="button" data-photo aria-label="Photographier un ticket">📷</button>
        <input type="file" id="c-file" accept="image/*" hidden />
        <input id="c-input" placeholder="Dis-moi ce qui se passe…" autocomplete="off" enterkeyhint="send" maxlength="1000" />
        ${Speech ? `<button class="foot-btn" type="button" data-mic aria-label="Dicter">🎤</button>` : ""}
        <button class="send" aria-label="Envoyer">➤</button>
      </form>
    </div>`;
  $("[data-new]", el)?.addEventListener("click", () => { clearChat(); renderCopilot(el); });
  $("[data-key]", el).onclick = () => { askingKey = !askingKey || !geminiKey.get(); renderBody(); };
  $("#c-form", el).onsubmit = (e) => { e.preventDefault(); send(); };
  $("[data-mic]", el)?.addEventListener("click", (e) => toggleDictation(e.currentTarget));
  $("[data-photo]", el).onclick = () => {
    if (!geminiKey.get()) { askingKey = true; renderBody(); toast("Ajoute d'abord ta clé Gemini.", "err"); return; }
    $("#c-file", el).click();
  };
  $("#c-file", el).onchange = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const img = await shrink(file);
      const words = $("#c-input", el).value.trim();
      send(words || "Voilà mon ticket 📷", img);
    } catch { toast("Impossible de lire cette photo.", "err"); }
  };
  if (!geminiKey.get()) askingKey = true;
  renderBody();
  if (pending) { const t = pending; pending = null; send(t); }
}

/** Encart de saisie de la clé : une fois, sur ce téléphone. */
function keyBox() {
  const has = !!geminiKey.get();
  return `
    <div class="keybox">
      <strong>${has ? "Ta clé Gemini" : "Une dernière étape 🔑"}</strong>
      <p>${has ? "Elle est enregistrée sur ce téléphone uniquement." : "Le copilote utilise ta propre clé Gemini (gratuite). Crée-la en 1 minute :"}</p>
      ${has ? "" : `<ol>
        <li>Ouvre <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a></li>
        <li>Touche « Create API key », puis copie-la</li>
        <li>Colle-la ici 👇</li>
      </ol>`}
      <input id="k-input" type="password" placeholder="AIza…" autocomplete="off" value="${esc(geminiKey.get())}" />
      <button class="btn" type="button" id="k-save">Enregistrer</button>
      ${has ? `<button class="btn ghost danger-text" type="button" id="k-del">Retirer la clé de ce téléphone</button>` : ""}
    </div>`;
}

function mountKeyBox(body) {
  $("#k-save", body)?.addEventListener("click", () => {
    const k = $("#k-input", body).value.trim();
    if (!k) { toast("Colle ta clé.", "err"); return; }
    geminiKey.set(k);
    askingKey = false;
    toast("Clé enregistrée ✓");
    renderBody();
  });
  $("#k-del", body)?.addEventListener("click", () => {
    geminiKey.set("");
    askingKey = true;
    toast("Clé retirée");
    renderBody();
  });
}

function subtitle() {
  if (remaining != null) return `${remaining} message${remaining > 1 ? "s" : ""} restant${remaining > 1 ? "s" : ""} aujourd'hui`;
  return "Il connaît ton budget, tes objectifs et tes dépenses";
}

function renderBody() {
  const body = host && $("#c-body", host);
  if (!body) return;
  let html = "";
  if (!history.length) {
    html += `<div class="bubble bot">Salut ! 👋 Je suis ton copilote. Dis-moi simplement ce qui se passe (« j'ai payé 30 € de courses », « Netflix 13 € par mois », « supprime le resto d'hier ») et je m'occupe de tout. Je réponds aussi à tes questions sur ton budget.</div>`;
    html += `<button class="btn build-btn" type="button" data-build>🧭 ${BUILD_PROMPT}</button>`;
    html += `<div class="chips">${SUGGESTIONS.map((s) => `<button class="chip" type="button">${esc(s)}</button>`).join("")}</div>`;
  }
  const lastBot = history.length - 1;
  history.forEach((m, i) => {
    const cls = m.role === "user" ? "me" : `bot${m.error ? " err" : ""}`;
    const react = m.reaction ? `<span class="react">${esc(m.reaction)}</span>` : "";
    const pic = m.thumb ? `<img class="bubble-pic" src="${m.thumb}" alt="Photo envoyée">` : "";
    html += `<div class="bubble ${cls}${react ? " has-react" : ""}">${pic}${m.role === "user" ? esc(m.text) : md(m.text)}${react}</div>`;
    if (m.lite) html += `<p class="lite-hint">Réponse du modèle de secours : Google est saturé en ce moment.</p>`;
    if (m.actions?.length) html += actionsHtml(m, i);
    if (m.plan) html += planCard(m, i);
    if (i === lastBot && m.quick?.length && !sending) {
      html += `<div class="chips quick">${m.quick.map((q) => `<button class="chip" type="button">${esc(q)}</button>`).join("")}</div>`;
    }
  });
  if (sending) html += `<div class="bubble bot"><span class="typing"><i></i><i></i><i></i></span><small class="wait-hint" id="c-wait"></small></div>`;
  if (askingKey && !sending) html += keyBox();
  body.innerHTML = html;
  $$(".chip", body).forEach((c) => c.onclick = () => send(c.textContent));
  $("[data-build]", body)?.addEventListener("click", () => send(BUILD_PROMPT));
  mountKeyBox(body);
  mountPlans(body);
  mountActions(body);
  body.scrollTop = body.scrollHeight;
  const sub = $("#c-sub", host);
  if (sub) sub.textContent = subtitle();
}

// Pendant l'attente : de quoi patienter, sans inventer ce que fait l'IA.
let hintTimer = null;
function waitHints() {
  const steps = [[3000, "Je réfléchis…"], [12000, "Encore un instant…"], [30000, "Google est lent en ce moment, je patiente…"]];
  let i = 0;
  const next = () => {
    if (i >= steps.length) return;
    const [at, label] = steps[i++];
    hintTimer = setTimeout(() => { const el = $("#c-wait", host); if (el) el.textContent = label; next(); }, at - (steps[i - 2]?.[0] ?? 0));
  };
  clearTimeout(hintTimer);
  next();
}

async function send(text, image = null) {
  const input = $("#c-input", host);
  const question = (text ?? input.value).trim();
  if (!question || sending) return;
  stopDictation();
  if (!geminiKey.get()) { askingKey = true; renderBody(); toast("Ajoute d'abord ta clé Gemini.", "err"); return; }
  input.value = "";
  // Une question restée sans réponse (erreur) n'est pas renvoyée : elle embrouillerait la suite.
  const past = history.filter((m, i) => !m.error && !(m.role === "user" && history[i + 1]?.error)).map((m) => ({ role: m.role, text: memo(m) }));
  const mine = { role: "user", text: question, ...(image ? { thumb: image.thumb } : {}) };
  history.push(mine);
  sending = true;
  renderBody();
  waitHints();
  try {
    const data = await askCopilot(past, question, image ? { mime: "image/jpeg", data: image.data } : null);
    const m = { role: "assistant", text: data?.reply || "…" };
    if (data?.plan) m.plan = data.plan;
    if (data?.actions?.length) m.actions = data.actions;
    if (data?.quickReplies?.length) m.quick = data.quickReplies;
    if (data?.memory) m.memory = data.memory;
    if (/lite/.test(data?.model || "")) m.lite = true;
    history.push(m);
    if (data?.reaction) mine.reaction = data.reaction;
    if (typeof data?.remaining === "number") remaining = data.remaining;
    if (data?.fx) setTimeout(() => celebrate(data.fx), 250);
    if (data?.changed) { buzz(); dataChanged(); }
  } catch (e) {
    const offline = /fetch|network/i.test(String(e?.message));
    history.push({ role: "assistant", text: offline ? "Pas de connexion internet. Réessaie quand tu as du réseau." : e.message, error: true });
    if (e.status === 429) remaining = 0;
    if (e.needKey) askingKey = true;
  } finally {
    sending = false;
    clearTimeout(hintTimer);
    save();
    renderBody();
  }
}

// ---------------------------------------------------------------------------
// Carte « plan proposé »
// ---------------------------------------------------------------------------

/** Rappel texte du plan pour l'IA (elle se souvient de ce qu'elle a proposé et de ce qui a été appliqué). */
function planMemo(m) {
  const p = m.plan, bits = [];
  if (p.monthlyIncome && !p.incomeOff) bits.push(`revenu ${p.monthlyIncome} €`);
  p.budgets.filter((b) => !b.off).forEach((b) => bits.push(`${b.category} ${b.amount} €`));
  p.objectives.filter((o) => !o.off).forEach((o) => bits.push(`objectif ${o.title} ${o.target} €${o.date ? ` pour le ${o.date}` : ""}`));
  return `[Plan proposé : ${bits.join(", ")} — ${m.applied ? "APPLIQUÉ par l'utilisateur" : "pas encore appliqué"}]`;
}

const monthsUntil = (date) => {
  if (!date) return 12;
  const d = new Date(date + "T00:00:00Z"), n = new Date();
  return Math.max(1, (d.getUTCFullYear() - n.getUTCFullYear()) * 12 + (d.getUTCMonth() - n.getUTCMonth()));
};

/** Totaux du budget UNE FOIS le plan appliqué (calculés ici, jamais par l'IA). */
function planTotals(p) {
  const s = state.summary || {};
  const income = (p.monthlyIncome > 0 && !p.incomeOff ? p.monthlyIncome : 0) || Number(state.profile?.monthly_income) || 0;
  const budgets = new Map((s.budgets || []).filter((b) => b.period === "MONTHLY").map((b) => [b.categoryId, b.limit]));
  p.budgets.filter((b) => !b.off).forEach((b) => budgets.set(b.categoryId, b.amount));
  const spend = [...budgets.values()].reduce((a, v) => a + v, 0);
  const objs = new Map((s.objectives || []).filter((o) => o.type === "SAVINGS").map((o) => [o.id, o.monthlyNeeded]));
  let n = 0;
  p.objectives.filter((o) => !o.off).forEach((o) => objs.set(o.id ?? `new${n++}`, Math.max(0, o.target - (o.saved || 0)) / monthsUntil(o.date)));
  const save = [...objs.values()].reduce((a, v) => a + v, 0);
  return { income, spend, save, left: income - spend - save };
}

function totalsHtml(p) {
  const t = planTotals(p);
  if (!t.income) return `<p class="plan-sum">Budgets : ${eur(t.spend)}/mois · Objectifs : ${eur(t.save)}/mois</p>`;
  const ok = t.left >= 0;
  return `<p class="plan-sum ${ok ? "" : "over"}">${eur(t.income)} de revenu − ${eur(t.spend)} de budgets − ${eur(t.save)} d'épargne
    = <strong>${ok ? `${eur(t.left)} de marge` : `${eur(-t.left)} de trop`}</strong>${ok ? " ✓" : " : baisse un montant ou décale un objectif"}</p>`;
}

function planCard(m, i) {
  const p = m.plan;
  const cat = (id) => state.categories.find((c) => c.id === id);
  const dis = m.applied ? "disabled" : "";
  const check = (on, attr) => `<input type="checkbox" ${on ? "checked" : ""} ${attr} ${dis}>`;
  const amt = (v, attr) => `<input class="plan-amt" inputmode="decimal" value="${v}" ${attr} ${dis}>`;
  let rows = "";
  if (p.monthlyIncome) {
    rows += `<label class="plan-row">${check(!p.incomeOff, 'data-k="income-off"')}<span class="ico">💶</span>
      <span class="plan-main"><strong>Revenu mensuel</strong></span>${amt(p.monthlyIncome, 'data-k="income"')}<span>€</span></label>`;
  }
  p.budgets.forEach((b, j) => {
    rows += `<label class="plan-row">${check(!b.off, `data-k="b-off" data-j="${j}"`)}<span class="ico">${catEmoji(cat(b.categoryId) || { name: b.category })}</span>
      <span class="plan-main"><strong>${esc(b.category)}</strong><small>${b.previous != null ? `avant ${eur(b.previous)}` : "nouveau budget"}</small></span>
      ${amt(b.amount, `data-k="b" data-j="${j}"`)}<span>€</span></label>`;
  });
  p.objectives.forEach((o, j) => {
    const when = o.date ? ` · ${new Date(o.date + "T12:00:00Z").toLocaleDateString("fr-FR", { month: "long", year: "numeric" })}` : "";
    rows += `<label class="plan-row">${check(!o.off, `data-k="o-off" data-j="${j}"`)}<span class="ico">🎯</span>
      <span class="plan-main"><strong>${esc(o.title)}</strong><small>${o.id ? "objectif modifié" : "nouvel objectif"}${when}</small></span>
      ${amt(o.target, `data-k="o" data-j="${j}"`)}<span>€</span></label>`;
  });
  return `
    <div class="plan" data-plan="${i}">
      <div class="plan-head"><strong>📋 Plan proposé</strong>${m.applied ? `<span class="chip-ok">✓ Appliqué</span>` : `<small class="muted">Montants modifiables</small>`}</div>
      ${rows}
      <div class="plan-total">${totalsHtml(p)}</div>
      ${m.applied ? `<p class="hint">Tu peux tout retoucher à la main dans l'onglet Budget.</p>`
        : `<button class="btn" type="button" data-apply>Appliquer ce plan</button>`}
    </div>`;
}

function mountPlans(body) {
  $$("[data-plan]", body).forEach((card) => {
    const m = history[Number(card.dataset.plan)];
    if (!m?.plan || m.applied) return;
    const p = m.plan;
    const refreshTotal = () => { $(".plan-total", card).innerHTML = totalsHtml(p); save(); };
    $$("input", card).forEach((inp) => {
      const k = inp.dataset.k, j = Number(inp.dataset.j);
      if (inp.type === "checkbox") {
        inp.onchange = () => {
          if (k === "income-off") p.incomeOff = !inp.checked;
          if (k === "b-off") p.budgets[j].off = !inp.checked;
          if (k === "o-off") p.objectives[j].off = !inp.checked;
          refreshTotal();
        };
      } else {
        inp.oninput = () => {
          const v = parseAmount(inp.value);
          if (!(v > 0)) return;
          if (k === "income") p.monthlyIncome = v;
          if (k === "b") p.budgets[j].amount = v;
          if (k === "o") p.objectives[j].target = v;
          refreshTotal();
        };
      }
    });
    $("[data-apply]", card).onclick = async (e) => {
      const chosen = {
        monthlyIncome: p.incomeOff ? null : p.monthlyIncome,
        budgets: p.budgets.filter((b) => !b.off),
        objectives: p.objectives.filter((o) => !o.off),
      };
      if (!chosen.monthlyIncome && !chosen.budgets.length && !chosen.objectives.length) { toast("Rien de coché.", "err"); return; }
      const ok = await busy(e.currentTarget, async () => { await applyPlan(chosen); return true; });
      if (!ok) return; // erreur déjà affichée par busy()
      m.applied = true;
      save();
      toast("Budget mis à jour ✓");
      renderBody();
      dataChanged();
    };
  });
}

// ---------------------------------------------------------------------------
// Actions de l'agent (faites → Annuler ; risquées → Confirmer / Non)
// ---------------------------------------------------------------------------

/** Ce que l'IA doit se rappeler d'un message : son texte + plan + actions (et leur sort). */
function memo(m) {
  let t = m.text;
  if (m.memory) t += `\n[Mémo : ${m.memory}]`;
  if (m.plan) t += `\n${planMemo(m)}`;
  if (m.actions?.length) {
    const st = { done: "fait", pending: "attend la confirmation", error: "échec", undone: "ANNULÉ par l'utilisateur", refused: "REFUSÉ par l'utilisateur" };
    t += `\n[Actions : ${m.actions.map((a) => `${a.label} (${st[a.status] || a.status})`).join(" ; ")}]`;
  }
  return t;
}

function actionsHtml(m, i) {
  return `<div class="acts" data-acts="${i}">${m.actions.map((a, j) => {
    if (a.status === "pending") {
      return `<div class="act pending"><span class="act-label">${esc(a.label)}</span>
        <div class="act-btns"><button class="btn ghost" type="button" data-no="${j}">Non</button>
        <button class="btn ${/^Supprimer|^Arrêter/.test(a.label) ? "danger" : ""}" type="button" data-yes="${j}">Confirmer</button></div></div>`;
    }
    const icon = { done: "✓", undone: "↩︎", refused: "✕", error: "⚠️" }[a.status] || "•";
    const undo = a.status === "done" && a.undo ? `<button class="act-undo" type="button" data-undo="${j}">Annuler</button>` : "";
    return `<div class="act ${a.status}"><span class="act-ico">${icon}</span><span class="act-label">${esc(a.label)}</span>${undo}</div>`;
  }).join("")}</div>`;
}

function mountActions(body) {
  $$("[data-acts]", body).forEach((box) => {
    const m = history[Number(box.dataset.acts)];
    if (!m?.actions) return;
    const run = async (btn, j, act, onOk) => {
      const ok = await busy(btn, async () => {
        const r = await runAction(act);
        onOk(r);
        return true;
      });
      if (!ok) return;
      save();
      renderBody();
      buzz();
      dataChanged();
    };
    $$("[data-undo]", box).forEach((b) => b.onclick = () => {
      const j = Number(b.dataset.undo), a = m.actions[j];
      run(b, j, a.undo, () => { a.status = "undone"; a.label = `${a.label} — annulé`; delete a.undo; toast("Annulé ↩︎"); });
    });
    $$("[data-yes]", box).forEach((b) => b.onclick = () => {
      const j = Number(b.dataset.yes), a = m.actions[j];
      run(b, j, a.confirm, (r) => { m.actions[j] = r.action || { label: a.label.replace(/ \?$/, ""), status: "done" }; toast("C'est fait ✓"); });
    });
    $$("[data-no]", box).forEach((b) => b.onclick = () => {
      const a = m.actions[Number(b.dataset.no)];
      a.status = "refused";
      a.label = a.label.replace(/ \?$/, "") + " — laissé tel quel";
      delete a.confirm;
      save();
      renderBody();
    });
  });
}

// ---------------------------------------------------------------------------
// Petites interactions : vibration, confettis & co
// ---------------------------------------------------------------------------
const buzz = () => { try { navigator.vibrate?.(12); } catch { /* */ } };

const FX = {
  confettis: ["🎉", "🎊", "✨", "🟩", "🟨", "🟦"],
  billets: ["💸", "💶", "💰", "🪙"],
  coeurs: ["💚", "💖", "🫶", "💛"],
  etoiles: ["⭐", "🌟", "✨", "💫"],
};

/** Pluie d'emojis plein écran (~2 s), désactivée si l'utilisateur limite les animations. */
function celebrate(kind) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const set = FX[kind] || FX.confettis;
  const layer = document.createElement("div");
  layer.className = "fx-layer";
  layer.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 28; i++) {
    const s = document.createElement("span");
    s.textContent = set[i % set.length];
    s.style.left = `${Math.random() * 100}%`;
    s.style.fontSize = `${18 + Math.random() * 18}px`;
    s.style.animationDelay = `${Math.random() * 0.6}s`;
    s.style.animationDuration = `${1.6 + Math.random() * 1.2}s`;
    s.style.setProperty("--drift", `${(Math.random() - 0.5) * 120}px`);
    s.style.setProperty("--spin", `${(Math.random() - 0.5) * 720}deg`);
    layer.appendChild(s);
  }
  document.body.appendChild(layer);
  try { navigator.vibrate?.([20, 60, 20]); } catch { /* */ }
  setTimeout(() => layer.remove(), 3200);
}

// ---------------------------------------------------------------------------
// Dictée (reconnaissance vocale du navigateur, gratuite, en français)
// ---------------------------------------------------------------------------
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;

function stopDictation() {
  if (!rec) return;
  const r = rec;
  rec = null;
  try { r.stop(); } catch { /* déjà arrêtée */ }
}

function toggleDictation(btn) {
  if (rec) { stopDictation(); return; }
  if (!geminiKey.get()) { askingKey = true; renderBody(); toast("Ajoute d'abord ta clé Gemini.", "err"); return; }
  const input = $("#c-input", host);
  const r = new Speech();
  r.lang = "fr-FR";
  r.interimResults = true;
  r.continuous = false;
  let finalText = "", sent = false;
  r.onresult = (e) => {
    let live = "";
    for (const res of e.results) {
      if (res.isFinal) finalText = res[0].transcript;
      else live += res[0].transcript;
    }
    input.value = (finalText || live).trim();
  };
  r.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") toast("Autorise le micro pour dicter.", "err");
    else if (e.error !== "aborted" && e.error !== "no-speech") toast("Je n'ai pas bien entendu, réessaie.", "err");
  };
  r.onend = () => {
    btn.classList.remove("listening");
    input.placeholder = "Dis-moi ce qui se passe…";
    const wasMine = rec === r;
    rec = null;
    // Phrase terminée : envoi automatique (l'utilisateur garde la main s'il a coupé lui-même).
    if (wasMine && !sent && finalText.trim()) { sent = true; send(finalText); }
  };
  rec = r;
  btn.classList.add("listening");
  input.value = "";
  input.placeholder = "Je t'écoute… 🎙️";
  try { r.start(); buzz(); } catch { rec = null; btn.classList.remove("listening"); }
}

// ---------------------------------------------------------------------------
// Photo d'un ticket : réduite sur le téléphone avant l'envoi (≈ 150-300 Ko)
// ---------------------------------------------------------------------------
async function shrink(file) {
  const bmp = await createImageBitmap(file).catch(async () => {
    const url = URL.createObjectURL(file);
    const im = new Image();
    await new Promise((ok, ko) => { im.onload = ok; im.onerror = ko; im.src = url; });
    return im;
  });
  const draw = (max, q) => {
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", q);
  };
  const full = draw(1400, 0.8);
  return { data: full.split(",")[1], thumb: draw(220, 0.6) };
}
