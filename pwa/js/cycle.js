// Mois budgétaire : il commence le jour de la paie (réglage « Mon mois commence le »).
// MÊME logique que supabase/functions/_shared/cycle.ts : les deux doivent rester identiques.
//   • startDay ≤ 15 → cycle nommé par le mois où il commence ;
//   • startDay > 15 → par le mois suivant (paie le 25 nov. → cycle « 2026-12 »).
import { state } from "./api.js";

const MOIS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const MOIS_COURT = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

export const startDay = () => Math.min(28, Math.max(1, Number(state.profile?.cycle_start_day) || 1));

export function shiftKey(key, n) {
  const [y, m] = key.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function cycleBounds(key, sd = startDay()) {
  const [y, m] = key.split("-").map(Number);
  const startMonth = sd <= 15 ? m - 1 : m - 2;
  const start = new Date(Date.UTC(y, startMonth, sd));
  const end = new Date(Date.UTC(y, startMonth + 1, sd));
  return { key, start, end };
}

export function cycleKeyOf(iso, sd = startDay()) {
  const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number);
  const startIdx = d >= sd ? m - 1 : m - 2;
  const keyIdx = sd <= 15 ? startIdx : startIdx + 1;
  const k = new Date(Date.UTC(y, keyIdx, 1));
  return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Cycle en cours (date locale du téléphone). */
export function currentKey() {
  const d = new Date();
  return cycleKeyOf(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
}

/** « décembre 2026 », ou « décembre 2026 · 25 nov. → 24 déc. » si le mois ne commence pas le 1er. */
export function cycleName(key) {
  const [y, m] = key.split("-").map(Number);
  return `${MOIS[m - 1]} ${y}`;
}
export function cyclePeriod(key, sd = startDay()) {
  if (sd === 1) return null;
  const b = cycleBounds(key, sd);
  const last = new Date(b.end.getTime() - 86400000);
  const f = (d) => `${d.getUTCDate()} ${MOIS_COURT[d.getUTCMonth()]}`;
  return `${f(b.start)} → ${f(last)}`;
}
export const shortKey = (key) => MOIS_COURT[Number(key.slice(5, 7)) - 1];
