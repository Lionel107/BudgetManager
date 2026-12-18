// Outils d'affichage partagés : DOM, formatage, feuilles (bottom sheets), toasts.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Échappe le HTML (toute donnée utilisateur passe par ici avant innerHTML). */
export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** 1234.5 → « 1 234,50 € » ; les montants ronds n'affichent pas de centimes. */
export function eur(n, { sign = false } = {}) {
  const v = Number(n) || 0;
  const round = Math.abs(v - Math.round(v)) < 0.005;
  const s = Math.abs(v).toLocaleString("fr-FR", {
    minimumFractionDigits: round ? 0 : 2,
    maximumFractionDigits: round ? 0 : 2,
  });
  const prefix = v < 0 ? "−" : sign ? "+" : "";
  return `${prefix}${s} €`;
}

/** « 12,5 » ou « 12.5 » → 12.5 ; NaN si invalide. */
export function parseAmount(s) {
  const v = parseFloat(String(s ?? "").replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : NaN;
}

const MOIS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
export const monthName = (ym) => { const [y, m] = ym.split("-").map(Number); return `${MOIS[m - 1]} ${y}`; };
export const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
export const currentYm = () => todayIso().slice(0, 7);

/** « 2026-12-05 » → « Aujourd'hui » / « Hier » / « mer. 3 déc. ». */
export function dayLabel(iso) {
  const d = String(iso).slice(0, 10);
  const t = todayIso();
  const y = new Date(); y.setDate(y.getDate() - 1);
  const yIso = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, "0")}-${String(y.getDate()).padStart(2, "0")}`;
  if (d === t) return "Aujourd'hui";
  if (d === yIso) return "Hier";
  return new Date(d + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
}

export const shortDate = (iso) => new Date(String(iso).slice(0, 10) + "T12:00:00")
  .toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });

// ---------------------------------------------------------------------------
// Icônes de catégories : les noms Material de la base deviennent des emojis.
// ---------------------------------------------------------------------------
const ICON_EMOJI = {
  restaurant: "🛒", directions_car: "🚗", home: "🏠", sports_esports: "🎮", local_hospital: "💊",
  shopping_bag: "🛍️", school: "🎓", account_balance: "💼", work: "💻", trending_up: "📈",
  flight: "✈️", pets: "🐾", child_care: "🧸", fitness_center: "🏋️", phone: "📱", wifi: "📶",
  bolt: "⚡", local_cafe: "☕", movie: "🎬", savings: "🐷", card_giftcard: "🎁", receipt: "🧾",
};
const NAME_EMOJI = [
  [/aliment|course|super/i, "🛒"], [/resto|bar|caf/i, "🍽️"], [/transport|essence|carbur|voiture/i, "🚗"],
  [/loge|loyer|maison/i, "🏠"], [/loisir|sortie|jeu/i, "🎮"], [/sant|pharma|médec|medec/i, "💊"],
  [/shop|vêt|vet|habil/i, "🛍️"], [/éduc|educ|école|ecole/i, "🎓"], [/salaire/i, "💼"],
  [/freelance|presta/i, "💻"], [/invest|placement/i, "📈"], [/voyage|vacance/i, "✈️"],
  [/abonn|stream/i, "📺"], [/télé|tele|internet|mobile/i, "📱"], [/énerg|energ|électr|electr|gaz/i, "⚡"],
  [/assur/i, "🛡️"], [/impôt|impot|tax/i, "🧾"], [/enfant|bébé|bebe/i, "🧸"], [/animal|chien|chat/i, "🐾"],
  [/sport/i, "🏋️"], [/cadeau/i, "🎁"], [/banque|frais/i, "🏦"],
];
/** Emojis proposés pour une nouvelle catégorie. */
export const CAT_CHOICES = ["🛒", "🍽️", "🚗", "🏠", "🎮", "💊", "🛍️", "🎓", "✈️", "📱", "⚡", "🛡️",
  "🧸", "🐾", "🏋️", "🎁", "☕", "🍺", "💇", "📚", "🎵", "🚬", "🔧", "🌱", "💼", "💻", "📈", "💰"];

export function catEmoji(cat) {
  if (!cat) return "💸";
  // Emoji choisi à la création (rangé dans icon_name) : prioritaire.
  if (cat.icon_name && /\p{Extended_Pictographic}/u.test(cat.icon_name)) return cat.icon_name;
  for (const [re, e] of NAME_EMOJI) if (re.test(cat.name || "")) return e;
  return ICON_EMOJI[cat.icon_name] || (cat.category_type === "INCOME" ? "💰" : "💸");
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------
let toastTimer;
export function toast(msg, kind = "ok") {
  const el = $("#toast");
  el.textContent = msg;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = "toast"; }, 2600);
}

// ---------------------------------------------------------------------------
// Feuille (bottom sheet) : une seule ouverte à la fois.
// ---------------------------------------------------------------------------
let onSheetClose = null;

/**
 * Ouvre une feuille. [html] = contenu ; [mount(el)] branche les événements.
 * [full] = plein écran (saisie). Renvoie l'élément de contenu.
 */
export function openSheet(html, mount, { full = false, onClose = null } = {}) {
  const sheet = $("#sheet");
  const body = $("#sheet-body");
  body.innerHTML = `<div class="grab"></div>${html}`;
  sheet.classList.toggle("full", full);
  sheet.classList.add("open");
  $("#scrim").classList.add("open");
  document.body.classList.add("noscroll");
  onSheetClose = onClose;
  mount?.(body);
  return body;
}

export function closeSheet() {
  $("#sheet").classList.remove("open");
  $("#scrim").classList.remove("open");
  document.body.classList.remove("noscroll");
  const cb = onSheetClose; onSheetClose = null;
  cb?.();
}

/** Confirmation simple dans une feuille. Résout true / false. */
export function confirmSheet(title, text, okLabel = "Confirmer", danger = true) {
  return new Promise((resolve) => {
    let answered = false;
    openSheet(`
      <h2>${esc(title)}</h2>
      <p class="muted">${esc(text)}</p>
      <button class="btn ${danger ? "danger" : ""}" data-ok>${esc(okLabel)}</button>
      <button class="btn ghost" data-cancel>Annuler</button>`,
    (el) => {
      $("[data-ok]", el).onclick = () => { answered = true; closeSheet(); resolve(true); };
      $("[data-cancel]", el).onclick = () => closeSheet();
    },
    { onClose: () => { if (!answered) resolve(false); } });
  });
}

/** Désactive un bouton le temps d'une action asynchrone ; affiche l'erreur en toast. */
export async function busy(btn, fn) {
  if (btn.disabled) return;
  btn.disabled = true;
  try { return await fn(); }
  catch (e) { console.error(e); toast(e?.message || "Une erreur est survenue.", "err"); }
  finally { btn.disabled = false; }
}
