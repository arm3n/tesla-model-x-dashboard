import * as cheerio from "cheerio";
import { ScraperIncompleteError, type RawListing } from "./types.ts";
import { runScraperInNode } from "./run-in-node.ts";
import { MODEL_YEARS } from "./model-years.ts";
import { parseNumber } from "./parse-number.ts";

const BASE_URL = `https://www.truecar.com/used-cars-for-sale/listings/tesla/model-x/year-${MODEL_YEARS.min}-max-year-${MODEL_YEARS.max}/max-mileage-50000/`;

const FETCH_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Sec-Ch-Ua": '"Chromium";v="131", "Not_A Brand";v="24"',
  "Sec-Ch-Ua-Mobile": "?0",
  "Sec-Ch-Ua-Platform": '"Windows"',
};

const FETCH_TIMEOUT_MS = 20_000;

/**
 * Nationwide search: TrueCar has no "nationwide" setting, so the search uses a
 * 5,000-mile radius. The URL names no postal code; TrueCar picks one from where
 * the request comes from (92037 from the owner's PC; the server's area when
 * hosted). From anywhere in the US, 5,000 miles reaches every state. The
 * 2026-12-03 probe from the PC showed page 1's own search arguments read
 * `withinRadius: {distance: 5000, postalCode: "92037"}` with 189 cars (75 miles: 27).
 */
export const SEARCH_RADIUS_MILES = 5000;
/** Cars per page (the page's own search asks for `first: 30`). */
export const TRUECAR_PER_PAGE = 30;
/** Total cars the probe measured at 5,000 miles. */
export const TRUECAR_MEASURED_TOTAL = 189;
/** Worst case per page: one fetch at its timeout plus the longest pause. */
const PAGE_WORST_MS = FETCH_TIMEOUT_MS + 3_500;
const RUNNER_TIMEOUT_CAP_MS = 300_000;

/**
 * Page cap and runner timeout from a measured total: pages = ceil(total /
 * perPage) + 2, at most 50, and cut so that pages x (20 s fetch + 3.5 s pause)
 * fits in 300 s. A run that stops at the cap is reported incomplete.
 */
export function truecarLimits(total: number, perPage: number): { maxPages: number; runnerTimeoutMs: number } {
  const wanted = Math.min(Math.ceil(total / perPage) + 2, 50);
  const maxPages = Math.max(1, Math.min(wanted, Math.floor(RUNNER_TIMEOUT_CAP_MS / PAGE_WORST_MS)));
  return { maxPages, runnerTimeoutMs: Math.min(maxPages * PAGE_WORST_MS, RUNNER_TIMEOUT_CAP_MS) };
}
const LIMITS = truecarLimits(TRUECAR_MEASURED_TOTAL, TRUECAR_PER_PAGE);
export const TRUECAR_MAX_PAGES = LIMITS.maxPages;
export const TRUECAR_RUNNER_TIMEOUT_MS = LIMITS.runnerTimeoutMs;
/** The Node runner for TrueCar: no retry, so one run makes at most TRUECAR_MAX_PAGES requests. */
export const TRUECAR_RUNNER_OPTS = { retries: 0, timeoutMs: TRUECAR_RUNNER_TIMEOUT_MS };

/** Page n's URL: the radius setting on every page, `page` only after page 1. */
export function truecarPageUrl(page: number): string {
  const u = new URL(BASE_URL);
  u.searchParams.set("searchRadius", String(SEARCH_RADIUS_MILES));
  if (page > 1) u.searchParams.set("page", String(page));
  return u.toString();
}

/** Injectable for tests: no test ever reaches the real site. */
export interface TrueCarDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  /** Run the page loop in this process even under Bun (tests only). */
  inProcess: boolean;
}

const realDeps = (): TrueCarDeps => ({
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  inProcess: false,
});

/** The main search's own paging and request fields (null when absent). */
export interface TrueCarSearchInfo {
  hasNextPage: boolean | null;
  totalCount: number | null;
  radius: number | null;
  postalCode: string | null;
  /** Number of edges (results) the main search has on this page. */
  edgeCount: number | null;
}

const SEARCH_PREFIX = "marketplaceListingSearch(";

