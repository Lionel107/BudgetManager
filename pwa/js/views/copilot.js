// Copilote : LE seul assistant IA de l'app. Chaque utilisateur utilise SA clé Gemini,
// enregistrée sur son téléphone. Il voit tout le budget, recalculé à chaque message.
import { state, askCopilot, geminiKey } from "../api.js";
import { $, $$, esc, toast } from "../ui.js";

const SUGGESTIONS = [
  "Fais-moi le bilan de mon mois",
  "Je peux me faire un resto ce week-end ?",
  "Où est-ce que je peux économiser ?",
  "Aide-moi à fixer mes budgets",
];

let history = [];      // [{ role: "user" | "assistant", text, error? }]
let sending = false;
let remaining = null;  // messages restants (seulement avec la clé du projet, en secours)
let host = null;
let askingKey = false; // encart de saisie de clé affiché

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
        <input id="c-input" placeholder="Pose ta question…" autocomplete="off" enterkeyhint="send" maxlength="1000" />
        <button class="send" aria-label="Envoyer">➤</button>
      </form>
    </div>`;
  $("[data-new]", el)?.addEventListener("click", () => { clearChat(); renderCopilot(el); });
  $("[data-key]", el).onclick = () => { askingKey = !askingKey || !geminiKey.get(); renderBody(); };
  $("#c-form", el).onsubmit = (e) => { e.preventDefault(); send(); };
  if (!geminiKey.get()) askingKey = true;
  renderBody();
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
    html += `<div class="bubble bot">Salut ! 👋 Je suis ton copilote budget. Demande-moi si tu peux te permettre un achat, où tu en es, ou comment mettre de côté pour un projet.</div>`;
    html += `<div class="chips">${SUGGESTIONS.map((s) => `<button class="chip" type="button">${esc(s)}</button>`).join("")}</div>`;
  }
  for (const m of history) {
    const cls = m.role === "user" ? "me" : `bot${m.error ? " err" : ""}`;
    html += `<div class="bubble ${cls}">${m.role === "user" ? esc(m.text) : md(m.text)}</div>`;
  }
  if (sending) html += `<div class="bubble bot"><span class="typing"><i></i><i></i><i></i></span></div>`;
  if (askingKey && !sending) html += keyBox();
  body.innerHTML = html;
  $$(".chip", body).forEach((c) => c.onclick = () => send(c.textContent));
  mountKeyBox(body);
  body.scrollTop = body.scrollHeight;
  const sub = $("#c-sub", host);
  if (sub) sub.textContent = subtitle();
}

async function send(text) {
  const input = $("#c-input", host);
  const question = (text ?? input.value).trim();
  if (!question || sending) return;
  if (!geminiKey.get()) { askingKey = true; renderBody(); toast("Ajoute d'abord ta clé Gemini.", "err"); return; }
  input.value = "";
  const past = history.filter((m) => !m.error).map(({ role, text: t }) => ({ role, text: t }));
  history.push({ role: "user", text: question });
  sending = true;
  renderBody();
  try {
    const data = await askCopilot(past, question);
    history.push({ role: "assistant", text: data?.reply || "…" });
    if (typeof data?.remaining === "number") remaining = data.remaining;
  } catch (e) {
    const offline = /fetch|network/i.test(String(e?.message));
    history.push({ role: "assistant", text: offline ? "Pas de connexion internet. Réessaie quand tu as du réseau." : e.message, error: true });
    if (e.status === 429) remaining = 0;
    if (e.needKey) askingKey = true;
  } finally {
    sending = false;
    save();
    renderBody();
  }
}
