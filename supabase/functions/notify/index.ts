// ============================================================================
// Edge Function : notify — le copilote qui vient vers toi (Web Push).
//
// Appelée toutes les heures par pg_cron (migration 20261211000012), avec le
// secret du Vault dans l'en-tête x-cron-secret. Décide selon l'heure de PARIS :
//   • 20 h        : « Tu as dépensé quelque chose aujourd'hui ? » si rien n'a été
//                   saisi aujourd'hui (seulement les abonnements « rappel du soir »).
//   • 9 h – 21 h  : budget à 80 % puis 100 % (une fois par budget et par mois).
//   • le 1er, 10 h: « Ton récap de <mois> est prêt 🎁 ».
// Chiffres calculés ici par le code, sans IA. notification_log évite les doublons.
//
// Autres modes (sans secret, sans données) :
//   • { mode: "vapid" }    → clé publique VAPID pour s'abonner (publique par nature).
//   • { mode: "selftest" } → vérifie que le chiffrement Web Push marche ici.
//
// Secrets : VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT.
// Déploiement : supabase functions deploy notify --no-verify-jwt
//   (pg_cron n'envoie pas de JWT : l'accès aux données est protégé par le secret.)
// ============================================================================

// deno-lint-ignore-file no-explicit-any

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
import { clampDay, cycleBounds, cycleKeyOf, shiftKey } from "../_shared/cycle.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

const PUB = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
const PRIV = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
const SUBJECT = Deno.env.get("VAPID_SUBJECT") ?? "https://budgetmanager-kl.netlify.app";
const MOIS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const eur = (n: number) => `${Math.round(n).toLocaleString("fr-FR")} €`;

