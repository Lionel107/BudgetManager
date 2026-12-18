// ============================================================================
// Mois budgétaire : il commence le jour de la paie (startDay, 1 à 28).
// MÊME logique que pwa/js/cycle.js : les deux doivent rester identiques.
//
// Un cycle est nommé par une clé « AAAA-MM » :
//   • startDay ≤ 15 → le mois où il COMMENCE (paie le 5 déc. → cycle « 2026-12 ») ;
//   • startDay > 15 → le mois SUIVANT (paie le 25 nov. → cycle « 2026-12 »),
//     car l'essentiel des jours tombe dans ce mois-là.
// Bornes en UTC à minuit ; les opérations sont datées à midi UTC.
// ============================================================================

export const MOIS_FR = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const MOIS_COURT = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

export const clampDay = (d: any) => Math.min(28, Math.max(1, Math.round(Number(d) || 1)));

/** Décale une clé « AAAA-MM » de n mois. */
export function shiftKey(key: string, n: number): string {
  const [y, m] = key.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Bornes du cycle [start, end[ pour une clé. */
export function cycleBounds(key: string, startDay = 1) {
  const sd = clampDay(startDay);
  const [y, m] = key.split("-").map(Number);
  const startMonth = sd <= 15 ? m - 1 : m - 2; // index de mois JS (0-11), peut déborder
  const start = new Date(Date.UTC(y, startMonth, sd));
  const end = new Date(Date.UTC(y, startMonth + 1, sd));
  return { key, start, end, days: Math.round((end.getTime() - start.getTime()) / 86400000) };
}

/** Clé du cycle qui contient la date (ISO « AAAA-MM-JJ… » ou Date). */
export function cycleKeyOf(date: string | Date, startDay = 1): string {
  const sd = clampDay(startDay);
  const iso = typeof date === "string" ? date.slice(0, 10) : date.toISOString().slice(0, 10);
  const [y, m, d] = iso.split("-").map(Number);
  const startIdx = d >= sd ? m - 1 : m - 2;   // mois (0-11) où commence le cycle
  const keyIdx = sd <= 15 ? startIdx : startIdx + 1;
  const k = new Date(Date.UTC(y, keyIdx, 1));
  return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Nombre de cycles de a à b (b − a). */
export function keysBetween(a: string, b: string): number {
  const [ya, ma] = a.split("-").map(Number), [yb, mb] = b.split("-").map(Number);
  return (yb - ya) * 12 + (mb - ma);
}

/** « décembre 2026 » ; avec startDay ≠ 1, la période exacte : « 25 nov. → 24 déc. ». */
export function cycleLabel(key: string, startDay = 1): { name: string; period: string | null } {
  const [y, m] = key.split("-").map(Number);
  const name = `${MOIS_FR[m - 1]} ${y}`;
  if (clampDay(startDay) === 1) return { name, period: null };
  const b = cycleBounds(key, startDay);
  const last = new Date(b.end.getTime() - 86400000);
  const f = (d: Date) => `${d.getUTCDate()} ${MOIS_COURT[d.getUTCMonth()]}`;
  return { name, period: `${f(b.start)} → ${f(last)}` };
}
