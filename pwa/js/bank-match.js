// Opérations bancaires : libellés lisibles, doublons, catégories probables.
// Fonctions pures (aucun réseau, aucun DOM) — tout est calculé par le code, sans IA.

const DAY = 86400000;
const days = (a, b) => Math.round((Date.parse(String(a).slice(0, 10)) - Date.parse(String(b).slice(0, 10))) / DAY);
const strip = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** « CARTE 12/12/26 CARREFOUR CITY 75 PARIS CB*1234 » → « Carrefour City Paris ». */
export function cleanLabel(op) {
  const tidy = (s) => String(s ?? "")
    .replace(/\b\d{1,2}[/.-]\d{1,2}([/.-]\d{2,4})?\b/g, " ")        // dates
    .replace(/\bCB\s*\*+\s*\d+|\*+\s*\d+/gi, " ")                     // n° de carte masqué
    .replace(/\b(FR\d{2}[A-Z0-9]{10,})\b/gi, " ")                     // IBAN, identifiants créanciers
    .replace(/\b(?=[A-Z0-9]*\d)[A-Z0-9+]{7,}\b/gi, " ")              // références techniques
    .replace(/\b(paiement|achat|carte|cb|prlv|prelevement|prélèvement|sepa|virement|vir|inst|instantan[ée]|facture|re[cç]u|[ée]mis|de la part de|en faveur de|motif|ref|mandat|europ[ée]en)\b[ .:]*/gi, " ")
    .replace(/[^\p{L}\p{N}&'’ .-]/gu, " ").replace(/\s+/g, " ").replace(/^[ .'’-]+|[ .'’-]+$/g, "").trim();
  const name = tidy(op.party) || tidy(op.info);
  if (!name) return String(op.info || op.party || "Opération bancaire").replace(/\s+/g, " ").trim().slice(0, 80) || "Opération bancaire";
  const shouting = name === name.toUpperCase();
  const nice = shouting ? name.toLowerCase().replace(/(^|[\s.'’-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase()) : name;
  return nice.slice(0, 80).trim();
}

/** Clé de ressemblance : lettres seulement, sans chiffres ni mots trop courts. */
export const labelKey = (s) => strip(s).replace(/[^a-z ]/g, " ").split(/\s+/).filter((w) => w.length > 2).slice(0, 3).join(" ");

/**
 * Une opération déjà notée ? Même compte, même montant, même sens, à 5 jours près.
 * Une saisie ne peut servir qu'une fois. Renvoie Map(op.id → transaction).
 */
export function findDuplicates(ops, txs, usedTxIds = new Set()) {
  const pairs = [];
  for (const o of ops) for (const t of txs) {
    if (usedTxIds.has(t.id) || t.account_id !== o.account_id) continue;
    if (Math.abs(Number(t.amount) - Number(o.amount)) > 0.004) continue;
    const sameWay = t.transaction_type === o.type
      || (t.transaction_type === "TRANSFER" && (o.type === "EXPENSE") === /sortant/i.test(t.title));
    const gap = Math.abs(days(t.date, o.date));
    if (sameWay && gap <= 5) pairs.push({ o, t, score: gap - (labelKey(t.title) && labelKey(t.title) === labelKey(o.label) ? 10 : 0) });
  }
  pairs.sort((a, b) => a.score - b.score || a.o.id - b.o.id);
  const out = new Map(), taken = new Set();
  for (const { o, t } of pairs) if (!out.has(o.id) && !taken.has(t.id)) { out.set(o.id, t); taken.add(t.id); }
  return out;
}

/** Charge fixe du même montant, prévue dans les 6 jours : l'app va l'ajouter toute seule. */
export function upcomingCharge(op, recurring) {
  return recurring.find((r) => r.account_id === op.account_id && r.transaction_type === op.type
    && Math.abs(Number(r.amount) - Number(op.amount)) < 0.005
    && days(r.next_due_date, op.date) >= 0 && days(r.next_due_date, op.date) <= 6) || null;
}

const KEYWORDS = [
  [/carrefour|leclerc|lidl|aldi|auchan|intermarche|monoprix|franprix|casino|super ?u|hyper ?u|picard|biocoop|boulang|primeur|grand frais/, /aliment|course|super/],
  [/uber ?eats|deliveroo|just ?eat|mcdo|mcdonald|burger|kfc|restaurant|brasserie|pizz|kebab|sushi|starbucks|cafe/, /resto|restau|sortie|aliment/],
  [/total|esso|shell|avia|station|carbur|sncf|ratp|navigo|uber|bolt|blablacar|autoroute|vinci|sanef|parking|indigo|peage|flixbus/, /transport|voiture|essence/],
  [/loyer|foncia|nexity|syndic|habitat|\bedf\b|engie|total ?energies|veolia|suez|eau de/, /energ|electr|loge|loyer|maison/],
  [/free|orange|sfr|bouygues|sosh|red by/, /tele|internet|mobile|abonn|loge/],
  [/netflix|spotify|deezer|disney|canal|prime video|steam|playstation|xbox|nintendo|cinema|ugc|pathe|fnac/, /abonn|loisir/],
  [/pharmac|docteur|\bdr\b|dentiste|medecin|laboratoire|hopital|clinique|opticien|mutuelle/, /sante|pharma/],
  [/amazon|zalando|vinted|zara|h ?& ?m|kiabi|decathlon|ikea|leroy merlin|castorama|action|shein|darty|boulanger\b/, /shop|vet|habill|maison/],
  [/assur|axa|maif|macif|matmut|allianz|groupama/, /assur/],
  [/dgfip|impot|tresor public/, /impot|tax/],
  [/salaire|paie\b|paye\b|remuneration/, /salaire/],
];

/** Catégorie probable : d'abord tes propres habitudes, puis des mots-clés. null si on ne sait pas. */
export function guessCategory(op, txs, categories) {
  const cats = categories.filter((c) => c.category_type === op.type);
  const key = labelKey(op.label);
  if (key) {
    const votes = new Map();
    for (const t of txs) {
      if (t.transaction_type !== op.type || !t.category_id || labelKey(t.title) !== key) continue;
      votes.set(t.category_id, (votes.get(t.category_id) || 0) + 1);
    }
    const best = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (cats.some((c) => c.id === best)) return best;
  }
  const label = strip(op.label);
  for (const [re, catRe] of KEYWORDS) {
    if (!re.test(label)) continue;
    const c = cats.find((x) => catRe.test(strip(x.name)));
    if (c) return c.id;
  }
  return null;
}
