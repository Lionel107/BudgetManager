// Copilote : LE seul assistant IA de l'app. Aucune clé à saisir (clé côté serveur,
// quota quotidien). Il voit tout le budget de l'utilisateur, recalculé à chaque message.
import { state, askCopilot } from "../api.js";
import { $, $$, esc } from "../ui.js";

const SUGGESTIONS = [
  "Fais-moi le bilan de mon mois",
  "Je peux me faire un resto ce week-end ?",
  "Où est-ce que je peux économiser ?",
  "Aide-moi à fixer mes budgets",
];

let history = [];      // [{ role: "user" | "assistant", text, error? }]
let sending = false;
let remaining = null;  // messages restants aujourd'hui (connu après le 1er envoi)
let host = null;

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
        ${history.length ? `<button class="chip-btn" data-new>Nouvelle discussion</button>` : ""}
      </header>
      <div class="chat-body" id="c-body"></div>
      <form class="chat-foot" id="c-form">
        <input id="c-input" placeholder="Pose ta question…" autocomplete="off" enterkeyhint="send" maxlength="1000" />
        <button class="send" aria-label="Envoyer">➤</button>
      </form>
    </div>`;
  $("[data-new]", el)?.addEventListener("click", () => { clearChat(); renderCopilot(el); });
  $("#c-form", el).onsubmit = (e) => { e.preventDefault(); send(); };
  renderBody();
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
  body.innerHTML = html;
  $$(".chip", body).forEach((c) => c.onclick = () => send(c.textContent));
  body.scrollTop = body.scrollHeight;
  const sub = $("#c-sub", host);
  if (sub) sub.textContent = subtitle();
}

async function send(text) {
  const input = $("#c-input", host);
  const question = (text ?? input.value).trim();
  if (!question || sending) return;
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
  } finally {
    sending = false;
    save();
    renderBody();
  }
}
