import type { Listing, RawListing, Source } from "./scraper/types.ts";
import { checkHw4, getSeatCountFromVin, getTrimFromVin } from "./vin/hw4-check.ts";
import { decodeOptionCodes } from "./vin/option-codes.ts";
import { computeCompleteness } from "./completeness.ts";
import { isEmptyValue, isBadTitle, isBlackInterior, parsePrice, parseMileage } from "./rules.ts";

function detectSeatCount(raw: RawListing): number | null {
  // VIN position 6 is the most reliable source (Tesla's NHTSA filing)
  const vinSeatCount = getSeatCountFromVin(raw.vin);
  if (vinSeatCount) return vinSeatCount;

  if (raw.seatCount) return raw.seatCount;

  // Try option codes (Tesla API)
  if (raw.optionCodes?.length) {
    const decoded = decodeOptionCodes(raw.optionCodes);
    if (decoded.seatCount) return decoded.seatCount;
  }

  const text = `${raw.trim}`.toLowerCase();
  if (text.includes("6 seat") || text.includes("six seat")) return 6;
  if (text.includes("7 seat") || text.includes("seven seat")) return 7;
  if (text.includes("5 seat") || text.includes("five seat")) return 5;

  return null;
}

/** Source priority for deduplication — lower = preferred */
const SOURCE_PRIORITY: Record<Source, number> = {
  tesla: 0,
  marketcheck: 1,
  "auto.dev": 2,
  autotrader: 3,
  "cars.com": 4,
  truecar: 5,
  edmunds: 6,
  ebay: 7,
  cargurus: 8,
};

/**
 * Clean one raw listing before scoring and merging: placeholder text
 * ("Unspecified", "?", "-") becomes "" (or null), price and mileage are parsed
 * from text, and a price under 1000 becomes 0.
 */