/** Heure, jour et mois à Paris + minuit de Paris en UTC. */
function parisNow() {
  const now = new Date();
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map((x) => [x.type, x.value]));
  const hour = Number(p.hour), min = Number(p.minute), sec = Number(p.second);
  const midnight = new Date(now.getTime() - ((hour * 60 + min) * 60 + sec) * 1000 - now.getMilliseconds());
  const y = Number(p.year), m = Number(p.month);
  // 1er du mois à Paris, exprimé en UTC (même décalage qu'aujourd'hui : suffisant à l'heure près)
  const offsetMs = Date.UTC(y, m - 1, Number(p.day), hour, min, sec) - (now.getTime() - now.getMilliseconds());
  const monthStart = new Date(Date.UTC(y, m - 1, 1) - offsetMs);
  return { hour, day: Number(p.day), y, m, ymd: `${p.year}-${p.month}-${p.day}`, ym: `${p.year}-${p.month}`, midnight, monthStart };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  let body: any = {};
  try { body = await req.json(); } catch { /* vide */ }

  if (body?.mode === "vapid") return json({ publicKey: PUB || null });

  if (body?.mode === "selftest") {
    try {
      const ecdh = (await import("node:crypto")).createECDH("prime256v1");
      ecdh.generateKeys();
      const sub = {
        endpoint: "https://fcm.googleapis.com/fcm/send/selftest",
        keys: { p256dh: ecdh.getPublicKey("base64url"), auth: crypto.getRandomValues(new Uint8Array(16)).reduce((s, b) => s + String.fromCharCode(b), "") },
      };
      sub.keys.auth = btoa(sub.keys.auth).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const d = webpush.generateRequestDetails(sub, JSON.stringify({ title: "test" }), { vapidDetails: { subject: SUBJECT, publicKey: PUB, privateKey: PRIV } });
      return json({ ok: true, vapid: !!PUB && !!PRIV, encrypted: d.body?.length ?? 0, auth: String(d.headers?.Authorization ?? "").slice(0, 6) });
    } catch (e) {
      return json({ ok: false, error: String(e).slice(0, 200) }, 500);
    }
  }

  // ---- run (pg_cron) ----
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const secret = req.headers.get("x-cron-secret") ?? "";
  const { data: ok } = await sb.rpc("notify_secret_ok", { p_secret: secret });
  if (!ok) return json({ error: "interdit" }, 403);
  if (!PUB || !PRIV) return json({ error: "clés VAPID manquantes" }, 500);
  webpush.setVapidDetails(SUBJECT, PUB, PRIV);

  const t = parisNow();
  const force = typeof body?.force === "string" ? body.force : null; // tests manuels
  const { data: subs } = await sb.from("push_subscriptions").select("id,user_id,endpoint,p256dh,auth,evening");
  const byUser = new Map<string, any[]>();
  for (const s of subs ?? []) (byUser.get(s.user_id) ?? byUser.set(s.user_id, []).get(s.user_id)!).push(s);
  // Jour de début du mois budgétaire de chacun (jour de paie)
  const { data: profs } = byUser.size
    ? await sb.from("user_profiles").select("user_id,cycle_start_day").in("user_id", [...byUser.keys()])
    : { data: [] };
  const startDayOf = new Map<string, number>((profs ?? []).map((p: any) => [p.user_id, clampDay(p.cycle_start_day ?? 1)]));

  let sent = 0, removed = 0;
  /** Envoie une fois (dédoublonné par notification_log) à tous les appareils concernés. */
  const notify = async (userId: string, kind: string, ref: string, msg: any, list: any[]) => {
    if (!list.length) return false;
    const { data: fresh } = await sb.from("notification_log")
      .upsert({ user_id: userId, kind, ref }, { onConflict: "user_id,kind,ref", ignoreDuplicates: true }).select("ref");
    if (!fresh?.length) return false; // déjà envoyé
    for (const s of list) {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify({ ...msg, tag: `${kind}:${ref}` }), { TTL: 6 * 3600, urgency: kind === "budget" ? "high" : "normal" });
        sent++;
      } catch (e: any) {
        if (e?.statusCode === 404 || e?.statusCode === 410) { // abonnement mort (app désinstallée…)
          await sb.from("push_subscriptions").delete().eq("id", s.id);
          removed++;
        } else console.error("push", e?.statusCode, String(e?.body ?? e).slice(0, 120));
      }
    }
    return true;
  };

  for (const [userId, list] of byUser) {
    try {
      const sd = startDayOf.get(userId) ?? 1;
      const key = cycleKeyOf(t.ymd, sd);
      const cyc = cycleBounds(key, sd);
      // 1. Rappel du soir
      if (t.hour === 20 || force === "evening") {
        const { count } = await sb.from("transactions").select("id", { count: "exact", head: true })
          .eq("user_id", userId).gte("created_at", t.midnight.toISOString());
        if (!count) {
          await notify(userId, "evening", t.ymd + (force ? `:${Date.now()}` : ""), {
            title: "Petit point du soir 🌙",
            body: "Tu as dépensé quelque chose aujourd'hui ? Dis-le-moi en 2 secondes.",
            url: "./?tab=copilot",
          }, list.filter((s) => s.evening));
        }
      }

      // 2. Budgets à 80 % / 100 %
      if ((t.hour >= 9 && t.hour <= 21) || force === "budget") {
        const [{ data: budgets }, { data: tx }] = await Promise.all([
          sb.from("budgets").select("id,budget_limit,category_id,category:categories(name)").eq("user_id", userId).eq("period_type", "MONTHLY"),
          sb.from("transactions").select("amount,category_id").eq("user_id", userId).eq("transaction_type", "EXPENSE").gte("date", cyc.start.toISOString()).lt("date", cyc.end.toISOString()),
        ]);
        const spent: Record<string, number> = {};
        for (const x of tx ?? []) spent[x.category_id] = (spent[x.category_id] ?? 0) + Number(x.amount);
        // La plus préoccupante d'abord ; une seule NOUVELLE alerte par passage (les déjà envoyées sont sautées).
        const hot = (budgets ?? []).map((b: any) => ({ ...b, s: spent[b.category_id] ?? 0, pct: (spent[b.category_id] ?? 0) / Number(b.budget_limit) }))
          .filter((b: any) => Number(b.budget_limit) > 0 && b.pct >= 0.8).sort((a: any, b: any) => b.pct - a.pct);
        for (const worst of hot) {
          const over = worst.pct >= 1;
          const name = worst.category?.name ?? "?";
          const left = Number(worst.budget_limit) - worst.s;
          const daysLeft = Math.max(0, Math.ceil((cyc.end.getTime() - Date.parse(t.ymd + "T00:00:00Z")) / 86400000) - 1);
          if (await notify(userId, "budget", `${key}:${worst.id}:${over ? 100 : 80}`, over
            ? { title: `Budget ${name} dépassé`, body: `${eur(worst.s)} pour ${eur(Number(worst.budget_limit))} prévus. On regarde ensemble comment compenser ?`, url: "./?tab=copilot" }
            : { title: `Budget ${name} à ${Math.round(worst.pct * 100)} %`, body: `Il reste ${eur(left)} pour ${daysLeft} jour${daysLeft > 1 ? "s" : ""}. Tu gères 💪`, url: "./?tab=budget" },
          list)) break;
        }
      }

      // 3. Récap du mois écoulé, le jour où commence le nouveau mois budgétaire (paie), à 10 h
      if ((t.day === sd && t.hour === 10) || force === "recap") {
        const ym = shiftKey(key, -1);
        const pc = cycleBounds(ym, sd);
        const { count } = await sb.from("transactions").select("id", { count: "exact", head: true })
          .eq("user_id", userId).gte("date", pc.start.toISOString()).lt("date", pc.end.toISOString());
        if (count) {
          await notify(userId, "recap", ym + (force ? `:${Date.now()}` : ""), {
            title: `Ton récap de ${MOIS[Number(ym.slice(5, 7)) - 1]} est prêt 🎁`,
            body: "Ta catégorie n°1, ta plus grosse dépense, ce que tu as mis de côté… Viens voir !",
            url: `./?recap=${ym}`,
          }, list);
        }
      }
    } catch (e) {
      console.error("notify user", e);
    }
  }
  return json({ ok: true, hour: t.hour, users: byUser.size, sent, removed });
});
