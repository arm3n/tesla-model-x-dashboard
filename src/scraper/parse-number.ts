/**
 * Parse a price or mileage from text such as "$69,990.00", "12,345 mi" or
 * "70000". Thousands separators and symbols are dropped and the decimal part
 * is kept, then the value is rounded to a whole number. Stripping every
 * non-digit (the old approach) turned "$69,990.00" into 6,999,000.
 * Returns 0 when there is no number.
 */
export function parseNumber(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v) : 0;
  if (typeof v !== "string") return 0;
  const m = v.replace(/,/g, "").match(/\d+(?:\.\d+)?/);
  return m ? Math.round(parseFloat(m[0])) : 0;
}