function cleanRaw(raw: RawListing): RawListing {
  const text = (v: unknown): string => (typeof v === "string" && !isEmptyValue(v) ? v.trim() : "");
  const year = typeof raw.year === "number" ? raw.year : parseInt(String(raw.year ?? ""), 10) || 0;
  return {
    ...raw,
    price: parsePrice(raw.price),
    mileage: parseMileage(raw.mileage),
    year,
    trim: text(raw.trim),
    exteriorColor: text(raw.exteriorColor),
    interiorColor: text(raw.interiorColor),
    dealerName: text(raw.dealerName),
    dealerLocation: text(raw.dealerLocation),
    imageUrl: text(raw.imageUrl) || null,
    titleStatus: text(raw.titleStatus) || null,
    accidentHistory: raw.accidentHistory && !isEmptyValue(raw.accidentHistory) ? raw.accidentHistory : "unknown",
  };
}
export async function normalize(
  rawListings: RawListing[],
  existingListings?: Map<string, Listing>
): Promise<Listing[]> {
  const now = new Date().toISOString();

  // Skip slow URL verification — it makes HTTP requests for every duplicate-VIN
  // URL (8s timeout each, 5 concurrent) which blocks normalization for minutes.
  // URL verified status is just 1/14 completeness points; not worth the latency.
  const urlStatus = new Map<string, boolean>();

  // Deduplicate by VIN — prefer most complete data, merge fields
  const byVin = new Map<string, RawListing[]>();
  for (const original of rawListings) {
    const raw = cleanRaw(original);
    const vin = raw.vin.toUpperCase();
    if (!byVin.has(vin)) byVin.set(vin, []);
    byVin.get(vin)!.push(raw);
  }

  const listings: Listing[] = [];

  for (const [vin, raws] of byVin) {
    // Score each raw listing by completeness, then source priority as tiebreaker.
    // Tesla CPO always wins — user wants the direct Tesla link when available.
    const sorted = raws.sort((a, b) => {
      // Tesla always wins dedup (CPO listing is most valuable)
      if (a.source === "tesla" && b.source !== "tesla") return -1;
      if (b.source === "tesla" && a.source !== "tesla") return 1;
      const aVerified = urlStatus.get(a.url) ?? true; // single-source VINs default to true
      const bVerified = urlStatus.get(b.url) ?? true;
      const aScore = computeCompleteness(a, aVerified);
      const bScore = computeCompleteness(b, bVerified);
      if (bScore !== aScore) return bScore - aScore; // higher completeness wins
      return SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source]; // lower priority number wins
    });

    const primary = sorted[0]!;

    // Merge: fill missing fields from other sources
    let seatCount = detectSeatCount(primary);
    let interiorColor = primary.interiorColor;
    let exteriorColor = primary.exteriorColor;
    let imageUrl = primary.imageUrl;
    let price = primary.price;
    let mileage = primary.mileage;
    let titleStatus = primary.titleStatus ?? null;
    let accidentHistory = primary.accidentHistory ?? "unknown";

    for (const alt of sorted.slice(1)) {
      if (!seatCount) seatCount = detectSeatCount(alt);
      if (!interiorColor) interiorColor = alt.interiorColor;
      if (!exteriorColor) exteriorColor = alt.exteriorColor;
      if (!imageUrl) imageUrl = alt.imageUrl;
      if (!price) price = alt.price;
      if (!mileage) mileage = alt.mileage;
      if (!titleStatus && alt.titleStatus) titleStatus = alt.titleStatus;
      if (accidentHistory === "unknown" && alt.accidentHistory && alt.accidentHistory !== "unknown") {
        accidentHistory = alt.accidentHistory;
      }
    }

    // Adverse data wins: any source's bad title or reported accident
    const badTitle = sorted.find((r) => isBadTitle(r.titleStatus))?.titleStatus;
    if (badTitle && !isBadTitle(titleStatus)) titleStatus = badTitle;
    if (sorted.some((r) => r.accidentHistory === "accident")) accidentHistory = "accident";

    // Try option codes for color enrichment
    if (primary.optionCodes?.length) {
      const decoded = decodeOptionCodes(primary.optionCodes);
      if (!exteriorColor && decoded.exteriorColor) {
        exteriorColor = decoded.exteriorColor;
      }
      if (!interiorColor && decoded.interiorColor) {
        interiorColor = decoded.interiorColor;
      }
    }

    const hw4Status = checkHw4(vin);

    // Option code can definitively confirm or deny HW4
    let finalHw4 = hw4Status;
    if (primary.optionCodes?.length) {
      const decoded = decodeOptionCodes(primary.optionCodes);
      if (decoded.hasHw4 === true) finalHw4 = "confirmed";
      else if (decoded.hasHw4 === false && hw4Status !== "confirmed") finalHw4 = "no";
    }

    const existing = existingListings?.get(vin);

    // Defensive: ensure numeric fields are actually numbers
    const num = (v: unknown): number =>
      typeof v === "number" ? v
        : typeof v === "string" ? parseInt(v.replace(/[^0-9]/g, ""), 10) || 0
        : 0;
    const str = (v: unknown): string =>
      typeof v === "string" ? v
        : v && typeof v === "object" && "value" in v ? String((v as any).value ?? "")
        : v == null ? "" : String(v);

    // VIN position 8 definitively encodes Long Range (5) vs Plaid (6)
    const vinTrim = getTrimFromVin(vin);

    const primaryUrlVerified = urlStatus.get(primary.url) ?? true;
    const primaryScore = computeCompleteness(primary, primaryUrlVerified);

    listings.push({
      vin,
      source: primary.source,
      url: str(primary.url),
      price,
      mileage,
      year: num(primary.year),
      trim: vinTrim ?? str(primary.trim),
      exteriorColor,
      interiorColor,
      seatCount,
      hw4Status: finalHw4,
      dealerName: primary.dealerName,
      dealerLocation: primary.dealerLocation,
      imageUrl,
      listedDate: primary.listedDate,
      firstSeen: existing?.firstSeen ?? now,
      lastSeen: now,
      isActive: true,
      titleStatus,
      accidentHistory,
      completenessScore: primaryScore,
      urlVerified: primaryUrlVerified,
    });
  }

  return listings;
}

const BUYABLE_HW4 = new Set(["confirmed", "likely", "uncertain", "ask dealer"]);
export const SEEN_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * The one dashboard rule. A listing passes only if: HW4 is confirmed, likely,
 * uncertain or "ask dealer"; the interior is not black; seats are 6 or
 * unknown; trim is Plaid or empty; 1000 <= price <= 85000; mileage <= 50000;
 * the title is not bad; there is no reported accident; and it was seen within
 * 14 days of `now`.
 */
export function isBuyable(l: Pick<Listing, "hw4Status" | "interiorColor" | "seatCount" | "trim" | "price" | "mileage" | "titleStatus" | "accidentHistory" | "lastSeen">, now: number = Date.now()): boolean {
  if (!BUYABLE_HW4.has(l.hw4Status)) return false;
  if (isBlackInterior(l.interiorColor)) return false;
  if (l.seatCount != null && l.seatCount !== 6) return false;
  if (l.trim && l.trim !== "Plaid") return false;
  if (!(l.price >= 1000 && l.price <= 85_000)) return false;
  if (l.mileage > 50_000) return false;
  if (isBadTitle(l.titleStatus)) return false;
  if (l.accidentHistory === "accident") return false;
  const seen = Date.parse(l.lastSeen);
  return Number.isFinite(seen) && seen >= now - SEEN_WINDOW_MS;
}

export function filterListings(listings: Listing[], now: number = Date.now()): Listing[] {
  return listings.filter((l) => isBuyable(l, now));
}