/**
 * Read the listings from the page's Apollo cache (`__NEXT_DATA__`).
 * Returns null when there is no usable Apollo data or it yields no listings
 * and has no main search with an `edges` array; the JSON-LD and DOM parsers
 * then run. A main search with `edges: []` means zero cars (no fallback).
 */
export function extractFromApollo(html: string): { listings: RawListing[]; search: TrueCarSearchInfo } | null {
  const $ = cheerio.load(html);
  const text = $("script#__NEXT_DATA__").first().text();
  if (!text) return null;
  let state: any;
  try {
    state = JSON.parse(text)?.props?.pageProps?.__APOLLO_STATE__;
  } catch {
    return null;
  }
  if (!state || typeof state !== "object") return null;

  const deref = (v: any): any =>
    v && typeof v === "object" && typeof v.__ref === "string" ? state[v.__ref] : v;

  // The main search: a non-sponsored marketplaceListingSearch(...) key,
  // preferring one that has an edges array.
  let main: any = null;
  let mainArgs: any = null;
  const rootQuery = state.ROOT_QUERY && typeof state.ROOT_QUERY === "object" ? state.ROOT_QUERY : {};
  for (const [key, value] of Object.entries<any>(rootQuery)) {
    if (!key.startsWith(SEARCH_PREFIX)) continue;
    let args: any = null;
    try { args = JSON.parse(key.slice(SEARCH_PREFIX.length, key.lastIndexOf(")"))); } catch { args = null; }
    if (args?.sponsored === true) continue;
    const hasEdges = Array.isArray(value?.edges);
    if (main === null || (hasEdges && !Array.isArray(main?.edges))) {
      main = value;
      mainArgs = args;
    }
  }

  const listings: RawListing[] = [];
  const add = (obj: any) => {
    const l = mapApolloListing(obj, deref);
    if (l) listings.push(l);
  };
  if (Array.isArray(main?.edges)) {
    for (const edge of main.edges) add(deref(edge?.node));
  } else {
    for (const [key, value] of Object.entries<any>(state)) {
      if (value?.__typename === "ConsumerSummaryListing" || key.startsWith("ConsumerSummaryListing:")) add(value);
    }
    if (listings.length === 0) return null;
  }

  const radius = mainArgs?.filters?.withinRadius?.distance;
  const postalCode = mainArgs?.filters?.withinRadius?.postalCode;
  const search: TrueCarSearchInfo = {
    hasNextPage: typeof main?.pageInfo?.hasNextPage === "boolean" ? main.pageInfo.hasNextPage : null,
    totalCount: typeof main?.totalCount === "number" ? main.totalCount : null,
    radius: typeof radius === "number" ? radius : null,
    postalCode: typeof postalCode === "string" && postalCode.trim() ? postalCode.trim() : null,
    edgeCount: Array.isArray(main?.edges) ? main.edges.length : null,
  };
  return { listings, search };
}

function mapApolloListing(obj: any, deref: (v: any) => any): RawListing | null {
  if (!obj || typeof obj !== "object") return null;
  const vehicle = deref(obj.vehicle) ?? {};
  const vin = String(vehicle.vin ?? "").toUpperCase();
  if (vin.length !== 17) return null;

  const dealer = deref(obj.dealership) ?? {};
  const geo = dealer.location?.geolocation ?? {};
  const city = typeof geo.city === "string" ? geo.city.trim() : "";
  const st = typeof geo.state === "string" ? geo.state.trim() : "";
  const dealerLocation = city && st ? `${city}, ${st}` : city || st;

  let imageUrl: string | null = null;
  const galleryKey = Object.keys(obj).find((k) => k.startsWith("galleryImages") && Array.isArray(obj[k]?.edges));
  const edges = galleryKey ? obj[galleryKey]?.edges : null;
  if (Array.isArray(edges)) {
    for (const e of edges) {
      const u = deref(e?.node)?.url;
      if (typeof u === "string" && u) { imageUrl = u; break; }
    }
  }

  const history = deref(obj.conditionHistory) ?? {};
  const titleStatus = history.isCleanTitle === true ? "clean" : history.isCleanTitle === false ? "branded" : null;
  const accidents = history.accidentCount;
  const accidentHistory: RawListing["accidentHistory"] =
    accidents === 0 ? "clean" : typeof accidents === "number" && accidents > 0 ? "accident" : "unknown";

  return {
    vin,
    source: "truecar",
    url: `https://www.truecar.com/used-cars-for-sale/listing/${vin}/`,
    price: parseNumber(obj.pricing?.listPrice),
    mileage: parseNumber(vehicle.mileage),
    year: parseNumber(vehicle.year),
    trim: String(deref(vehicle.style)?.trimName ?? ""),
    exteriorColor: String(vehicle.exteriorColor ?? ""),
    interiorColor: String(vehicle.interiorColor ?? ""),
    seatCount: null,
    dealerName: String(dealer.name ?? ""),
    dealerLocation,
    imageUrl,
    listedDate: null,
    titleStatus,
    accidentHistory,
  };
}

