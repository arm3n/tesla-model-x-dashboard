import { ScraperIncompleteError, type RawListing } from "./types.ts";
import { MODEL_YEAR_RANGE } from "./model-years.ts";

const API_BASE = "https://api.auto.dev/listings";
const PAGE_LIMIT = 100;
/** Safety cap on pages per run. Stopping here with pages left is "incomplete". */
export const MAX_PAGES = 100;
const FETCH_TIMEOUT_MS = 30_000;
const VAST_TIMEOUT_MS = 10_000;

interface AutoDevListing {
  vin: string;
  vehicle: {
    vin: string;
    year: number;
    make: string;
    model: string;
    trim: string;
    drivetrain?: string;
    engine?: string;
    fuel?: string;
    seats?: number;
    exteriorColor?: string;
    interiorColor?: string;
  };
  retailListing?: {
    vdp?: string;
    price?: number;
    used?: boolean;
    miles?: number;
    dealer?: string;
    city?: string;
    state?: string;
    zip?: string;
    primaryImage?: string;
  };
}

interface AutoDevResponse {
  data: AutoDevListing[];
}

/** Injectable for tests: no test ever reaches the real API. */
export interface AutoDevDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  apiKey: string | undefined;
}

const realDeps = (): AutoDevDeps => ({
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  apiKey: process.env.AUTO_DEV_API_KEY,
});

/** Dealer backend / feed domains that aren't consumer-accessible */
const NON_CONSUMER_DOMAINS = [
  "vast.com",
  "homenetinc.com",
  "dealercenter.com",
  "vautofeed.com",
  "carstory.com",
  "forddirect.com",
  "autoboing.com",
  "shiftdigital.com",
];

function isConsumerUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return !NON_CONSUMER_DOMAINS.some((d) => host.endsWith(d));
  } catch {
    return false;
  }
}

/**
 * Resolve vast.com tracking URLs to their final dealer destination.
 * These URLs require a Referer header from auto.dev to return a 302
 * redirect to the real dealer page; without it they 403.
 */
async function resolveVastUrl(vastUrl: string, doFetch: AutoDevDeps["fetch"]): Promise<string | null> {
  try {
    // Follow up to 3 redirects manually (http→https→dealer)
    let url = vastUrl;
    for (let hop = 0; hop < 3; hop++) {
      const res = await doFetch(url, {
        headers: { Referer: "https://auto.dev/" },
        redirect: "manual",
        signal: AbortSignal.timeout(VAST_TIMEOUT_MS),
      });
      const location = res.headers.get("location");
      if (!location) break;
      if (isConsumerUrl(location)) return location;
      url = location;
    }
  } catch { /* resolve failed, skip */ }
  return null;
}

/**
 * Page through Auto.dev's Model X listings.
 *
 * - Pages until an empty page (a short page is not treated as the end), a
 *   page with no new raw VINs, or MAX_PAGES (then ScraperIncompleteError).
 * - Every raw VIN counts as seen before filtering, so a page of new-car or
 *   malformed rows does not look like a repeat.
 * - Each page is streamed through onPartialResults before anything can throw.
 * - Any HTTP error throws, including on page 1; a missing key throws.
 */
export async function scrapeAutoDev(
  onProgress?: (msg: string) => void,
  onPartialResults?: (batch: RawListing[]) => void,
  deps: Partial<AutoDevDeps> = {},
): Promise<RawListing[]> {
  const d = { ...realDeps(), ...deps };
  const log = (msg: string) => {
    console.log(msg);
    onProgress?.(msg);
  };
  if (!d.apiKey) throw new Error("[Auto.dev] AUTO_DEV_API_KEY is not set");

  const results: RawListing[] = [];
  const seenRaw = new Set<string>();
  let page = 0;

  log("[Auto.dev] Starting fetch...");

  while (true) {
    if (page >= MAX_PAGES) {
      throw new ScraperIncompleteError(
        `[Auto.dev] Stopped at the ${MAX_PAGES}-page cap with ${results.length} listings and pages left`,
      );
    }
    page++;

    const params = new URLSearchParams({
      "vehicle.make": "Tesla",
      "vehicle.model": "Model X",
      "vehicle.year": MODEL_YEAR_RANGE,
      sort: "price.asc",
      limit: String(PAGE_LIMIT),
      page: String(page),
      apiKey: d.apiKey,
    });

    const res = await d.fetch(`${API_BASE}?${params}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`[Auto.dev] API error ${res.status} on page ${page}: ${text}`);
    }

    const data = (await res.json()) as AutoDevResponse;
    const rows = Array.isArray(data?.data) ? data.data : [];
    if (rows.length === 0) break;

    // Count every raw VIN as seen before any filtering.
    let newRaw = 0;
    const pageItems: { item: AutoDevListing; vin: string }[] = [];
    for (const item of rows) {
      const vin = (item?.vin || item?.vehicle?.vin || "").toUpperCase();
      if (!vin) continue;
      if (seenRaw.has(vin)) continue;
      seenRaw.add(vin);
      newRaw++;
      if (vin.length !== 17) continue;
      if (item.retailListing && item.retailListing.used === false) continue;
      pageItems.push({ item, vin });
    }

    // Resolve vast.com redirects in parallel (batches of 10)
    const vastUrls = new Map<string, string>();
    const vastItems = pageItems.filter((p) => p.item.retailListing?.vdp?.includes("vast.com"));
    for (let i = 0; i < vastItems.length; i += 10) {
      const batch = vastItems.slice(i, i + 10);
      const resolved = await Promise.all(
        batch.map(async (p) => ({ vin: p.vin, url: await resolveVastUrl(p.item.retailListing!.vdp!, d.fetch) })),
      );
      for (const r of resolved) {
        if (r.url) vastUrls.set(r.vin, r.url);
      }
    }

    const batch: RawListing[] = [];
    for (const { item, vin } of pageItems) {
      const rl = item.retailListing;
      const v = item.vehicle;

      let listingUrl = rl?.vdp || "";
      if (vastUrls.has(vin)) {
        listingUrl = vastUrls.get(vin)!;
      } else if (!listingUrl || !isConsumerUrl(listingUrl)) {
        listingUrl = `https://www.truecar.com/used-cars-for-sale/listing/${vin}/`;
      }

      batch.push({
        vin,
        source: "auto.dev",
        url: listingUrl,
        price: rl?.price ?? 0,
        mileage: rl?.miles ?? 0,
        year: v?.year ?? 0,
        trim: v?.trim ?? "",
        exteriorColor: v?.exteriorColor ?? "",
        interiorColor: v?.interiorColor ?? "",
        seatCount: v?.seats ?? null,
        dealerName: rl?.dealer ?? "",
        dealerLocation: rl?.city && rl?.state ? `${rl.city}, ${rl.state}` : "",
        imageUrl: rl?.primaryImage ?? null,
        listedDate: null,
      });
    }
    results.push(...batch);
    if (batch.length > 0) onPartialResults?.(batch);
    log(`[Auto.dev] Page ${page}: ${rows.length} rows, ${batch.length} kept, ${vastUrls.size} URLs resolved (total: ${results.length})`);

    if (newRaw === 0) break; // the API repeated itself; stop rather than loop
    await d.sleep(1000);
  }

  log(`[Auto.dev] Done — ${results.length} listings`);
  return results;
}
