import { ScraperIncompleteError, type RawListing } from "./types.ts";
import { MODEL_YEARS, MODEL_YEAR_LIST } from "./model-years.ts";
import { getYearFromVin } from "../vin/hw4-check.ts";

const TOKEN_URL = "https://api.ebay.com/identity/v1/oauth2/token";
const SEARCH_URL =
  "https://api.ebay.com/buy/browse/v1/item_summary/search";
const ITEM_URL = "https://api.ebay.com/buy/browse/v1/item";
const FETCH_TIMEOUT_MS = 30_000;

/** Injectable for tests: no test ever reaches the real API. */
export interface EbayDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  clientId: string | undefined;
  clientSecret: string | undefined;
}

const realDeps = (): EbayDeps => ({
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  clientId: process.env.EBAY_CLIENT_ID,
  clientSecret: process.env.EBAY_CLIENT_SECRET,
});

/** Token cache, keyed by client id so a different account never reuses it. */
let cachedToken: { clientId: string; token: string; expiresAt: number } | null = null;

async function getAppToken(d: EbayDeps): Promise<string> {
  const clientId = d.clientId!;
  if (cachedToken && cachedToken.clientId === clientId && Date.now() < cachedToken.expiresAt) {
    return cachedToken.token;
  }

  const credentials = Buffer.from(`${clientId}:${d.clientSecret}`).toString(
    "base64"
  );

  const res = await d.fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${credentials}`,
    },
    body: "grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`[eBay] OAuth failed (${res.status}): ${text}`);
  }

  const data = (await res.json()) as {
    access_token: string;
    expires_in: number;
  };

  cachedToken = {
    clientId,
    token: data.access_token,
    // Refresh 5 min early to avoid edge cases
    expiresAt: Date.now() + (data.expires_in - 300) * 1000,
  };

  return cachedToken.token;
}

interface EbaySearchItem {
  itemId: string;
  title: string;
  price?: { value: string; currency: string };
  condition?: string;
  image?: { imageUrl: string };
  itemLocation?: { city?: string; stateOrProvince?: string; postalCode?: string };
  seller?: { username?: string; feedbackPercentage?: string };
  itemWebUrl?: string;
  itemCreationDate?: string;
}

interface EbaySearchResponse {
  total: number;
  offset: number;
  limit: number;
  itemSummaries?: EbaySearchItem[];
  next?: string;
  warnings?: { message: string }[];
}

interface EbayAspect {
  name: string;
  value: string;
}

interface EbayItemDetail {
  localizedAspects?: EbayAspect[];
}

function getAspect(aspects: EbayAspect[], ...names: string[]): string {
  for (const name of names) {
    const found = aspects.find(
      (a) => a.name.toLowerCase().includes(name.toLowerCase())
    );
    if (found?.value) return found.value;
  }
  return "";
}

/**
 * Search eBay Motors, then fetch each item's details for the VIN.
 *
 * - Missing credentials or an OAuth failure throws.
 * - Each search page's items get their details and are streamed before the
 *   next search request. A search-page error (HTTP, network, bad JSON) stops
 *   the search, then the run throws; earlier pages' cars are already saved.
 * - Reaching the page cap with more items left throws ScraperIncompleteError
 *   (after any search or detail error, which take precedence).
 * - Each detail batch is streamed through onPartialResults. Failed detail
 *   requests are counted, and the run throws after the last batch if any
 *   failed, so the log says error instead of a quiet success.
 * - A car whose VIN year is before MODEL_YEARS.min, or not decodable (a Tesla
 *   VIN from 2021 or earlier, or a placeholder VIN such as all zeros), is
 *   skipped: eBay's Year filter uses the
 *   seller-entered year, which is often wrong. A skipped car is neither a
 *   result nor a failure; a run where every car is skipped returns [].
 */
export async function scrapeEbayMotors(
  onProgress?: (msg: string) => void,
  onPartialResults?: (batch: RawListing[]) => void,
  deps: Partial<EbayDeps> = {},
): Promise<RawListing[]> {
  const d = { ...realDeps(), ...deps };
  const log = (msg: string) => {
    console.log(msg);
    onProgress?.(msg);
  };
  if (!d.clientId || !d.clientSecret) {
    throw new Error("[eBay] EBAY_CLIENT_ID and EBAY_CLIENT_SECRET must be set");
  }

  log("[eBay] Starting Browse API fetch...");

  const token = await getAppToken(d);

  const headers = {
    Authorization: `Bearer ${token}`,
    "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
    Accept: "application/json",
  };

  // Search for used Tesla Model X (MODEL_YEARS) in category 6001 (Cars & Trucks).
  // Each search page's items get their details (and are streamed) before the
  // next search request, so a later request that fails or stalls past the
  // refresh timeout never holds back cars from earlier pages.
  const results: RawListing[] = [];
  let searchCount = 0;
  let detailFailures = 0;
  let oldSkipped = 0; // whole run, not per page
  let searchError: string | null = null;
  let hitCap = false;
  let reportedTotal = 0;
  let offset = 0;
  const limit = 200;
  const maxPages = 10;
  const batchSize = 10;

  const fetchDetails = async (items: EbaySearchItem[]) => {
    for (let i = 0; i < items.length; i += batchSize) {
      const batch = items.slice(i, i + batchSize);

      const details = await Promise.all(
        batch.map(async (item) => {
          try {
            const res = await d.fetch(`${ITEM_URL}/${item.itemId}`, {
              headers,
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
            if (!res.ok) return { item, aspects: [] as EbayAspect[], failed: true };
            const body = (await res.json()) as unknown;
            // A body that is not an object, or aspects that are not a list,
            // is a failed detail request, not a car without a VIN.
            if (!body || typeof body !== "object" || Array.isArray(body)) {
              return { item, aspects: [] as EbayAspect[], failed: true };
            }
            const aspects = (body as EbayItemDetail).localizedAspects;
            if (aspects !== undefined && !Array.isArray(aspects)) {
              return { item, aspects: [] as EbayAspect[], failed: true };
            }
            // A malformed aspect would throw later, outside this try, and
            // drop the rest of the batch; count it as this item's failure.
            const badAspect = (a: unknown) =>
              !a || typeof a !== "object" || typeof (a as EbayAspect).name !== "string" ||
              ((a as EbayAspect).value !== undefined && typeof (a as EbayAspect).value !== "string");
            if (aspects?.some(badAspect)) {
              return { item, aspects: [] as EbayAspect[], failed: true };
            }
            return { item, aspects: aspects ?? [], failed: false };
          } catch {
            return { item, aspects: [] as EbayAspect[], failed: true };
          }
        })
      );

      const pageResults: RawListing[] = [];
      for (const { item, aspects, failed } of details) {
        if (failed) {
          detailFailures++;
          continue;
        }
        const vin = getAspect(aspects, "VIN").toUpperCase();
        if (!vin || vin.length !== 17) continue;
        // The VIN decides the year, not the seller's Year aspect or the title.
        const vinYear = getYearFromVin(vin);
        if (vinYear === null || vinYear < MODEL_YEARS.min) {
          oldSkipped++;
          continue;
        }

        const mileageStr = getAspect(aspects, "Mileage");
        const mileage = parseInt(mileageStr.replace(/[^0-9]/g, ""), 10) || 0;

        const year =
          parseInt(getAspect(aspects, "Year"), 10) ||
          parseInt(item.title.match(/\b(20\d{2})\b/)?.[1] ?? "", 10) ||
          0;

        const loc = item.itemLocation;
        const dealerLocation =
          loc?.city && loc?.stateOrProvince
            ? `${loc.city}, ${loc.stateOrProvince}`
            : loc?.city || "";

        pageResults.push({
          vin,
          source: "ebay",
          url: item.itemWebUrl ?? "",
          price: Math.round(parseFloat(item.price?.value ?? "0")) || 0,
          mileage,
          year,
          trim: getAspect(aspects, "Trim"),
          exteriorColor: getAspect(aspects, "Exterior Color"),
          interiorColor: getAspect(aspects, "Interior Color"),
          seatCount: null,
          dealerName: item.seller?.username ?? "",
          dealerLocation,
          imageUrl: item.image?.imageUrl ?? null,
          listedDate: item.itemCreationDate ?? null,
        });
      }
      results.push(...pageResults);
      if (pageResults.length > 0) onPartialResults?.(pageResults);

      if (i + batchSize < items.length) {
        await d.sleep(100);
      }
    }
  };

  for (let pg = 0; pg < maxPages; pg++) {
    const params = new URLSearchParams({
      q: "Tesla Model X",
      category_ids: "6001",
      filter: "conditions:{USED},buyingOptions:{FIXED_PRICE|AUCTION}",
      aspect_filter: `categoryId:6001,Year:{${MODEL_YEAR_LIST.join("|")}}`,
      sort: "price",
      limit: String(limit),
      offset: String(offset),
    });

    // A network error, bad JSON or a malformed body stops the search the same
    // way an HTTP error does: earlier pages are kept, then the run throws.
    let data: EbaySearchResponse;
    try {
      const res = await d.fetch(`${SEARCH_URL}?${params}`, {
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(`Search API error ${res.status} on page ${pg + 1}: ${text}`);
      }
      const body = (await res.json()) as unknown;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error(`Search page ${pg + 1} returned a non-object body`);
      }
      data = body as EbaySearchResponse;
      if (data.itemSummaries !== undefined && !Array.isArray(data.itemSummaries)) {
        throw new Error(`Search page ${pg + 1} returned itemSummaries that is not a list`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      searchError = msg.startsWith("Search ") ? msg : `Search request failed on page ${pg + 1}: ${msg}`;
      log(`[eBay] ${searchError}`);
      break;
    }

    const items = data.itemSummaries ?? [];
    if (items.length === 0) break;

    searchCount += items.length;
    reportedTotal = data.total;
    log(`[eBay] Search page ${pg + 1}: ${items.length} items (total: ${searchCount}/${data.total})`);
    await fetchDetails(items);
    log(`[eBay] Details: ${searchCount} fetched, ${results.length} kept`);
    if (oldSkipped > 0) {
      log(`[eBay] Skipped ${oldSkipped} listings with a VIN year before ${MODEL_YEARS.min} or not decodable`);
    }

    if (!data.next || searchCount >= data.total) break;
    if (pg === maxPages - 1) {
      hitCap = true;
      break;
    }
    offset += limit;
    await d.sleep(200);
  }

  if (searchCount === 0 && !searchError) {
    log("[eBay] 0 search results");
    return [];
  }

  if (searchError) {
    throw new Error(`[eBay] ${searchError} (kept ${results.length} listings from earlier pages)`);
  }
  if (detailFailures > 0) {
    throw new Error(
      `[eBay] ${detailFailures} of ${searchCount} detail requests failed (kept ${results.length} listings)`,
    );
  }
  if (hitCap) {
    throw new ScraperIncompleteError(
      `[eBay] Stopped at the ${maxPages}-page cap with ${searchCount} of ${reportedTotal} search items (kept ${results.length} listings)`,
    );
  }

  log(`[eBay] Done — ${results.length} listings kept`);
  return results;
}
