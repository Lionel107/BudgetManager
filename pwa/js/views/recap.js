// Récap du mois façon « stories » : 5-6 écrans plein écran, on touche à droite
// pour avancer, à gauche pour revenir. Chiffres calculés par le serveur
// (copilot, mode "recap") ; la phrase de fin est écrite par l'IA si la clé est là.
import { loadRecap } from "../api.js";
import { currentKey, shiftKey, cycleBounds, cycleName } from "../cycle.js";
import { $, $$, esc, eur, catEmoji, toast } from "../ui.js";

const seenKey = (ym) => `bm_recap_seen_${ym}`;
export const recapSeen = (ym) => { try { return !!localStorage.getItem(seenKey(ym)); } catch { return true; } };

/** Mois précédent (« 2026-11 » en décembre). */
/** Dernier mois budgétaire TERMINÉ (il finit la veille du jour de paie). */
export const previousYm = () => shiftKey(currentKey(), -1);

/** Nombre de jours depuis le début du mois budgétaire en cours (0 = jour de paie). */
export function daysIntoCycle() {
  const d = new Date();
  const today = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.floor((today - cycleBounds(currentKey()).start.getTime()) / 86400000);
}
export { cycleName };

const SLIDE_MS = 6000;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const longDate = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });

function slides(r) {
  const list = [];
  list.push({
    bg: "g1", html: `
      <p class="rc-kicker">Ton récap</p>
      <p class="rc-emoji big">🎁</p>
      <h2 class="rc-title">${esc(cap(r.month))}</h2>
      <p class="rc-sub">${r.count} opération${r.count > 1 ? "s" : ""} passées au crible. Prêt ?</p>
      <p class="rc-hint">Touche pour avancer →</p>`,
  });
  list.push({
    bg: "g2", html: `
      <p class="rc-kicker">Ce mois-ci, tu as dépensé</p>
      <p class="rc-num">${eur(r.spent)}</p>
      <p class="rc-sub">et tu as reçu <strong>${eur(r.income)}</strong></p>
      ${r.prevSpent ? `<p class="rc-chip">${r.spent <= r.prevSpent ? `📉 ${eur(r.prevSpent - r.spent)} de moins` : `📈 ${eur(r.spent - r.prevSpent)} de plus`} que le mois d'avant</p>` : ""}`,
  });
  if (r.top) {
    list.push({
      bg: "g3", html: `
        <p class="rc-kicker">Ta catégorie n°1</p>
        <p class="rc-emoji big">${catEmoji({ name: r.top.name, icon_name: r.top.icon })}</p>
        <h2 class="rc-title">${esc(r.top.name)}</h2>
        <p class="rc-num sm">${eur(r.top.amount)}</p>
        <p class="rc-sub">soit ${r.top.pct} % de tes dépenses</p>`,
    });
  }
  if (r.biggest) {
    list.push({
      bg: "g4", html: `
        <p class="rc-kicker">Ta plus grosse dépense</p>
        <p class="rc-emoji">${catEmoji({ name: r.biggest.category || r.biggest.title, icon_name: r.biggest.icon })}</p>
        <h2 class="rc-title">${esc(r.biggest.title)}</h2>
        <p class="rc-num sm">${eur(r.biggest.amount)}</p>
        <p class="rc-sub">le ${esc(longDate(r.biggest.date))}</p>`,
    });
  }
  const facts = [];
  if (r.drop) facts.push(`<li><span>👏</span>${esc(r.drop.name)} : <strong>${eur(Math.abs(r.drop.diff))} de moins</strong> que le mois d'avant</li>`);
  if (r.rise) facts.push(`<li><span>👀</span>${esc(r.rise.name)} : ${eur(r.rise.diff)} de plus</li>`);
  if (r.noSpendDays) facts.push(`<li><span>🧘</span><strong>${r.noSpendDays} jour${r.noSpendDays > 1 ? "s" : ""}</strong> sans aucune dépense</li>`);
  if (r.favoriteDay) facts.push(`<li><span>🛍️</span>Ton jour le plus dépensier : le <strong>${esc(r.favoriteDay.day)}</strong></li>`);
  if (r.budgets.total) facts.push(`<li><span>🎯</span><strong>${r.budgets.kept} budget${r.budgets.kept > 1 ? "s" : ""} tenu${r.budgets.kept > 1 ? "s" : ""}</strong> sur ${r.budgets.total}</li>`);
  if (facts.length) {
    list.push({ bg: "g5", html: `<p class="rc-kicker">Le saviez-tu ?</p><ul class="rc-facts">${facts.slice(0, 4).join("")}</ul>` });
  }
  const pos = r.net >= 0;
  list.push({
    bg: pos ? "g6" : "g7", final: true, html: `
      <p class="rc-kicker">${pos ? "Au final, tu as mis de côté" : "Au final, le mois a coûté"}</p>
      <p class="rc-num">${pos ? "+" : "−"}${eur(Math.abs(r.net))}</p>
      ${r.objectives.map((o) => `<p class="rc-obj">🎯 ${esc(o.title)} <span>${eur(o.saved)} / ${eur(o.target)}</span>
        <i><b style="width:${Math.min(100, (o.saved / o.target) * 100)}%"></b></i></p>`).join("")}
      <p class="rc-line">« ${esc(r.line)} »</p>
      <div class="rc-actions">
        <button class="btn ghost" type="button" data-share>Partager</button>
        <button class="btn" type="button" data-close>Terminer</button>
      </div>`,
  });
  return list;
}

