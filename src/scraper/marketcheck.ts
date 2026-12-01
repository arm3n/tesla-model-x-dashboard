import { ScraperIncompleteError, type RawListing } from "./types.ts";
import { MODEL_YEAR_RANGE } from "./model-years.ts";

const API_BASE = "https://mc-api.marketcheck.com/v2";
const PAGE_SIZE = 100;
/** Safety cap on pages per run. Stopping here with rows left is "incomplete". */
export const MAX_PAGES = 50;
const FETCH_TIMEOUT_MS = 30_000;

interface MarketCheckListing {
  vin: string;
  heading: string;
  price: number;
  miles: number;
  exterior_color: string;
  interior_color: string;
  vdp_url: string;
  dealer: {
    name: string;
    city: string;
    state: string;
  };
  media?: {
    photo_links?: string[];
  };
  first_seen_at_date?: string;
  build?: {
    year: number;
    make: string;
    model: string;
    trim: string;
    std_seating: string;
    body_type: string;
  };
}

interface MarketCheckResponse {
  num_found: number;
  listings: MarketCheckListing[];
}

/** Injectable for tests: no test ever reaches the real API. */
export interface MarketCheckDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  apiKey: string | undefined;
}

const realDeps = (): MarketCheckDeps => ({
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  apiKey: process.env.MARKETCHECK_API_KEY,
});

function toRaw(item: MarketCheckListing): RawListing {
  // std_seating is the factory DEFAULT (usually 5 or 7 for Model X).
  // 6-seat is a configurable option that won't appear in std_seating.
  // Only trust this field if it explicitly says 6; otherwise leave null
  // so the dashboard filter doesn't exclude potentially 6-seat cars.
  let seatCount: number | null = null;
  if (item.build?.std_seating) {
    const parsed = parseInt(item.build.std_seating, 10);
    if (parsed === 6) seatCount = 6;
  }

  // Year from build object, fallback to parsing heading
  let year = item.build?.year ?? 0;
  if (!year && item.heading) {
    const m = item.heading.match(/^(\d{4})/);
    if (m) year = parseInt(m[1]!, 10);
  }

  return {
    vin: item.vin.toUpperCase(),
    source: "marketcheck",
    url: item.vdp_url || `https://www.marketcheck.com/cars/${item.vin}`,
    price: item.price ?? 0,
    mileage: item.miles ?? 0,
    year,
    trim: item.build?.trim ?? "",
    exteriorColor: item.exterior_color ?? "",
    interiorColor: item.interior_color ?? "",
    seatCount,
    dealerName: item.dealer?.name ?? "",
    dealerLocation: item.dealer ? `${item.dealer.city}, ${item.dealer.state}` : "",
    imageUrl: item.media?.photo_links?.[0] ?? null,
    listedDate: item.first_seen_at_date ?? null,
  };
}

/**
 * Page through MarketCheck's active used Model X listings.
 *
 * - The offset advances by the rows actually returned (the API may return
 *   fewer than requested).
 * - Paging stops at num_found, on an empty page, on a page with no new VINs,
 *   or after MAX_PAGES. An empty or no-new-VIN page before num_found, or the
 *   page cap, throws ScraperIncompleteError (after streaming).
 * - Each page is streamed through onPartialResults before anything can throw,
 *   so an HTTP error on a later page keeps the earlier pages.
 * - Any HTTP error throws, including on page 1.
 */
export async function scrapeMarketCheck(
  onProgress?: (msg: string) => void,
  onPartialResults?: (batch: RawListing[]) => void,
  deps: Partial<MarketCheckDeps> = {},
): Promise<RawListing[]> {
  const d = { ...realDeps(), ...deps };
  const log = (msg: string) => {
    console.log(msg);
    onProgress?.(msg);
  };
  if (!d.apiKey) throw new Error("[MarketCheck] MARKETCHECK_API_KEY is not set");

  const results: RawListing[] = [];
  const seen = new Set<string>();
  let start = 0;
  let total = Infinity;
  let page = 0;

  log("[MarketCheck] Starting fetch...");

  while (start < total) {
    if (page >= MAX_PAGES) {
      throw new ScraperIncompleteError(
        `[MarketCheck] Stopped at the ${MAX_PAGES}-page cap with ${results.length} of ${total} listings`,
      );
    }
    page++;

    const params = new URLSearchParams({
      api_key: d.apiKey,
      make: "Tesla",
      model: "Model X",
      car_type: "used",
      year_range: MODEL_YEAR_RANGE,
      miles_range: "0-50000",
      rows: String(PAGE_SIZE),
      start: String(start),
    });

    const res = await d.fetch(`${API_BASE}/search/car/active?${params}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`[MarketCheck] API error ${res.status} on page ${page}: ${text}`);
    }

    const data = (await res.json()) as MarketCheckResponse;
    const rows = Array.isArray(data.listings) ? data.listings : [];
    if (typeof data.num_found === "number") total = data.num_found;
    // `start` is still this page's offset: repeated rows never count toward
    // the total, so stopping here with start < total means cars were missed.
    const stoppedShort = (why: string) =>
      new ScraperIncompleteError(
        `[MarketCheck] ${why} on page ${page} at offset ${start} of ${total}; kept ${results.length} listings`,
      );
    if (rows.length === 0) {
      if (Number.isFinite(total) && start < total) throw stoppedShort("Empty page");
      break;
    }

    const batch: RawListing[] = [];
    for (const item of rows) {
      if (!item?.vin) continue;
      const vin = item.vin.toUpperCase();
      if (seen.has(vin)) continue;
      seen.add(vin);
      batch.push(toRaw(item));
    }
    results.push(...batch);
    if (batch.length > 0) onPartialResults?.(batch);
    log(`[MarketCheck] Fetched page ${page} (${results.length}/${total} listings)`);

    if (batch.length === 0) {
      // The API repeated itself; stop rather than loop.
      if (Number.isFinite(total) && start < total) throw stoppedShort("No new VINs");
      break;
    }
    start += rows.length;
    if (start < total) await d.sleep(1000);
  }

  log(`[MarketCheck] Done — ${results.length} listings`);
  return results;
}
