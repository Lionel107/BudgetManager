// ============================================================================
// Edge Function : bank — relais vers Enable Banking (comptes en LECTURE SEULE).
//
// Pourquoi un relais : api.enablebanking.com refuse les appels directs d'un
// navigateur (pas de CORS). Chaque utilisateur a SA propre application Enable
// Banking ; sa clé privée reste sur son téléphone (non extractible). Le téléphone
// signe un jeton de 5 minutes et l'envoie ici avec la demande.
//
// Règles :
//   • seules les opérations de lecture listées dans CALLS passent (aucun paiement) ;
//   • rien n'est enregistré ni journalisé (ni jeton, ni opérations) ;
//   • il faut être connecté à BudgetManager.
// Déploiement : supabase functions deploy bank
// ============================================================================

// deno-lint-ignore-file no-explicit-any

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const API = "https://api.enablebanking.com";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
class Bad extends Error {}
const uuid = (v: unknown) => { if (typeof v !== "string" || !UUID.test(v)) throw new Bad("identifiant invalide"); return v; };
const str = (v: unknown, max: number) => { if (typeof v !== "string" || !v || v.length > max) throw new Bad("paramètre invalide"); return v; };

type Call = { method: string; path: string; body?: unknown; psu?: boolean };
const CALLS: Record<string, (b: any) => Call> = {
  application: () => ({ method: "GET", path: "/application" }),
  banks: () => ({ method: "GET", path: "/aspsps?country=FR&psu_type=personal&service=AIS" }),
  auth: (b) => ({
    method: "POST", path: "/auth",
    body: {
      access: { valid_until: new Date(str(b.validUntil, 40)).toISOString(), balances: true, transactions: true },
      aspsp: { name: str(b.bank, 120), country: "FR" },
      state: uuid(b.state), redirect_url: str(b.redirectUrl, 300), psu_type: "personal", language: "fr",
    },
  }),
  session: (b) => ({ method: "POST", path: "/sessions", body: { code: str(b.code, 4000) } }),
  close: (b) => ({ method: "DELETE", path: `/sessions/${uuid(b.sessionId)}` }),
  balances: (b) => ({ method: "GET", path: `/accounts/${uuid(b.accountUid)}/balances`, psu: true }),
  transactions: (b) => {
    if (!DAY.test(b.from ?? "")) throw new Bad("date invalide");
    const q = new URLSearchParams({ date_from: b.from, transaction_status: "BOOK" });
    if (b.next) q.set("continuation_key", str(b.next, 4000));
    return { method: "GET", path: `/accounts/${uuid(b.accountUid)}/transactions?${q}`, psu: true };
  },
};

/** L'utilisateur est devant l'écran : on le dit à la banque (sinon 4 lectures par jour au plus). */
function psuHeaders(req: Request): Record<string, string> {
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
  const ua = req.headers.get("user-agent") ?? "";
  if (!ip || !ua) return {};
  return {
    "Psu-Ip-Address": ip, "Psu-User-Agent": ua, "Psu-Referer": "https://budgetmanager-kl.netlify.app/",
    "Psu-Accept": "application/json", "Psu-Accept-Charset": "utf-8", "Psu-Accept-Encoding": "gzip",
    "Psu-Accept-Language": req.headers.get("accept-language") ?? "fr-FR",
  };
}

/** Réponse allégée : seulement ce dont l'app a besoin (pas d'IBAN, pas d'adresses). */
function slim(op: string, d: any): unknown {
  if (op === "application") return { name: d.name, environment: d.environment, active: !!d.active, redirectUrls: d.redirect_urls ?? [] };
  if (op === "banks") {
    return { banks: (d.aspsps ?? []).map((a: any) => ({ name: a.name, logo: a.logo, beta: !!a.beta, maxSeconds: Number(a.maximum_consent_validity) || 0 })) };
  }
  if (op === "auth") return { url: d.url };
  if (op === "session") {
    return {
      sessionId: d.session_id, validUntil: d.access?.valid_until ?? null, bank: d.aspsp?.name ?? null,
      accounts: (d.accounts ?? []).filter((a: any) => a?.uid).map((a: any) => ({
        uid: a.uid, hash: a.identification_hash, type: a.cash_account_type, currency: a.currency,
        name: a.details || a.product || null, last4: String(a.account_id?.iban ?? a.account_id?.other?.identification ?? "").slice(-4) || null,
      })),
    };
  }
  if (op === "balances") {
    return { balances: (d.balances ?? []).map((b: any) => ({ type: b.balance_type, amount: Number(b.balance_amount?.amount), currency: b.balance_amount?.currency })) };
  }
  if (op === "transactions") {
    return {
      next: d.continuation_key ?? null,
      operations: (d.transactions ?? []).map((t: any) => ({
        ref: t.entry_reference ?? null, amount: t.transaction_amount?.amount, currency: t.transaction_amount?.currency,
        credit: t.credit_debit_indicator === "CRDT", booked: t.booking_date ?? t.value_date ?? t.transaction_date ?? null,
        date: t.transaction_date ?? t.booking_date ?? t.value_date ?? null, status: t.status,
        party: (t.credit_debit_indicator === "CRDT" ? t.debtor?.name : t.creditor?.name) ?? null,
        info: (t.remittance_information ?? []).join(" ").slice(0, 300),
      })),
    };
  }
  return { ok: true };
}