/** Ouvre le récap d'un mois (« AAAA-MM »). */
export async function openRecap(ym = previousYm()) {
  const layer = document.createElement("div");
  layer.className = "recap";
  layer.innerHTML = `<div class="rc-slide g1"><p class="rc-emoji big">🎁</p><p class="rc-sub">On prépare ton récap…</p></div>`;
  document.body.appendChild(layer);
  document.body.classList.add("noscroll");
  let r;
  try { r = await loadRecap(ym); }
  catch (e) { layer.remove(); document.body.classList.remove("noscroll"); toast(e.message, "err"); return; }
  if (r.empty) {
    layer.remove(); document.body.classList.remove("noscroll");
    toast(`Pas encore d'opérations en ${r.month}.`, "err");
    return;
  }
  try { localStorage.setItem(seenKey(ym), "1"); } catch { /* */ }
  play(layer, r, slides(r));
}

function play(layer, r, list) {
  let i = 0, timer = null, paused = false;
  layer.innerHTML = `
    <div class="rc-bars">${list.map(() => `<span><i></i></span>`).join("")}</div>
    <button class="rc-x" type="button" aria-label="Fermer">✕</button>
    <div class="rc-stage"></div>`;
  const stage = $(".rc-stage", layer);
  const bars = $$(".rc-bars i", layer);
  const close = () => { clearTimeout(timer); layer.remove(); document.body.classList.remove("noscroll"); document.removeEventListener("keydown", onKey); };
  const show = (k) => {
    i = Math.max(0, Math.min(list.length - 1, k));
    const s = list[i];
    stage.innerHTML = `<div class="rc-slide ${s.bg}">${s.html}</div>`;
    bars.forEach((b, j) => { b.style.transition = "none"; b.style.width = j < i ? "100%" : "0%"; });
    clearTimeout(timer);
    if (!s.final) {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        bars[i].style.transition = `width ${SLIDE_MS}ms linear`;
        bars[i].style.width = "100%";
      }));
      timer = setTimeout(() => { if (!paused) show(i + 1); }, SLIDE_MS);
    } else {
      bars[i].style.width = "100%";
      $("[data-close]", stage).onclick = close;
      $("[data-share]", stage).onclick = () => share(r);
    }
  };
  stage.addEventListener("click", (e) => {
    if (e.target.closest("button")) return;
    const x = e.clientX / window.innerWidth;
    show(x < 0.3 ? i - 1 : i + 1);
  });
  // Appui long = pause (comme les stories)
  stage.addEventListener("pointerdown", () => { paused = true; });
  stage.addEventListener("pointerup", () => { paused = false; });
  const onKey = (e) => { if (e.key === "Escape") close(); if (e.key === "ArrowRight") show(i + 1); if (e.key === "ArrowLeft") show(i - 1); };
  document.addEventListener("keydown", onKey);
  $(".rc-x", layer).onclick = close;
  show(0);
}

// ---------------------------------------------------------------------------
// Partage : une image 1080×1350 dessinée sur un canvas
// ---------------------------------------------------------------------------
async function share(r) {
  const W = 1080, H = 1350;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d");
  const grad = g.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, "#0fb985"); grad.addColorStop(1, "#06b6d4");
  g.fillStyle = grad; g.fillRect(0, 0, W, H);
  const font = (w, s) => `${w} ${s}px -apple-system, "Segoe UI", Roboto, sans-serif`;
  g.fillStyle = "#04140e"; g.textAlign = "left";
  g.font = font(600, 44); g.fillText("Mon récap BudgetManager", 80, 140);
  g.font = font(800, 92); g.fillText(cap(r.month), 80, 250);
  const rows = [
    ["Dépensé", eur(r.spent)],
    ["Reçu", eur(r.income)],
    [r.net >= 0 ? "Mis de côté" : "Solde", `${r.net >= 0 ? "+" : "−"}${eur(Math.abs(r.net))}`],
    r.top ? ["Catégorie n°1", `${r.top.name} (${r.top.pct} %)`] : null,
    r.budgets.total ? ["Budgets tenus", `${r.budgets.kept} / ${r.budgets.total}`] : null,
    r.noSpendDays ? ["Jours sans dépense", String(r.noSpendDays)] : null,
  ].filter(Boolean);
  let y = 400;
  g.fillStyle = "rgba(255,255,255,.88)";
  g.beginPath(); g.roundRect(60, y - 70, W - 120, rows.length * 110 + 40, 40); g.fill();
  rows.forEach(([k, v]) => {
    g.fillStyle = "#5b6b65"; g.font = font(500, 40); g.fillText(k, 110, y);
    g.fillStyle = "#0c1512"; g.font = font(750, 46); g.textAlign = "right"; g.fillText(v, W - 110, y); g.textAlign = "left";
    y += 110;
  });
  // Phrase de fin, sur plusieurs lignes
  g.fillStyle = "#04140e"; g.font = font(600, 42);
  let line = "", ly = y + 90;
  for (const w of `« ${r.line} »`.split(" ")) {
    if (g.measureText(line + w).width > W - 160) { g.fillText(line, 80, ly); line = ""; ly += 58; }
    line += w + " ";
  }
  g.fillText(line, 80, ly);
  const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
  const file = new File([blob], `recap-${r.ym}.png`, { type: "image/png" });
  try {
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: `Mon récap de ${r.month}` }); return; }
  } catch (e) { if (e?.name === "AbortError") return; }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast("Image enregistrée ✓");
}
