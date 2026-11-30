import type { RawListing } from "./scraper/types.ts";
import { isEmptyValue } from "./rules.ts";

/**
 * Compute a completeness score (0–14) for a listing.
 * Each populated field earns 1 point. Used as the primary
 * tie-breaker when multiple sources report the same VIN.
 */
export function computeCompleteness(
  raw: RawListing,
  urlVerified: boolean
): number {
  let score = 0;

  if (raw.price > 0) score++;
  if (raw.mileage > 0) score++;
  if (raw.year > 0) score++;
  if (!isEmptyValue(raw.trim)) score++;
  if (!isEmptyValue(raw.exteriorColor)) score++;
  if (!isEmptyValue(raw.interiorColor)) score++;
  if (raw.seatCount !== null && raw.seatCount !== undefined) score++;
  if (!isEmptyValue(raw.dealerName)) score++;
  if (!isEmptyValue(raw.dealerLocation)) score++;
  if (!isEmptyValue(raw.imageUrl)) score++;
  if (raw.listedDate) score++;
  if (!isEmptyValue(raw.titleStatus)) score++;
  if (raw.accidentHistory && raw.accidentHistory !== "unknown") score++;
  if (urlVerified) score++;

  return score;
}
