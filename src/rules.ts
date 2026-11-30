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