/** The one-per-run search line, or null when every field is missing. */
export function searchLine(s: TrueCarSearchInfo): string | null {
  const params = [
    s.radius != null ? `radius ${s.radius} mi` : null,
    s.postalCode != null ? `postal code ${s.postalCode}` : null,
  ].filter(Boolean).join(", ");
  const counts = [
    s.totalCount != null ? `${s.totalCount} total search results` : null,
    s.edgeCount != null ? `${s.edgeCount} on this page` : null,
  ].filter(Boolean).join(", ");
  const groups = [params, counts].filter(Boolean);
  return groups.length ? `[TrueCar] Search parameters: ${groups.join("; ")}` : null;
}

export function extractFromHtml(html: string): RawListing[] {
  const $ = cheerio.load(html);
  const listings: RawListing[] = [];

  // Try JSON-LD structured data first
  // TrueCar nests listings under a parent Vehicle with a `vehicles` array
  $('script[type="application/ld+json"]').each((_i, el) => {
    try {
      const json = JSON.parse($(el).text());
      // Collect all Vehicle objects, including nested vehicles[]
      const candidates: any[] = [];
      const roots = Array.isArray(json) ? json : json["@graph"] ?? [json];
      for (const item of roots) {
        // Today's shape: CollectionPage -> mainEntity (ItemList) -> itemListElement[].item
        if (item?.["@type"] === "CollectionPage" && Array.isArray(item.mainEntity?.itemListElement)) {
          for (const el of item.mainEntity.itemListElement) {
            const v = el?.item;
            if (v?.["@type"] === "Vehicle" || v?.["@type"] === "Car") candidates.push(v);
          }
          continue;
        }
        if (item["@type"] === "Vehicle" || item["@type"] === "Car") {
          if (Array.isArray(item.vehicles)) {
            candidates.push(...item.vehicles);
          } else {
            candidates.push(item);
          }
        }
      }

      for (const item of candidates) {
        // TrueCar uses lowercase "vehicleidentificationnumber"
        const vin = (
          item.vehicleIdentificationNumber ??
          item.vehicleidentificationnumber ??
          item.offers?.sku ??
          ""
        ).toUpperCase();
        if (!vin || vin.length !== 17) continue;

        const offerUrl = item.offers?.url ?? "";
        const url = offerUrl.startsWith("http")
          ? offerUrl
          : offerUrl
            ? `https://www.truecar.com${offerUrl}`
            : `https://www.truecar.com/used-cars-for-sale/listing/${vin}/`;

        // The seller is a plain string (the dealer name) or an object with
        // name and address; the address is read only from an object seller.
        const seller = item.offers?.seller;
        const sellerObj = seller && typeof seller === "object" ? seller : null;
        // Address may be a string ("1717 Auto Park Way, City, ST 12345") or object
        let dealerLocation = "";
        const addr = sellerObj?.address;
        if (typeof addr === "string") {
          const locMatch = addr.match(/,\s*([A-Za-z\s]+),\s*([A-Z]{2})\b/);
          dealerLocation = locMatch ? `${locMatch[1]!.trim()}, ${locMatch[2]}` : "";
        } else if (addr?.addressLocality) {
          dealerLocation = `${addr.addressLocality}, ${addr.addressRegion ?? ""}`;
        }

        listings.push({
          vin,
          source: "truecar",
          url,
          price: parseNumber(item.offers?.price),
          mileage: parseNumber(item.mileageFromOdometer?.value),
          year: parseInt(item.releaseDate ?? item.vehicleModelDate ?? "0", 10) || 0,
          trim: item.trim ?? item.vehicleConfiguration ?? "",
          exteriorColor: item.color ?? "",
          interiorColor: item.vehicleInteriorColor ?? "",
          seatCount: null,
          dealerName: typeof seller === "string" ? seller : sellerObj?.name ?? "",
          dealerLocation,
          imageUrl: item.image ?? null,
          listedDate: null,
        });
      }
    } catch { /* not valid JSON-LD */ }
  });

  // Fallback: parse listing cards from DOM
  if (listings.length === 0) {
    $('[data-test="usedListing"], [data-test="vehicleCard"], .listing-card, [data-qa="used-listing"]').each((_i, el) => {
      const card = $(el);

      // Extract VIN from listing URL (TrueCar embeds VIN in /listing/{VIN}/ path)
      let vin = (card.attr("data-vin") ?? "").toUpperCase();
      if (!vin || vin.length !== 17) {
        vin = card.find('[data-test="vin"], [data-qa="vin"]').text().trim().toUpperCase();
      }
      const listingLink = card.find('a[href*="/listing/"]').first();
      const href = listingLink.attr("href") ?? card.find("a").first().attr("href") ?? "";
      if ((!vin || vin.length !== 17) && href) {
        const vinMatch = href.match(/\/listing\/([A-HJ-NPR-Z0-9]{17})\//i);
        if (vinMatch) vin = vinMatch[1]!.toUpperCase();
      }
      if (!vin || vin.length !== 17) return;

      const cardUrl = href.startsWith("http") ? href : `https://www.truecar.com${href}`;

      const priceText = card.find('[data-test="vehicleCardPricingPrice"], [data-test="vehicleCardPricingBlockPrice"], [data-qa="price"]').text();
      const price = parseNumber(priceText);

      const cardText = card.text();
      const mileageMatch = cardText.match(/([\d,]+)\s*mi(?:\s|·)/);
      const mileage = parseNumber(mileageMatch?.[1]);

      const title = card.find('[data-test="vehicleCardInfo"], [data-test="vehicleCardTrim"], h2, h3').text().trim();
      const yearMatch = title.match(/(\d{4})/);
      const year = yearMatch ? parseInt(yearMatch[1]!, 10) : 0;
      // Trim is between the title and mileage info (e.g. "75D", "Long Range Plus")
      const trimMatch = cardText.match(/Model\s*X\s*\n?\s*([^\n·]+?)(?:Used|New|\d[\d,]*\s*mi)/i);
      const trim = trimMatch?.[1]?.trim() ?? "";

      const extColor = card.find('[data-test="vehicleCardColor"], [data-qa="exteriorColor"]').text().trim();
      // Dealer and location are in format "DealerName - City, ST"
      const dealerMatch = cardText.match(/([A-Z][A-Za-z\s&'.]+(?:Motors|Auto|Cars|Group|Inc|LLC|Dealership|Motorsport|Gallery)[A-Za-z\s&'.]*)\s*[-–]\s*([A-Za-z\s]+,\s*[A-Z]{2})/i)
        ?? cardText.match(/([A-Z][^\n]{3,40})\s*[-–]\s*([A-Za-z\s]+,\s*[A-Z]{2})/i);
      const dealer = dealerMatch?.[1]?.trim() ?? "";
      const location = dealerMatch?.[2]?.trim() ?? "";

      const imgEl = card.find("img").first();
      const imageUrl = imgEl.attr("src") || imgEl.attr("data-src") || null;

      listings.push({
        vin,
        source: "truecar",
        url: cardUrl,
        price,
        mileage,
        year,
        trim,
        exteriorColor: extColor,
        interiorColor: "",
        seatCount: null,
        dealerName: dealer,
        dealerLocation: location,
        imageUrl,
        listedDate: null,
      });
    });
  }

  return listings;
}

/**
 * Page through TrueCar's search results.
 *
 * - Each page's new listings stream through onPartialResults first.
 * - A non-OK page or a fetch error throws, after the earlier pages were
 *   streamed (previously it stopped and reported success).
 * - Stopping at the page cap while pages still bring new cars throws
 *   ScraperIncompleteError.
 * - Apollo paging: a page that says hasNextPage false ends the loop; a page
 *   with no listings or no new VINs after the previous page said more were
 *   left throws ScraperIncompleteError. Pages without Apollo data keep the
 *   rules above.
 */
export async function scrapeTrueCar(
  onProgress?: (msg: string) => void,
  onPartialResults?: (batch: RawListing[]) => void,
  deps: Partial<TrueCarDeps> = {},
): Promise<RawListing[]> {
  const d = { ...realDeps(), ...deps };
  // Bun's TLS fingerprint gets blocked by TrueCar — delegate to Node.js
  if (typeof globalThis.Bun !== "undefined" && !d.inProcess) {
    return runScraperInNode("truecar", onPartialResults, TRUECAR_RUNNER_OPTS, onProgress);
  }
  const log = (msg: string) => {
    console.log(msg);
    onProgress?.(msg);
  };

  const results: RawListing[] = [];
  const seenVins = new Set<string>();
  const maxPages = TRUECAR_MAX_PAGES;
  // Did the previous page's Apollo data say more pages were left? (null: no Apollo data)
  let prevSaidMore: boolean | null = null;
  let lastTotal: number | null = null;
  const incomplete = (pg: number) =>
    new ScraperIncompleteError(
      `TrueCar page ${pg} brought no new cars after page ${pg - 1} said more were left: ${results.length} of ${lastTotal ?? "?"} listings`,
    );

  for (let pg = 1; pg <= maxPages; pg++) {
    const url = truecarPageUrl(pg);

    let res: Response;
    try {
      res = await d.fetch(url, { headers: FETCH_HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch (err) {
      throw new Error(`[TrueCar] Fetch failed on page ${pg} after ${results.length} listings: ${String(err).slice(0, 200)}`);
    }
    if (!res.ok) {
      throw new Error(`[TrueCar] Page ${pg} returned ${res.status} after ${results.length} listings`);
    }

    const html = await res.text();
    const apollo = extractFromApollo(html);
    const pageListings = apollo ? apollo.listings : extractFromHtml(html);
    if (pg === 1 && apollo) {
      const line = searchLine(apollo.search);
      if (line) log(line);
    }

    if (pageListings.length === 0) {
      if (prevSaidMore === true) throw incomplete(pg);
      log(`[TrueCar] No listings on page ${pg}, stopping`);
      break;
    }

    // Deduplicate: stop if page returns only already-seen VINs
    const batch: RawListing[] = [];
    for (const listing of pageListings) {
      if (!seenVins.has(listing.vin)) {
        seenVins.add(listing.vin);
        batch.push(listing);
      }
    }
    results.push(...batch);
    if (batch.length > 0) onPartialResults?.(batch);

    log(`[TrueCar] Page ${pg}: ${batch.length} new / ${pageListings.length} total (${results.length} collected)`);

    if (batch.length === 0) {
      if (prevSaidMore === true) throw incomplete(pg);
      log(`[TrueCar] No new listings on page ${pg}, stopping`);
      break;
    }
    if (apollo?.search.hasNextPage === false) {
      log(`[TrueCar] Page ${pg} says no more pages, stopping`);
      break;
    }
    if (pg === maxPages) {
      throw new ScraperIncompleteError(
        `[TrueCar] Stopped at the ${maxPages}-page cap with ${results.length} listings and pages left`,
      );
    }

    prevSaidMore = apollo ? apollo.search.hasNextPage : null;
    // The total quoted by a later incomplete error is the one from a page that brought cars.
    if (apollo?.search.totalCount != null) lastTotal = apollo.search.totalCount;
    await d.sleep(2000 + Math.random() * 1500);
  }

  if (results.length === 0) {
    log("[TrueCar] 0 listings found");
  } else {
    log(`[TrueCar] Done — ${results.length} listings`);
  }
  return results;
}
