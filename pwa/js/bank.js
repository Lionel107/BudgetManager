// Connexion bancaire (Enable Banking, lecture seule).
//   • Chaque utilisateur a SA propre application Enable Banking.
//   • Sa clé privée est importée dans ce navigateur en mode NON EXTRACTIBLE (IndexedDB) :
//     même l'app ne peut plus la relire. Elle signe des jetons de 5 minutes.
//   • L'Edge Function « bank » relaie les demandes (lecture seulement), sans rien garder.
import { supabase, state, allRows } from "./api.js";
import { cleanLabel } from "./bank-match.js";

const isoDay = (d) => d.toISOString().slice(0, 10);
export const callbackUrl = () => new URL("banque.html", location.href.split(/[?#]/)[0]).href;

// ---------------------------------------------------------------------------
// Coffre local : { appId, key, since, links: [{ sessionId, bank, validUntil, accounts: [{ uid, hash, name, accountId }] }], lastSync }
// ---------------------------------------------------------------------------
function store(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("bm_bank", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("cfg");
    open.onerror = () => reject(new Error("Le stockage de ce navigateur est indisponible (navigation privée ?)."));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("cfg", mode);
      const req = fn(tx.objectStore("cfg"));
      tx.oncomplete = () => { db.close(); resolve(req?.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(new Error("Enregistrement impossible sur ce téléphone.")); };
    };
  });
}
// Rangé par utilisateur : deux personnes sur le même téléphone ne se voient pas.
export async function loadBank() { const id = state.user.id; return (await store("readonly", (s) => s.get(id))) || null; }
export async function saveBank(cfg) { const id = state.user.id; await store("readwrite", (s) => s.put(cfg, id)); }
async function wipeBank() { const id = state.user.id; await store("readwrite", (s) => s.delete(id)); }

// ---------------------------------------------------------------------------
// Clé (.pem) et jeton
// ---------------------------------------------------------------------------
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;
export const findAppId = (s) => (String(s || "").match(UUID) || [null])[0]?.toLowerCase() ?? null;

/** PKCS#1 (« RSA PRIVATE KEY ») → PKCS#8, le seul format que le navigateur sait lire. */
function pkcs1to8(der) {
  const len = (n) => n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  const alg = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const body = [0x02, 0x01, 0x00, ...alg, 0x04, ...len(der.length), ...der];
  return Uint8Array.from([0x30, ...len(body.length), ...body]);
}

export async function importKey(pem) {
  const m = String(pem).match(/-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END/);
  if (!m) throw new Error(/PUBLIC KEY|CERTIFICATE/.test(pem) ? "C'est la clé publique. Il faut l'autre fichier, celui téléchargé à la création de l'application." : "Ce fichier n'est pas une clé Enable Banking (.pem).");
  try {
    let der = Uint8Array.from(atob(m[2].replace(/\s/g, "")), (c) => c.charCodeAt(0));
    if (m[1]) der = pkcs1to8(der);
    return await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  } catch { throw new Error("Cette clé est illisible. Télécharge à nouveau le fichier, ou recrée l'application."); }
}

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export async function makeJwt({ appId, key }) {
  const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const now = Math.floor(Date.now() / 1000) - 20;
  const head = `${enc({ typ: "JWT", alg: "RS256", kid: appId })}.${enc({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat: now, exp: now + 300 })}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head));
  return `${head}.${b64url(new Uint8Array(sig))}`;
}

export async function callBank(cfg, op, params = {}) {
  const { data, error } = await supabase.functions.invoke("bank", { body: { ...params, op, jwt: await makeJwt(cfg) } });
  if (!error && !data?.error) return data;
  let j = data;
  if (error) { try { j = await error.context.json(); } catch { j = null; } }
  const err = new Error(j?.error || "Le service bancaire ne répond pas. Vérifie ta connexion internet.");
  err.code = j?.code || "DOWN";
  throw err;
}

// ---------------------------------------------------------------------------
// Connexion à la banque (aller-retour sur le site de la banque)
// ---------------------------------------------------------------------------
const PENDING = "bm_bank_pending", RETURN = "bm_bank_return";
const read = (k) => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } };

/** Prépare l'adresse de connexion à la banque. */
export async function startAuth(cfg, bank) {
  const secs = Math.min(bank.maxSeconds || 90 * 86400, 180 * 86400) - 300;
  const st = crypto.randomUUID();
  const { url } = await callBank(cfg, "auth", { bank: bank.name, state: st, redirectUrl: callbackUrl(), validUntil: new Date(Date.now() + secs * 1000).toISOString() });
  if (!/^https:\/\//.test(url || "")) throw new Error("Enable Banking n'a pas donné d'adresse de connexion. Réessaie.");
  localStorage.setItem(PENDING, JSON.stringify({ state: st, bank: bank.name, user: state.user.id, at: Date.now() }));
  return url;
}

/** Retour de banque.html dans ce navigateur : { state, code } ou { error }. Lu une seule fois. */
export function takeReturn() {
  const r = read(RETURN);
  localStorage.removeItem(RETURN);
  return r;
}

/** Code collé à la main (iPhone : la banque revient dans Safari, pas dans l'app installée). */
export function parsePasted(text) {
  const m = String(text).trim().match(/^BM1\.([0-9a-f-]{36})\.(\S+)$/i);
  if (!m) throw new Error("Ce n'est pas le code de retour. Touche « Copier le code » sur la page de retour, puis colle-le ici.");
  return { state: m[1], code: decodeURIComponent(m[2]) };
}

/** Termine la connexion. Renvoie le lien { sessionId, bank, validUntil, accounts }. */
export async function finishAuth(cfg, ret) {
  const p = read(PENDING);
  if (ret?.error) throw new Error(ret.error === "access_denied" ? "Tu as annulé chez ta banque. Rien n'a été connecté." : "Ta banque n'a pas validé la connexion. Réessaie.");
  // « state » : la réponse doit correspondre à la demande faite depuis CE téléphone par CET utilisateur.
  if (!p || p.state !== ret?.state || p.user !== state.user.id) throw new Error("Cette réponse ne correspond pas à ta dernière demande. Recommence la connexion.");
  const s = await callBank(cfg, "session", { code: ret.code });
  localStorage.removeItem(PENDING);
  if (!s.accounts.length) {
    await callBank(cfg, "close", { sessionId: s.sessionId }).catch(() => {});
    const err = new Error("Ta banque a dit oui, mais ce compte n'est pas encore relié à ton application Enable Banking.");
    err.code = "NO_ACCOUNTS";
    throw err;
  }
  return { sessionId: s.sessionId, bank: s.bank || p.bank, validUntil: s.validUntil, accounts: s.accounts };
}

/** Solde comptable (opérations passées), sinon le disponible. null si la banque ne le donne pas. */
export async function bankBalance(cfg, uid) {
  const { balances } = await callBank(cfg, "balances", { accountUid: uid });
  for (const t of ["CLBD", "ITBD", "XPCD", "CLAV", "ITAV"]) {
    const b = balances.find((x) => x.type === t && Number.isFinite(x.amount));
    if (b) return b.amount;
  }
  return balances.find((x) => Number.isFinite(x.amount))?.amount ?? null;
}

// ---------------------------------------------------------------------------
// Synchronisation
// ---------------------------------------------------------------------------
async function sha(s) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 40);
}

/** Opérations brutes d'un compte → lignes de bank_operations (EUR, comptabilisées, depuis [since]). */
export async function toRows(raw, acc, since) {
  const seen = new Map(), rows = [];
  for (const o of raw) {
    const amount = Math.round(Math.abs(Number(o.amount)) * 100) / 100;
    const date = o.date && o.date >= since ? o.date : null;
    if (!(amount > 0) || !date || (o.currency && o.currency !== "EUR") || (o.status && o.status !== "BOOK")) continue;
    // Sans référence de la banque : empreinte + rang, pour garder deux cafés identiques le même jour.
    let base = o.ref ? `r:${o.ref}` : `h:${o.booked}|${amount}|${o.credit ? "C" : "D"}|${o.party || ""}|${o.info || ""}`;
    if (!o.ref) { const n = (seen.get(base) || 0) + 1; seen.set(base, n); base += `#${n}`; }
    rows.push({ account_id: acc.accountId, ref: await sha(`${acc.hash}|${base}`), date, amount, type: o.credit ? "INCOME" : "EXPENSE", label: cleanLabel(o) });
  }
  return rows;
}

let running = null;
/** Lit les nouvelles opérations. Renvoie { added, problems: [{ bank, code, message }] }, ou null si rien à faire. */
export async function syncBank({ auto = false } = {}) {
  if (running) {
    if (auto) return running;
    await running.catch(() => {}); // une lecture demandée repart avec les réglages du moment
  }
  running = doSync(auto).finally(() => { running = null; });
  return running;
}

async function doSync(auto) {
  const cfg = await loadBank();
  if (!cfg?.links?.length) return null;
  if (auto && Date.now() - (cfg.lastSync || 0) < 4 * 3600_000) return null;
  let added = 0;
  const problems = [];
  for (const link of cfg.links) {
    if (link.expired || (link.validUntil && Date.parse(link.validUntil) < Date.now())) {
      problems.push({ bank: link.bank, code: "EXPIRED", message: "L'accord avec ta banque est terminé : il faut le renouveler." });
      continue;
    }
    for (const acc of link.accounts) {
      if (!acc.accountId || !state.accounts.some((a) => a.id === acc.accountId)) continue;
      try {
        // On relit toujours quelques jours en arrière : les banques publient parfois en retard.
        const back = acc.lastSync ? isoDay(new Date(Date.parse(acc.lastSync) - 10 * 86400_000)) : cfg.since;
        const from = back > cfg.since ? back : cfg.since;
        const raw = [];
        let next = null;
        for (let page = 0; page < 20; page++) {
          const r = await callBank(cfg, "transactions", { accountUid: acc.uid, from, ...(next ? { next } : {}) });
          raw.push(...r.operations);
          next = r.next;
          if (!next) break;
        }
        if (next) throw Object.assign(new Error("Trop d'opérations à lire d'un coup."), { code: "TOO_MANY" });
        const rows = await toRows(raw, acc, cfg.since);
        if (rows.length) {
          const { data, error } = await supabase.from("bank_operations").upsert(rows, { onConflict: "user_id,ref", ignoreDuplicates: true }).select("id");
          if (error) throw Object.assign(new Error("Impossible d'enregistrer les opérations lues."), { code: "SAVE" });
          added += data?.length || 0;
        }
        acc.lastSync = isoDay(new Date());
      } catch (e) {
        if (e.code === "EXPIRED") link.expired = true;
        problems.push({ bank: link.bank, code: e.code || "DOWN", message: e.message });
        if (e.code !== "SAVE") break; // même banque : inutile d'insister
      }
    }
  }
  // Relu avant d'écrire : pendant la lecture, l'utilisateur a pu débrancher sa banque ou associer ses comptes.
  // On ne reporte que ce que la lecture a appris (dates de lecture, accord expiré).
  const now = await loadBank();
  if (now) {
    for (const link of now.links || []) {
      const was = cfg.links.find((l) => l.sessionId === link.sessionId);
      if (!was) continue;
      if (was.expired) link.expired = true;
      for (const acc of link.accounts) {
        const a = was.accounts.find((x) => x.hash === acc.hash);
        if (a?.lastSync && a.accountId === acc.accountId) acc.lastSync = a.lastSync;
      }
    }
    now.lastSync = Date.now();
    await saveBank(now);
  }
  return { added, problems };
}

/** Ferme l'accord avec la banque et oublie la clé. Les dépenses déjà validées restent. */
export async function disconnectBank() {
  const cfg = await loadBank();
  for (const l of cfg?.links || []) await callBank(cfg, "close", { sessionId: l.sessionId }).catch(() => {});
  await wipeBank();
  localStorage.removeItem(PENDING);
  await supabase.from("bank_operations").delete().eq("status", "pending");
  state.bankPending = [];
}

// ---------------------------------------------------------------------------
// Liste « À valider »
// ---------------------------------------------------------------------------
const oops = (error, msg) => { if (error) { console.error(error); throw new Error(msg); } };

/** Saisies récentes + celles déjà associées à une opération bancaire (pour repérer doublons et habitudes). */
export async function matchingData(ops) {
  const oldest = ops.reduce((m, o) => (o.date < m ? o.date : m), isoDay(new Date()));
  const from = isoDay(new Date(Date.parse(oldest) - 6 * 86400_000));
  const [near, habits, used] = await Promise.all([
    allRows(() => supabase.from("transactions").select("id,title,amount,transaction_type,date,account_id,category_id").gte("date", from).order("id")).then((data) => ({ data }), (error) => ({ error })),
    supabase.from("transactions").select("id,title,transaction_type,category_id").order("date", { ascending: false }).limit(1000),
    supabase.from("bank_operations").select("transaction_id").not("transaction_id", "is", null).limit(5000),
  ]);
  oops(near.error || habits.error || used.error, "Impossible de comparer avec tes saisies.");
  return { near: near.data || [], habits: habits.data || [], used: new Set((used.data || []).map((x) => x.transaction_id)) };
}

export async function acceptOperation(id, title, categoryId) {
  const { error } = await supabase.rpc("accept_bank_operation", { p_id: id, p_title: title, p_category_id: categoryId ?? null });
  oops(error, "L'ajout a échoué.");
}
export async function acceptTransfer(id, otherAccountId) {
  const { error } = await supabase.rpc("accept_bank_transfer", { p_id: id, p_other_account: otherAccountId });
  oops(error, "Le virement n'a pas pu être enregistré.");
}
export async function markOperation(id, status, transactionId = null) {
  const { error } = await supabase.from("bank_operations").update({ status, transaction_id: transactionId }).eq("id", id).eq("status", "pending");
  oops(error, "L'enregistrement a échoué.");
}
