// Ma banque : guide pas à pas, liste « À valider », gestion de la connexion.
import { state, loadBase, createAccount, correctBalance } from "../api.js";
import { $, $$, esc, eur, catEmoji, dayLabel, shortDate, openSheet, closeSheet, confirmSheet, toast, busy } from "../ui.js";
import { cycleBounds, currentKey } from "../cycle.js";
import { dataChanged } from "./add.js";
import { findDuplicates, upcomingCharge, guessCategory } from "../bank-match.js";
import {
  loadBank, saveBank, findAppId, importKey, callBank, callbackUrl, startAuth, takeReturn, parsePasted, finishAuth,
  bankBalance, syncBank, disconnectBank, matchingData, acceptOperation, acceptTransfer, markOperation,
} from "../bank.js";

const CP = "https://enablebanking.com/cp/applications";
const isIosApp = () => /iphone|ipad|ipod/i.test(navigator.userAgent)
  && (navigator.standalone === true || matchMedia("(display-mode: standalone)").matches);
const todayIso = () => new Date().toISOString().slice(0, 10);
const isOver = (l) => l.expired || (l.validUntil && Date.parse(l.validUntil) < Date.now());

// ---------------------------------------------------------------------------
// Guide
// ---------------------------------------------------------------------------
// L'avancement est gardé : on peut quitter l'app (créer le compte, valider à la banque) et revenir.
const stepKey = () => `bm_bank_step_${state.user?.id}`;
const savedStep = () => Number(localStorage.getItem(stepKey())) || 0;
const STEPS = ["Avant de commencer", "Ton compte Enable Banking", "Ton application", "Relier ta banque", "Ta clé", "Connexion", "Tes comptes"];

/** Ouvre le guide à l'étape [step], ou là où on s'était arrêté. */
export async function openBankGuide(step = null) {
  let cfg;
  try { cfg = await loadBank(); } catch (e) { toast(e.message, "err"); return; }
  let at = step ?? savedStep();
  if (cfg?.appId && step === null) at = 5; // clé déjà là : on reprend à la connexion
  if (!cfg?.appId && at > 4) at = 4;
  showStep(Math.min(at, 5), cfg);
}

function frame(i, html, mount, { next = null, help = "" } = {}) {
  localStorage.setItem(stepKey(), String(i));
  const body = openSheet(`
    <div class="sheet-head"><h2>🏦 Connecter ma banque</h2><button class="icon-btn" data-close aria-label="Fermer">✕</button></div>
    <div class="steps" role="progressbar" aria-label="Avancement" aria-valuemin="1" aria-valuemax="${STEPS.length}" aria-valuenow="${i + 1}">${STEPS.map((_, k) => `<i class="${k <= i ? "on" : ""}"></i>`).join("")}</div>
    <p class="step-num">Étape ${i + 1} sur ${STEPS.length}</p>
    <h3 class="step-title">${STEPS[i]}</h3>
    ${html}
    ${help ? `<details class="help"><summary>Ça ne marche pas ?</summary>${help}</details>` : ""}
    ${next ? `<button class="btn" data-next>${next}</button>` : ""}
    ${i > 0 && i < 6 ? `<button class="btn ghost" data-prev>← Étape précédente</button>` : ""}`,
  (el) => {
    $("[data-close]", el).onclick = closeSheet;
    $("[data-next]", el)?.addEventListener("click", () => openBankGuide(i + 1));
    $("[data-prev]", el)?.addEventListener("click", () => openBankGuide(i - 1));
    $$("[data-copy]", el).forEach((b) => b.onclick = () => copy(b));
    mount?.(el);
  }, { full: true });
  body.scrollTop = 0;
  body.parentElement.scrollTop = 0;
}

async function copy(btn) {
  try {
    await navigator.clipboard.writeText(btn.dataset.copy);
    btn.textContent = "Copié ✓";
    setTimeout(() => { btn.textContent = "Copier"; }, 1800);
  } catch { window.prompt("Copie ce texte :", btn.dataset.copy); }
}
const copyRow = (label, value) => `
  <div class="copy-row"><span class="row-main"><small>${esc(label)}</small><strong>${esc(value)}</strong></span>
  <button class="chip-btn" data-copy="${esc(value)}">Copier</button></div>`;