/** Erreurs d'Enable Banking → phrase claire. [code] sert à l'app pour proposer la bonne suite. */
function explain(status: number, d: any): { error: string; code: string } {
  const code = String(d?.error ?? "");
  if (status === 401) return { code: "BAD_KEY", error: "Enable Banking refuse cette clé. Vérifie que le fichier correspond bien à ton application." };
  if (code === "ASPSP_RATE_LIMIT_EXCEEDED" || status === 429) return { code: "LIMIT", error: "Ta banque limite les lectures. Réessaie dans quelques heures." };
  if (code === "NO_ACCOUNTS_ADDED") return { code: "NO_ACCOUNTS", error: "Aucun compte n'est relié à ton application Enable Banking." };
  if (/SESSION/.test(code)) return { code: "EXPIRED", error: "L'accord avec ta banque est terminé : il faut le renouveler." };
  if (/AUTHORIZATION_CODE|ALREADY_AUTHORIZED/.test(code)) return { code: "BAD_CODE", error: "Ce code a déjà servi ou a expiré. Recommence la connexion à ta banque." };
  if (/REDIRECT/.test(code)) return { code: "BAD_REDIRECT", error: "L'adresse de retour n'est pas enregistrée dans ton application Enable Banking." };
  if (/PERIOD|DATE_INTERVAL/.test(code)) return { code: "PERIOD", error: "Ta banque n'accepte pas de remonter aussi loin." };
  if (status === 403) return { code: "DENIED", error: "Accès refusé : ton application Enable Banking n'est peut-être pas encore activée." };
  if (status === 408 || status >= 500) return { code: "DOWN", error: "Ta banque ne répond pas pour le moment. Réessaie plus tard." };
  return { code: code || "OTHER", error: `La banque a refusé la demande${code ? ` (${code})` : ""}.` };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const auth = req.headers.get("Authorization") ?? "";
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
    const { data: u } = await supabase.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
    if (!u?.user) return json({ error: "Session expirée : reconnecte-toi.", code: "LOGIN" }, 401);

    const b: any = await req.json().catch(() => ({}));
    if (typeof b.op !== "string" || !Object.hasOwn(CALLS, b.op)) return json({ error: "Demande inconnue.", code: "BAD" }, 400);
    if (typeof b.jwt !== "string" || b.jwt.length > 4000 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(b.jwt)) return json({ error: "Clé manquante.", code: "BAD_KEY" }, 400);
    const call = CALLS[b.op](b);

    const send = (psu: Record<string, string>) => fetch(API + call.path, {
      method: call.method,
      headers: { Authorization: `Bearer ${b.jwt}`, Accept: "application/json", ...(call.body ? { "Content-Type": "application/json" } : {}), ...psu },
      body: call.body ? JSON.stringify(call.body) : undefined,
      signal: AbortSignal.timeout(50_000),
    });
    let r = await send(call.psu ? psuHeaders(req) : {});
    let d: any = await r.json().catch(() => ({}));
    // Banque qui exige un en-tête que nous n'avons pas : même demande sans en-têtes.
    if (r.status === 422 && /^PSU_HEADER_/.test(d?.error ?? "")) { r = await send({}); d = await r.json().catch(() => ({})); }
    if (!r.ok) return json(explain(r.status, d), 422);
    return json(slim(b.op, d));
  } catch (e) {
    if (e instanceof Bad || e instanceof RangeError) return json({ error: "Demande invalide.", code: "BAD" }, 400);
    if ((e as Error)?.name === "TimeoutError") return json(explain(408, {}), 422);
    console.error("[bank]", (e as Error)?.name);
    return json({ error: "Le service bancaire ne répond pas.", code: "DOWN" }, 502);
  }
});
