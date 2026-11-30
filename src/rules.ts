/**
 * Field rules shared by every layer (scrapers, merge, upsert, filters).
 * Kept dependency-free so nothing imports in a cycle.
 */

const PLACEHOLDERS = new Set(["", "unspecified", "unknown", "n/a", "?", "-"]);

/** True for null/undefined, blank strings and placeholder text such as "Unspecified". */
export function isEmptyValue(v: unknown): boolean {
  if (v == null) return true;
  if (typeof v !== "string") return false;
  return PLACEHOLDERS.has(v.trim().toLowerCase());
}

const SALVAGE_PATTERNS = /\b(salvage|rebuilt|flood|lemon|junk|parts only|certificate of destruction|non-repairable)\b/i;

/** True for salvage, rebuilt, flood, lemon, junk and similar branded titles. */
export function isBadTitle(status: string | null | undefined): boolean {
  if (!status) return false;
  return SALVAGE_PATTERNS.test(status) || /\bbranded\b/i.test(status);
}

const BLACK_WORDS = /\b(black|ebony|charcoal|onyx|blk)\b/i;
const LIGHT_WORDS = /\b(white|cream|tan|beige|ivory)\b/i;

/**
 * True for a black-family interior with no light color in it: "Black",
 * "All Black leatherette", "Black (Charcoal)", "Blk/Black". Two-tones with a
 * light color ("Black and White", "White/Black") are false. Gray is not light.
 */
export function isBlackInterior(color: string | null | undefined): boolean {
  if (isEmptyValue(color)) return false;
  const c = String(color);
  return BLACK_WORDS.test(c) && !LIGHT_WORDS.test(c);
}

/** Price from a number or text: drop "$" and commas, parseFloat, round. Under 1000 (or unparseable) is 0. */
export function parsePrice(v: unknown): number {
  const n = toNumber(v);
  return n >= 1000 ? n : 0;
}

/** Mileage from a number or text ("10,500 mi"): parseFloat, round; 0 when missing or not positive. */
export function parseMileage(v: unknown): number {
  return toNumber(v);
}

function toNumber(v: unknown): number {
  if (v && typeof v === "object" && "value" in v) v = (v as any).value;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  if (typeof v !== "string") return 0;
  const n = parseFloat(v.replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}