const pickRow = (label, value) => `
  <div class="copy-row"><span class="row-main"><small>${esc(label)}</small><strong>${esc(value)}</strong></span><small>à choisir</small></div>`;

function showStep(i, cfg) {
  const base = new URL("./", location.href.split(/[?#]/)[0]).href;

  if (i === 0) return frame(0, `
    <p class="lead">Tes opérations arrivent toutes seules dans l'app. Tu n'as plus qu'à les valider.</p>
    <ul class="checks">
      <li>👀 <span><strong>Lecture seule.</strong> L'app ne peut faire ni paiement ni virement.</span></li>
      <li>🔐 <span><strong>Ton mot de passe reste chez ta banque.</strong> Tu te connectes sur son site, jamais ici.</span></li>
      <li>🆓 <span><strong>Gratuit</strong> pour tes propres comptes, avec le service Enable Banking.</span></li>
      <li>🔁 <span>Ton accord est à redonner de temps en temps, souvent tous les 6 mois.</span></li>
    </ul>
    <p>À faire une seule fois, sur <strong>ce téléphone</strong>. Prépare ton e-mail et l'application de ta banque. Tu peux t'arrêter et reprendre plus tard.</p>
    <div class="note ok">Relie seulement <strong>tes comptes à toi</strong> : les conditions d'Enable Banking l'imposent.</div>
    <p class="hint"><a href="confidentialite.html" target="_blank" rel="noopener">Ce que l'app enregistre exactement</a></p>`, null, { next: "C'est parti" });

  if (i === 1) return frame(1, `
    <p>Enable Banking est le service agréé qui lit tes comptes.</p>
    <ol class="todo">
      <li>Ouvre le site avec le bouton ci-dessous.</li>
      <li>Tape ton e-mail.</li>
      <li>Ouvre le message reçu et touche le lien. Ton compte est créé, sans mot de passe.</li>
    </ol>
    <a class="btn ghost" href="https://enablebanking.com/sign-in/" target="_blank" rel="noopener">Ouvrir Enable Banking ↗</a>`, null, {
    next: "C'est fait, je suis connecté",
    help: `<p>Pas d'e-mail ? Regarde dans les indésirables et attends deux minutes.</p><p>Le site est en anglais : ton navigateur peut le traduire.</p>`,
  });

  if (i === 2) return frame(2, `
    <p>Sur Enable Banking, ouvre <strong>API applications</strong> et remplis le formulaire « Add a new application » avec ces valeurs :</p>
    <a class="btn ghost" href="${CP}" target="_blank" rel="noopener">Ouvrir le formulaire ↗</a>
    <div class="copy-list">
      ${pickRow("Environment", "Production")}
      ${pickRow("Private key", "Générée par le navigateur")}
      ${copyRow("Application name", "Budget Manager")}
      ${copyRow("Redirect URL", callbackUrl())}
      ${copyRow("Description", "Suivi de mon budget personnel")}
      ${copyRow("E-mail (data protection)", state.user?.email || "")}
      ${copyRow("Privacy policy URL", `${base}confidentialite.html`)}
      ${copyRow("Terms of service URL", `${base}confidentialite.html#conditions`)}
    </div>
    <p>Touche <strong>Register</strong>. Un fichier <strong>.pem</strong> se télécharge : c'est ta clé.</p>
    <div class="note warn">Garde ce fichier et ne l'envoie à personne, même à un proche.</div>`, null, {
    next: "J'ai le fichier .pem",
    help: `<p><strong>« Redirect URL » refusée ?</strong> Colle l'adresse exacte, sans espace ni barre à la fin.</p>
      <p><strong>Pas de fichier ?</strong> Sur iPhone, il est dans l'app Fichiers → Téléchargements. Sur Android, dans Téléchargements. S'il n'y est pas, recrée une application.</p>
      <p>Les mots peuvent changer un peu sur le site : choisis le champ qui ressemble le plus.</p>`,
  });

  if (i === 3) return frame(3, `
    <p>Ton application est marquée « Inactive ». Pour l'activer gratuitement, relie ta banque :</p>
    <ol class="todo">
      <li>Dans <strong>API applications</strong>, trouve « Budget Manager ».</li>
      <li>Touche <strong>Activate by linking accounts</strong>.</li>
      <li>Choisis la France, puis ta banque, et valide dans l'app de ta banque.</li>
      <li>Vérifie que le statut est passé à <strong>Active</strong>.</li>
    </ol>
    <a class="btn ghost" href="${CP}" target="_blank" rel="noopener">Ouvrir API applications ↗</a>
    <p class="hint">Plusieurs comptes ou plusieurs banques ? Relie-les tous maintenant : l'app ne verra que ceux-là.</p>`, null, {
    next: "Elle est active",
    help: `<p><strong>Ta banque n'est pas dans la liste ?</strong> Elle n'est pas prise en charge. Tu peux continuer à noter tes dépenses à la main ou en photo.</p>
      <p><strong>Échec chez la banque ?</strong> Vérifie que l'app de ta banque est à jour, puis recommence.</p>`,
  });

  if (i === 4) return frame(4, `
    <p>Choisis le fichier <strong>.pem</strong> téléchargé à l'étape 3.</p>
    <label class="btn ghost file-btn">📄 Choisir le fichier<input type="file" id="b-file" /></label>
    <div id="b-id" class="hidden">
      <label>Identifiant de l'application</label>
      <input id="b-app" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" />
      <p class="hint">Le fichier a été renommé. Copie l'identifiant de l'application affiché sur Enable Banking.</p>
      <button class="btn" id="b-app-ok">Vérifier</button>
    </div>
    <p id="b-msg" class="hint" role="status"></p>
    <p class="hint">🔒 La clé est rangée sur ce téléphone et n'est jamais envoyée au serveur.</p>`, mountKey, {
    help: `<p>Le nom du fichier ressemble à « aaaaaaaa-bbbb-….pem ».</p>
      <p><strong>Introuvable sur iPhone ?</strong> Cherche dans Fichiers → Téléchargements ou iCloud Drive → Téléchargements.</p>
      <p><strong>Perdu ?</strong> Reviens à l'étape 3 et crée une nouvelle application.</p>`,
  });

  return frame(5, `<div id="b-conn"><p class="muted"><span class="skeleton"></span></p></div>`, (el) => mountConnect(el, cfg), {
    help: `<p><strong>Rien ne se passe au retour ?</strong> Sur la page « C'est validé », copie le code, reviens ici et colle-le.</p>
      <p><strong>« Compte pas encore relié » ?</strong> Retourne à l'étape 4 et relie ce compte à ton application.</p>
      <p><strong>Autre souci ?</strong> Attends quelques minutes et recommence : les banques ont parfois des pannes.</p>`,
  });
}

function mountKey(el) {
  let key = null;
  const msg = (t, err = false) => { const m = $("#b-msg", el); m.textContent = t; m.classList.toggle("err", err); };
  const check = async (appId) => {
    msg("Vérification…");
    const old = await loadBank();
    const cfg = { appId, key, since: old?.since || null, links: old?.appId === appId ? old.links : [], lastSync: 0 };
    const app = await callBank(cfg, "application");
    if (app.environment === "SANDBOX") throw new Error("Cette application est en mode « Sandbox » (faux comptes). Recrée-la en choisissant Production.");
    if (!app.active) throw new Error("Ton application n'est pas encore active. Reviens à l'étape 4 pour relier ta banque.");
    if (!app.redirectUrls.includes(callbackUrl())) throw new Error(`Il manque l'adresse de retour dans ton application. Sur Enable Banking, modifie-la (menu ⋮ → Edit) et ajoute : ${callbackUrl()}`);
    await saveBank(cfg);
    toast("Clé vérifiée ✓");
    openBankGuide(5);
  };
  const run = (fn) => fn().catch((e) => msg(e.message, true));
  $("#b-file", el).onchange = (ev) => {
    const f = ev.target.files[0];
    run(async () => {
      if (!f) return;
      if (f.size > 20_000) throw new Error("Ce fichier est trop gros pour être une clé. Choisis le fichier .pem.");
      key = await importKey(await f.text());
      const id = findAppId(f.name);
      $("#b-id", el).classList.toggle("hidden", !!id);
      if (id) await check(id); else msg("Fichier reconnu ✓ Il manque juste l'identifiant.");
    }).finally(() => { ev.target.value = ""; });
  };
  $("#b-app-ok", el).onclick = (ev) => busy(ev.currentTarget, () => run(async () => {
    const id = findAppId($("#b-app", el).value);
    if (!id) throw new Error("L'identifiant n'a pas la bonne forme.");
    await check(id);
  }));
}

async function mountConnect(el, cfg) {
  const box = $("#b-conn", el);
  let banks;
  try { banks = (await callBank(cfg, "banks")).banks; }
  catch (e) {
    if (!box.isConnected) return;
    box.innerHTML = `<div class="note warn">${esc(e.message)}</div><button class="btn" id="b-retry">Réessayer</button>
      ${e.code === "BAD_KEY" ? `<button class="btn ghost" id="b-rekey">Choisir une autre clé</button>` : ""}`;
    $("#b-retry", box).onclick = () => openBankGuide(5);
    $("#b-rekey", box)?.addEventListener("click", () => openBankGuide(4));
    return;
  }
  if (!box.isConnected) return;
  const norm = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  box.innerHTML = `
    <p>Choisis la banque que tu viens de relier. Tu vas valider une dernière fois chez elle, cette fois pour Budget Manager.</p>
    <input id="b-q" placeholder="🔎 Ex. Crédit Agricole" aria-label="Chercher ma banque" autocomplete="off" />
    <div class="bank-list" id="b-list"></div>
    <div id="b-go"></div>
    <details class="help" ${isIosApp() ? "open" : ""}><summary>J'ai un code à coller</summary>
      <div class="inline"><input id="b-code" aria-label="Code de retour" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="BM1.…" /><button class="btn" id="b-code-ok">OK</button></div>
    </details>`;
  const list = () => {
    const q = norm($("#b-q", box).value.trim());
    const found = banks.filter((b) => norm(b.name).includes(q)).slice(0, 40);
    $("#b-list", box).innerHTML = found.map((b) => `<button class="row-btn" data-bank="${esc(b.name)}"><span class="ico">🏦</span><span class="row-main"><strong>${esc(b.name)}</strong>${b.beta ? "<small>En test</small>" : ""}</span><span class="chev">›</span></button>`).join("")
      || `<p class="empty">Aucune banque à ce nom.</p>`;
    $$("[data-bank]", box).forEach((b) => b.onclick = () => busy(b, async () => {
      const bank = banks.find((x) => x.name === b.dataset.bank);
      const url = await startAuth(cfg, bank);
      $("#b-list", box).innerHTML = "";
      $("#b-q", box).classList.add("hidden");
      // iPhone : l'app installée doit rester ouverte, la banque s'ouvre à côté.
      $("#b-go", box).innerHTML = `<a class="btn" href="${esc(url)}" ${isIosApp() ? `target="_blank" rel="noopener"` : ""}>Continuer vers ${esc(bank.name)}</a>
        <button class="btn ghost" id="b-other">Choisir une autre banque</button>
        ${isIosApp() ? `<p class="hint">Après validation, touche « Copier le code », puis reviens ici pour le coller.</p>` : ""}`;
      $("#b-other", box).onclick = () => openBankGuide(5);
    }));
  };
  $("#b-q", box).oninput = list;
  list();
  $("#b-code-ok", box).onclick = (ev) => busy(ev.currentTarget, async () => complete(cfg, parsePasted($("#b-code", box).value)));
}

/** Retour de la banque dans ce navigateur (lien ?bank=1). */
export async function resumeBank() {
  const ret = takeReturn();
  const cfg = ret ? await loadBank().catch(() => null) : null;
  if (cfg?.appId) await complete(cfg, ret);
}

/** Échange le code de la banque, puis demande à quoi correspond chaque compte. */
async function complete(cfg, ret) {
  openSheet(`<div class="center wait"><div class="logo">€</div><h2>Connexion en cours…</h2><p class="muted">Ta banque met parfois jusqu'à une minute.</p></div>`);
  let link;
  try { link = await finishAuth(cfg, ret); }
  catch (e) { toast(e.message, "err"); openBankGuide(e.code === "NO_ACCOUNTS" ? 3 : 5); return; }
  // Renouvellement : on retrouve les comptes déjà associés grâce à leur empreinte.
  const known = new Map(cfg.links.flatMap((l) => l.accounts).map((a) => [a.hash, a]));
  link.accounts = link.accounts.map((a) => ({ ...a, accountId: known.get(a.hash)?.accountId ?? null, lastSync: known.get(a.hash)?.lastSync ?? null, known: !!known.get(a.hash)?.known }));
  const hashes = new Set(link.accounts.map((a) => a.hash));
  cfg.links = [...cfg.links.filter((l) => !l.accounts.some((a) => hashes.has(a.hash))), link];
  await saveBank(cfg); // enregistré tout de suite : le code de la banque ne sert qu'une fois
  showAccounts(cfg, link);
}

function showAccounts(cfg, link) {
  const taken = new Set(cfg.links.flatMap((l) => l.accounts.map((a) => a.accountId)).filter(Boolean));
  const guess = (a) => {
    if (a.known) return a.accountId ?? "";
    const want = a.type === "SVGS" ? "SAVINGS" : a.type === "CARD" ? "CREDIT_CARD" : "CHECKING";
    const free = state.accounts.find((x) => x.account_type === want && !taken.has(x.id));
    if (!free) return "new";
    taken.add(free.id);
    return free.id;
  };
  const label = (a) => `${a.name || (a.type === "SVGS" ? "Compte épargne" : "Compte")}${a.last4 ? ` ···${a.last4}` : ""}`;
  const cycleStart = cycleBounds(currentKey()).start.toISOString().slice(0, 10);
  frame(6, `
    <p class="lead">${esc(link.bank)} est connectée 🎉</p>
    <p>À quel compte de l'app correspond chacun ?</p>
    ${link.accounts.map((a, k) => {
      const g = guess(a);
      return `<label>${esc(label(a))}</label><select data-map="${k}" aria-label="${esc(label(a))}">
        ${state.accounts.map((x) => `<option value="${x.id}" ${x.id === g ? "selected" : ""}>${esc(x.name)}</option>`).join("")}
        <option value="new" ${g === "new" ? "selected" : ""}>＋ Créer ce compte dans l'app</option>
        <option value="" ${g === "" ? "selected" : ""}>Ne pas suivre</option></select>`;
    }).join("")}
    ${cfg.since ? "" : `<label>Récupérer les opérations</label>
    <select id="b-since"><option value="${cycleStart}">depuis le ${esc(dayLabel(cycleStart))} (début du mois)</option><option value="${todayIso()}">à partir d'aujourd'hui seulement</option></select>
    <p class="hint">L'app repère ce que tu as déjà noté, pour éviter les doublons.</p>`}
    <button class="btn" id="b-end">Terminer</button>`,
  (el) => {
    $("#b-end", el).onclick = (ev) => {
      const btn = ev.currentTarget;
      busy(btn, async () => {
        const picks = $$("[data-map]", el).map((s) => s.value);
        const others = cfg.links.filter((l) => l !== link).flatMap((l) => l.accounts.map((a) => String(a.accountId || ""))).filter(Boolean);
        const real = [...picks.filter((v) => v && v !== "new"), ...others];
        if (new Set(real).size !== real.length) { toast("Deux comptes de la banque ne peuvent pas aller dans le même compte.", "err"); return; }
        if (!picks.some(Boolean)) { toast("Choisis au moins un compte à suivre.", "err"); return; }
        for (const [k, v] of picks.entries()) {
          const a = link.accounts[k];
          if (v === "new") {
            const before = new Set(state.accounts.map((x) => x.id));
            const bal = await bankBalance(cfg, a.uid).catch(() => null);
            await createAccount({ name: label(a).slice(0, 40), type: a.type === "SVGS" ? "SAVINGS" : "CHECKING", balance: bal ?? 0 });
            await loadBase();
            a.accountId = state.accounts.find((x) => !before.has(x.id))?.id ?? null;
            $$("[data-map]", el)[k].innerHTML = `<option value="${a.accountId}">${esc(label(a))}</option>`; // un 2e essai ne le recrée pas
          } else a.accountId = v ? Number(v) : null;
          a.known = true;
        }
        cfg.since ||= $("#b-since", el)?.value || todayIso();
        await saveBank(cfg);
        localStorage.removeItem(stepKey());
        btn.textContent = "Lecture de tes opérations…";
        const r = await syncBank();
        await loadBase();
        state.bankProblem = null;
        if (r?.problems?.length) toast(r.problems[0].message, "err");
        openReview({ first: true });
      });
    };
  });
}

// ---------------------------------------------------------------------------
// À valider
// ---------------------------------------------------------------------------
/** Carte de l'Accueil : seulement s'il y a quelque chose à faire. */
export function bankCard() {
  const card = (ico, t, s) => `<button class="recap-card seen" data-bank-card><span class="ico">${ico}</span><span class="row-main"><strong>${t}</strong><small>${s}</small></span><span class="chev">›</span></button>`;
  const n = state.bankPending.length;
  return (state.bankProblem === "EXPIRED" ? card("🔁", "Ta banque est à reconnecter", "Ton accord est terminé, il faut le renouveler") : "")
    + (n ? card("🏦", `${n} opération${n > 1 ? "s" : ""} à valider`, "Arrivées de ta banque") : "");
}
export const openBankCard = (el) => (/reconnecter/.test(el.textContent) ? openBankGuide(5) : openReview());

export async function openReview({ first = false } = {}) {
  const ops = [...state.bankPending];
  if (!ops.length) { openAllGood(first); return; }
  let changed = first;
  const body = openSheet(`<div class="sheet-head"><h2>À valider</h2></div><p class="muted"><span class="skeleton"></span></p>`, null,
    { full: true, onClose: () => { if (changed) dataChanged(); } });
  let data;
  try { data = await matchingData(ops); } catch (e) { toast(e.message, "err"); closeSheet(); return; }
  const dups = findDuplicates(ops, data.near, data.used);
  const guess = (o) => guessCategory(o, data.habits, state.categories);
  const rows = ops.map((o) => {
    const dup = dups.get(o.id) || null;
    const soon = dup ? null : upcomingCharge(o, state.recurring);
    return { o, dup, soon, cat: dup || soon ? null : guess(o) };
  });

  const ready = () => rows.filter((r) => r.dup || (!r.soon && r.cat));
  const rowHtml = ({ o, dup, soon, cat }) => {
    const inc = o.type === "INCOME";
    const acc = state.accounts.length > 1 ? state.accounts.find((a) => a.id === o.account_id)?.name : "";
    const head = `<div class="op-head"><span class="row-main"><strong>${esc(o.label)}</strong><small>${[dayLabel(o.date), esc(acc || "")].filter(Boolean).join(" · ")}</small></span><span class="amt ${inc ? "inc" : "exp"}">${inc ? "+" : "−"}${eur(o.amount)}</span></div>`;
    if (dup) return `<div class="op" data-op="${o.id}">${head}<p class="op-info">✓ Sans doute déjà noté : « ${esc(dup.title)} », ${dayLabel(dup.date)}</p>
      <div class="op-acts"><button class="chip-btn" data-ok>C'est la même</button><button class="chip-btn alt" data-not>Non, c'est une autre</button></div></div>`;
    if (soon) return `<div class="op" data-op="${o.id}">${head}<p class="op-info">🔁 Ta charge fixe « ${esc(soon.title)} » s'ajoutera toute seule le ${shortDate(soon.next_due_date)}. Rien à faire d'ici là.</p>
      <div class="op-acts"><button class="chip-btn alt" data-not>C'est autre chose</button></div></div>`;
    const cats = state.categories.filter((c) => c.category_type === o.type);
    return `<div class="op" data-op="${o.id}">${head}
      <select data-cat aria-label="Catégorie"><option value="">Choisis une catégorie…</option>${cats.map((c) => `<option value="${c.id}" ${c.id === cat ? "selected" : ""}>${catEmoji(c)} ${esc(c.name)}</option>`).join("")}</select>
      <div class="op-acts"><button class="chip-btn" data-ok ${cat ? "" : "disabled"}>Ajouter</button>
        ${state.accounts.length > 1 ? `<button class="chip-btn alt" data-move>⇄ Virement interne</button>` : ""}
        <button class="chip-btn alt" data-skip>Ignorer</button></div></div>`;
  };

  const drop = (r) => {
    changed = true;
    rows.splice(rows.indexOf(r), 1);
    state.bankPending = state.bankPending.filter((x) => x.id !== r.o.id);
  };
  const accept = async (r) => {
    if (r.dup) await markOperation(r.o.id, "matched", r.dup.id);
    else await acceptOperation(r.o.id, r.o.label, r.cat);
    drop(r);
  };

  const draw = () => {
    if (!rows.length) { openAllGood(first); return; }
    const n = ready().length;
    body.innerHTML = `<div class="grab"></div>
      <div class="sheet-head"><h2>À valider (${rows.length})</h2><button class="icon-btn" data-close aria-label="Fermer">✕</button></div>
      <p class="muted">Vérifie la catégorie, puis ajoute. L'app retient tes choix pour la prochaine fois.</p>
      ${n > 1 ? `<button class="btn" data-all>Tout valider (${n})</button>` : ""}
      <div class="ops">${rows.map(rowHtml).join("")}</div>`;
    $("[data-close]", body).onclick = closeSheet;
    $("[data-all]", body)?.addEventListener("click", (ev) => {
      const btn = ev.currentTarget;
      busy(btn, async () => {
        let done = 0;
        try { for (const r of ready()) { await accept(r); btn.textContent = `${++done} / ${n}…`; } toast(`${done} opérations validées ✓`); }
        finally { draw(); }
      });
    });
    $$("[data-op]", body).forEach((div) => {
      const r = rows.find((x) => x.o.id === Number(div.dataset.op));
      const on = (sel, fn) => $(sel, div)?.addEventListener("click", (ev) => busy(ev.currentTarget, fn));
      on("[data-ok]", async () => { await accept(r); draw(); });
      on("[data-not]", async () => { r.dup = r.soon = null; r.cat = guess(r.o); draw(); });
      on("[data-skip]", async () => { await markOperation(r.o.id, "ignored"); drop(r); draw(); });
      on("[data-move]", async () => pickTransfer(div, r, async (other) => {
        await acceptTransfer(r.o.id, other);
        changed = true;
        // L'autre moitié du virement a pu être marquée aussi : on relit la liste.
        await loadBase();
        const left = new Set(state.bankPending.map((x) => x.id));
        for (const x of [...rows]) if (!left.has(x.o.id)) rows.splice(rows.indexOf(x), 1);
        toast("Virement noté ✓");
        draw();
      }));
      $("[data-cat]", div)?.addEventListener("change", (ev) => {
        r.cat = Number(ev.target.value) || null;
        // Même commerçant ailleurs dans la liste : même catégorie.
        for (const x of rows) if (!x.dup && !x.soon && !x.cat && x.o.label === r.o.label && x.o.type === r.o.type) x.cat = r.cat;
        draw();
      });
    });
  };
  draw();
}

function pickTransfer(div, r, done) {
  const others = state.accounts.filter((a) => a.id !== r.o.account_id);
  $(".op-acts", div).innerHTML = `<small>${r.o.type === "EXPENSE" ? "Vers" : "Depuis"} :</small>${others.map((a) => `<button class="chip-btn" data-to="${a.id}">${esc(a.name)}</button>`).join("")}`;
  $$("[data-to]", div).forEach((b) => b.onclick = () => busy(b, () => done(Number(b.dataset.to))));
}

/** Plus rien à valider : on compare le solde avec celui de la banque. */
function openAllGood(first) {
  openSheet(`
    <div class="center wait"><p class="big-ok">✓</p><h2>${first ? "Ta banque est connectée" : "Tout est à jour"}</h2>
    <p class="muted">Les prochaines opérations apparaîtront sur l'Accueil quand tu ouvriras l'app.</p></div>
    <div id="b-bal"></div><button class="btn" data-close>Terminé</button>`,
  (el) => {
    $("[data-close]", el).onclick = closeSheet;
    compareBalances($("#b-bal", el));
  });
  dataChanged();
}

async function compareBalances(box) {
  const cfg = await loadBank().catch(() => null);
  await loadBase().catch(() => {});
  for (const acc of (cfg?.links || []).flatMap((l) => l.accounts)) {
    const mine = state.accounts.find((a) => a.id === acc.accountId);
    if (!mine) continue;
    const real = await bankBalance(cfg, acc.uid).catch(() => null);
    if (!box.isConnected) return;
    if (real === null || Math.abs(real - Number(mine.balance)) < 0.01) continue;
    const div = document.createElement("div");
    div.className = "tip";
    div.innerHTML = `<span><strong>${esc(mine.name)}</strong> : ta banque indique ${eur(real)}, l'app ${eur(mine.balance)}.</span><button class="chip-btn">Corriger</button>`;
    $("button", div).onclick = (ev) => busy(ev.currentTarget, async () => { await correctBalance(mine.id, real); div.remove(); toast("Solde corrigé ✓"); dataChanged(); });
    box.append(div);
  }
}

// ---------------------------------------------------------------------------
// Réglages → Ma banque
// ---------------------------------------------------------------------------
export async function renderBankSettings(box) {
  let cfg;
  try { cfg = await loadBank(); } catch (e) { box.innerHTML = `<p class="hint">${esc(e.message)}</p>`; return; }
  if (!cfg?.links?.length) {
    const started = savedStep() > 0 || cfg?.appId;
    box.innerHTML = `<p class="hint">Tes opérations arrivent toutes seules, en lecture seule. Gratuit. Un guide t'accompagne étape par étape.</p>
      <button class="btn ghost" id="b-start">${started ? "Reprendre le guide" : "Connecter ma banque"}</button>
      ${cfg?.appId ? `<button class="btn ghost danger-text" id="b-off">Oublier ma clé</button>` : ""}`;
    $("#b-start", box).onclick = () => openBankGuide();
  } else {
    box.innerHTML = `
      ${cfg.links.map((l, k) => `<div class="copy-row"><span class="row-main"><strong>${esc(l.bank)}</strong><small>${isOver(l) ? "⚠️ Accord terminé" : l.validUntil ? `Accord valable jusqu'au ${shortDate(l.validUntil)}` : "Connectée"}</small></span>
        ${isOver(l) ? `<button class="chip-btn" data-renew>Renouveler</button>` : `<button class="chip-btn" data-accs="${k}">Comptes</button>`}</div>`).join("")}
      <p class="hint">Dernière lecture : ${cfg.lastSync ? new Date(cfg.lastSync).toLocaleString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "jamais"}</p>
      <button class="btn ghost" id="b-sync">Chercher les nouvelles opérations</button>
      <button class="btn ghost" id="b-more">Ajouter ou renouveler une banque</button>
      <button class="btn ghost danger-text" id="b-off">Débrancher ma banque</button>`;
    $("#b-sync", box).onclick = (ev) => busy(ev.currentTarget, async () => {
      const r = await syncBank();
      await loadBase();
      const bad = r?.problems?.[0];
      if (bad) toast(`${bad.bank} : ${bad.message}`, "err");
      if (state.bankPending.length) openReview();
      else if (bad) renderBankSettings(box);
      else toast("Rien de nouveau ✓");
    });
    $("#b-more", box).onclick = () => openBankGuide(5);
    $$("[data-renew]", box).forEach((b) => b.onclick = () => openBankGuide(5));
    $$("[data-accs]", box).forEach((b) => b.onclick = () => showAccounts(cfg, cfg.links[Number(b.dataset.accs)]));
  }
  $("#b-off", box)?.addEventListener("click", async () => {
    if (!(await confirmSheet("Débrancher ta banque ?", "L'app ne lira plus tes comptes et oubliera ta clé. Les dépenses déjà validées restent ; celles à valider sont effacées.", "Débrancher"))) return;
    try { await disconnectBank(); localStorage.removeItem(stepKey()); state.bankProblem = null; toast("Banque débranchée"); dataChanged(); }
    catch (e) { toast(e.message, "err"); }
  });
}

/** À l'ouverture de l'app (au plus une lecture toutes les 4 h). Silencieux si tout va bien. */
export async function autoSync() {
  const before = state.bankProblem;
  let r = null;
  try { r = await syncBank({ auto: true }); } catch (e) { console.warn("[banque]", e); }
  const cfg = await loadBank().catch(() => null);
  state.bankProblem = (cfg?.links || []).some(isOver) ? "EXPIRED" : null;
  if (r?.added || before !== state.bankProblem) dataChanged();
}
