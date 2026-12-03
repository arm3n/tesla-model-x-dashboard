// Phase 4e/4g-T TrueCar page-loop and extractor tests (in-process path). Fake site only; temp DBs; no network.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb, getScraperLogs } from "../src/db.ts";
import { refresh, type ScraperDef } from "../scripts/refresh.ts";
import {
  scrapeTrueCar, extractFromApollo, extractFromHtml, searchLine, type TrueCarDeps,
  truecarPageUrl, truecarLimits, TRUECAR_MAX_PAGES, TRUECAR_RUNNER_TIMEOUT_MS, TRUECAR_RUNNER_OPTS, SEARCH_RADIUS_MILES,
} from "../src/scraper/truecar.ts";
import { SCRAPERS } from "../scripts/refresh.ts";
import { ScraperIncompleteError } from "../src/scraper/types.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-truecar-"));
let dbCounter = 0;

beforeEach(() => {
  closeDb();
  process.env.DASHBOARD_DB = join(TMP, `t${++dbCounter}.db`);
  getDb();
});

afterAll(() => {
  closeDb();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {} // Windows may still hold the WAL file
});

const vinAt = (i: number) => `7SAXCBE60PF${String(i).padStart(6, "0")}`;

/** A search page with JSON-LD for cars [from, from + n). */
function pageHtml(from: number, n: number): string {
  const vehicles = Array.from({ length: n }, (_, k) => ({
    vehicleIdentificationNumber: vinAt(from + k),
    offers: { price: "70000", url: `/used-cars-for-sale/listing/${vinAt(from + k)}/` },
    mileageFromOdometer: { value: "1000" },
    releaseDate: "2023",
    trim: "Plaid",
  }));
  const ld = JSON.stringify({ "@type": "Vehicle", vehicles });
  return `<html><head><script type="application/ld+json">${ld}</script></head><body></body></html>`;
}

/** Fake TrueCar: `pages[i]` cars on page i+1; `onPage(page)` can override a page. */
function fakeSite(pages: number[], onPage?: (page: number) => Response | null) {
  let calls = 0;
  const fetch: TrueCarDeps["fetch"] = async (url) => {
    calls++;
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    const override = onPage?.(page);
    if (override) return override;
    const from = pages.slice(0, page - 1).reduce((a, b) => a + b, 0);
    return new Response(pageHtml(from, pages[page - 1] ?? 0), { status: 200 });
  };
  return { get calls() { return calls; }, deps: { fetch, sleep: async () => {}, inProcess: true } as TrueCarDeps };
}

describe("scrapeTrueCar page loop", () => {
  test("healthy run: pages until an empty page, every page streamed", async () => {
    const site = fakeSite([30, 30, 5]);
    const streamed: string[] = [];
    const r = await scrapeTrueCar(undefined, (b) => streamed.push(...b.map((x) => x.vin)), site.deps);
    expect(r.length).toBe(65);
    expect(streamed.length).toBe(65);
    expect(site.calls).toBe(4);
  });

  test("a non-OK page 2 throws after page 1 was streamed", async () => {
    const site = fakeSite([30, 30], (p) => (p === 2 ? new Response("blocked", { status: 403 }) : null));
    const streamed: string[] = [];
    const err = await scrapeTrueCar(undefined, (b) => streamed.push(...b.map((x) => x.vin)), site.deps).catch((e) => e);
    expect(String(err)).toContain("Page 2 returned 403");
    expect(streamed.length).toBe(30);
  });

  test("a fetch error throws", async () => {
    const site = fakeSite([30], () => { throw new Error("socket hang up"); });
    await expect(scrapeTrueCar(undefined, undefined, site.deps)).rejects.toThrow(/Fetch failed on page 1/);
  });

  test("the page cap with new cars on the last page throws ScraperIncompleteError", async () => {
    const site = fakeSite(Array(25).fill(5));
    const err = await scrapeTrueCar(undefined, undefined, site.deps).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(site.calls).toBe(TRUECAR_MAX_PAGES);
  });

  test("every page request carries the 5,000-mile radius", async () => {
    const urls: string[] = [];
    const site = fakeSite([30, 30, 5]);
    const deps = { ...site.deps, fetch: async (u: string, i?: RequestInit) => { urls.push(u); return site.deps.fetch(u, i); } };
    await scrapeTrueCar(undefined, undefined, deps);
    expect(urls.length).toBe(4);
    for (const u of urls) expect(new URL(u).searchParams.get("searchRadius")).toBe("5000");
    expect(urls.map((u) => new URL(u).searchParams.get("page"))).toEqual([null, "2", "3", "4"]);
  });
});

describe("TrueCar nationwide search and limits", () => {
  test("page URLs keep the radius, add page after page 1, and have one '?'", () => {
    expect(SEARCH_RADIUS_MILES).toBe(5000);
    const p1 = truecarPageUrl(1);
    expect(p1.endsWith("/max-mileage-50000/?searchRadius=5000")).toBe(true);
    for (const n of [2, 3]) {
      const u = truecarPageUrl(n);
      expect(u.split("?").length).toBe(2);
      expect(new URL(u).searchParams.get("searchRadius")).toBe("5000");
      expect(new URL(u).searchParams.get("page")).toBe(String(n));
    }
  });

  test("limits: pages = ceil(total / 30) + 2; timeout = pages x 23.5 s; refresh ceiling = timeout + 15 s", () => {
    expect(TRUECAR_MAX_PAGES).toBe(9); // ceil(189 / 30) + 2
    expect(TRUECAR_RUNNER_TIMEOUT_MS).toBe(9 * 23_500);
    expect(SCRAPERS.find((s) => s.key === "truecar")!.timeout).toBe(9 * 23_500 + 15_000);
    expect(truecarLimits(30, 30)).toEqual({ maxPages: 3, runnerTimeoutMs: 3 * 23_500 });
  });

  test("a total too large for 300 s is cut to the pages that fit", () => {
    const big = truecarLimits(5000, 30); // wants 50 pages
    expect(big.maxPages).toBe(12); // floor(300 / 23.5)
    expect(big.runnerTimeoutMs).toBe(12 * 23_500);
    expect(big.runnerTimeoutMs).toBeLessThanOrEqual(300_000);
  });

  test("TrueCar runs in Node with no retry", () => {
    expect(TRUECAR_RUNNER_OPTS).toEqual({ retries: 0, timeoutMs: TRUECAR_RUNNER_TIMEOUT_MS });
  });
});

// ---- Phase 4g-T: Apollo extractor, CollectionPage JSON-LD, Apollo paging, search line ----

const GALLERY_KEY = 'galleryImages({"galleryImagesCount":1})';
const DEALERS: Record<string, any> = {
  "ListingDealership:d1": { __typename: "ListingDealership", name: "Nissan of Orange", location: { geolocation: { city: "Orange", state: "CA", postalCode: "92868" } } },
  "ListingDealership:d2": { __typename: "ListingDealership", name: "CarMax Rivergate", location: { geolocation: { city: "Madison", state: "TN", postalCode: "37115" } } },
};

/** A ConsumerSummaryListing shaped like the saved page's (galleryImages key carries its argument). */
function carObj(i: number, o: { dealer?: string; clean?: boolean | null; accidents?: number | null } = {}) {
  const history: any = { ownerCount: 1 };
  if (o.clean !== null) history.isCleanTitle = o.clean ?? true;
  if (o.accidents !== null) history.accidentCount = o.accidents ?? 0;
  return {
    __typename: "ConsumerSummaryListing",
    [GALLERY_KEY]: { edges: [{ node: { url: `https://listings-prod.tcimg.net/listings/${i}/001.jpg` } }] },
    pricing: { listPrice: 60000 + i },
    dealership: { __ref: o.dealer ?? "ListingDealership:d1" },
    vehicle: { vin: vinAt(i).toLowerCase(), year: 2023, mileage: 1000 + i, exteriorColor: "White", interiorColor: "Beige", style: { trimName: "Plaid" } },
    conditionHistory: history,
  };
}

interface ApolloOpts {
  ids: number[];
  /** null: no edges array on the main search; undefined: edges = ids */
  edges?: number[] | null;
  noSearch?: boolean;
  sponsored?: number[];
  hasNextPage?: boolean;
  totalCount?: number;
  radius?: number | null;
  postalCode?: string | null;
  distances?: Record<number, number>;
  cars?: Record<number, any>;
  jsonLd?: string;
}

/** A search page whose __NEXT_DATA__ holds an Apollo cache like the saved page's. */
function apolloHtml(o: ApolloOpts): string {
  const state: any = { ...DEALERS, ROOT_QUERY: { __typename: "Query" } };
  for (const i of [...o.ids, ...(o.sponsored ?? [])]) state[`ConsumerSummaryListing:${i}`] = o.cars?.[i] ?? carObj(i);
  const withinRadius: any = {};
  if (o.radius !== null) withinRadius.distance = o.radius ?? 75;
  if (o.postalCode !== null) withinRadius.postalCode = o.postalCode ?? "92037";
  const args = { dealType: "PURCHASE", filters: { fallbackStrategy: "SIMPLE", withinRadius }, first: 30, offset: 0, sort: "BEST_MATCH" };
  const edge = (i: number) => ({ distance: o.distances?.[i] ?? 10.5, node: { __ref: `ConsumerSummaryListing:${i}` } });
  // The sponsored search comes first, so only its sponsored flag keeps it out.
  if (o.sponsored) {
    const sArgs = { dealType: "PURCHASE", filters: {}, first: 3, offset: 0, sponsored: true };
    state.ROOT_QUERY[`marketplaceListingSearch(${JSON.stringify(sArgs)})`] = { totalCount: o.sponsored.length, pageInfo: { hasNextPage: false }, edges: o.sponsored.map(edge) };
  }
  if (!o.noSearch) {
    const main: any = { pageInfo: { hasNextPage: o.hasNextPage ?? false, endCursor: "c" } };
    if (o.totalCount !== undefined) main.totalCount = o.totalCount;
    if (o.edges !== null) main.edges = (o.edges ?? o.ids).map(edge);
    state.ROOT_QUERY[`marketplaceListingSearch(${JSON.stringify(args)})`] = main;
  }
  const next = JSON.stringify({ props: { pageProps: { __APOLLO_STATE__: state } } });
  const ld = o.jsonLd ? `<script type="application/ld+json">${o.jsonLd}</script>` : "";
  return `<html><head>${ld}</head><body><script id="__NEXT_DATA__" type="application/json">${next}</script></body></html>`;
}

/** Fake site serving fixed HTML per page; pages past the list are empty HTML. */
function htmlSite(pages: string[]) {
  let calls = 0;
  const fetch: TrueCarDeps["fetch"] = async (url) => {
    calls++;
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    return new Response(pages[page - 1] ?? "<html><body></body></html>", { status: 200 });
  };
  return { get calls() { return calls; }, deps: { fetch, sleep: async () => {}, inProcess: true } as TrueCarDeps };
}

const run = async (pages: string[]) => {
  const site = htmlSite(pages);
  const progress: string[] = [];
  const streamed: string[] = [];
  let error: unknown = null;
  let cars: Awaited<ReturnType<typeof scrapeTrueCar>> = [];
  try {
    cars = await scrapeTrueCar((m) => progress.push(m), (b) => streamed.push(...b.map((x) => x.vin)), site.deps);
  } catch (e) { error = e; }
  return { cars, error, progress, streamed, calls: site.calls };
};

/** CollectionPage JSON-LD; items copied from the saved page (string sellers). */
const COLLECTION_LD = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    { "@type": "Vehicle", name: "Tesla Model X" },
    { "@type": "CollectionPage", "@context": "https://schema.org", mainEntity: { "@type": "ItemList", itemListElement: [
      { "@type": "ListItem", position: 1, item: { "@context": "https://schema.org", "@type": "Vehicle", name: "2023 Tesla Model X Plaid", model: "Model X", vehicleConfiguration: "Plaid", vehicleModelDate: "2023", image: "https://listings-prod.tcimg.net/listings/477122/17/38/7SAXCBE68PF373817/001_2026100808.jpg", mileageFromOdometer: { "@type": "QuantitativeValue", value: 36433 }, vehicleInteriorColor: "Black", color: "Gray", offers: { "@type": "Offer", price: "68488.00", priceCurrency: "USD", sku: "7SAXCBE68PF373817", url: "https://www.truecar.com/used-cars-for-sale/listing/7SAXCBE68PF373817/", seller: "Mercedes-Benz of Laguna Niguel - Murgado" }, vehicleIdentificationNumber: "7SAXCBE68PF373817", itemCondition: "UsedCondition" } },
      { "@type": "ListItem", position: 2, item: { "@context": "https://schema.org", "@type": "Vehicle", name: "2024 Tesla Model X Long Range", model: "Model X", vehicleConfiguration: "Long Range", vehicleModelDate: "2024", image: "https://listings-prod.tcimg.net/listings/5930/77/78/7SAXCDE5XRF437877/001_2026112709.jpg", mileageFromOdometer: { "@type": "QuantitativeValue", value: 75889 }, vehicleInteriorColor: "Black", color: "Black", offers: { "@type": "Offer", price: "59235.00", priceCurrency: "USD", sku: "7SAXCDE5XRF437877", url: "https://www.truecar.com/used-cars-for-sale/listing/7SAXCDE5XRF437877/", seller: "Courtesy Chevrolet Center" }, vehicleIdentificationNumber: "7SAXCDE5XRF437877", itemCondition: "UsedCondition" } },
    ] } },
    { "@type": "BreadcrumbList", itemListElement: [] },
  ],
});
const ldPage = (ld: string) => `<html><head><script type="application/ld+json">${ld}</script></head><body></body></html>`;

describe("TrueCar Apollo extractor", () => {
  test("main search edges in order: sponsored-only listing left out, distant car kept, fields exact", async () => {
    const html = apolloHtml({
      ids: [1, 2, 3], sponsored: [9], totalCount: 3, distances: { 2: 1747.98 },
      cars: { 2: carObj(2, { dealer: "ListingDealership:d2" }) },
    });
    const r = await run([html]);
    expect(r.error).toBeNull();
    expect(r.cars.map((c) => c.vin)).toEqual([vinAt(1), vinAt(2), vinAt(3)]);
    expect(r.cars[0]).toEqual({
      vin: vinAt(1), source: "truecar", url: `https://www.truecar.com/used-cars-for-sale/listing/${vinAt(1)}/`,
      price: 60001, mileage: 1001, year: 2023, trim: "Plaid", exteriorColor: "White", interiorColor: "Beige", seatCount: null,
      dealerName: "Nissan of Orange", dealerLocation: "Orange, CA", imageUrl: "https://listings-prod.tcimg.net/listings/1/001.jpg",
      listedDate: null, titleStatus: "clean", accidentHistory: "clean",
    });
    expect(r.cars[1]!.dealerName).toBe("CarMax Rivergate");
    expect(r.cars[1]!.dealerLocation).toBe("Madison, TN");
    expect(r.calls).toBe(1);
  });

  test("edges: [] means zero cars: no cache listing and no JSON-LD fallback", async () => {
    const html = apolloHtml({ ids: [], sponsored: [9], totalCount: 0, jsonLd: COLLECTION_LD });
    expect(extractFromApollo(html)).toEqual({
      listings: [], search: { hasNextPage: false, totalCount: 0, radius: 75, postalCode: "92037", edgeCount: 0 },
    });
    const r = await run([html]);
    expect(r.error).toBeNull();
    expect(r.cars.length).toBe(0);
    expect(r.calls).toBe(1);
  });

  test("no main search with edges: every ConsumerSummaryListing in the cache is used", async () => {
    const r = await run([apolloHtml({ ids: [1, 2], noSearch: true })]);
    expect(r.cars.map((c) => c.vin).sort()).toEqual([vinAt(1), vinAt(2)]);
  });

  test("an Apollo cache with no search and no listings falls back to JSON-LD", async () => {
    const r = await run([apolloHtml({ ids: [], noSearch: true, jsonLd: COLLECTION_LD })]);
    expect(r.cars.map((c) => c.vin)).toEqual(["7SAXCBE68PF373817", "7SAXCDE5XRF437877"]);
  });

  test("title and accident mapping", () => {
    const cars = {
      1: carObj(1, { clean: true, accidents: 0 }),
      2: carObj(2, { clean: false, accidents: 2 }),
      3: carObj(3, { clean: null, accidents: null }),
    };
    const l = extractFromApollo(apolloHtml({ ids: [1, 2, 3], cars }))!.listings;
    expect(l.map((c) => [c.titleStatus, c.accidentHistory])).toEqual([
      ["clean", "clean"], ["branded", "accident"], [null, "unknown"],
    ]);
  });

  test("a non-sponsored search with edges wins over an earlier one without edges", () => {
    const state: any = { ...DEALERS, "ConsumerSummaryListing:1": carObj(1), "ConsumerSummaryListing:2": carObj(2), ROOT_QUERY: {
      'marketplaceListingSearch({"first":0})': { totalCount: 99, pageInfo: { hasNextPage: true } },
      'marketplaceListingSearch({"first":30})': { totalCount: 1, pageInfo: { hasNextPage: false }, edges: [{ node: { __ref: "ConsumerSummaryListing:2" } }] },
    } };
    const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { __APOLLO_STATE__: state } } })}</script>`;
    const r = extractFromApollo(html)!;
    expect(r.listings.map((c) => c.vin)).toEqual([vinAt(2)]);
    expect(r.search.totalCount).toBe(1);
  });

  test("a VIN that is not 17 characters is skipped; city-only and state-only locations are kept", () => {
    const short = carObj(1); short.vehicle.vin = "7SAXCBE60PF00001";
    const cityOnly = carObj(2, { dealer: "ListingDealership:c" });
    const stateOnly = carObj(3, { dealer: "ListingDealership:s" });
    const html = apolloHtml({ ids: [1, 2, 3], cars: { 1: short, 2: cityOnly, 3: stateOnly } }).replace(
      '"ROOT_QUERY"',
      '"ListingDealership:c":{"name":"C","location":{"geolocation":{"city":" Reno "}}},"ListingDealership:s":{"name":"S","location":{"geolocation":{"state":"NV"}}},"ROOT_QUERY"');
    const l = extractFromApollo(html)!.listings;
    expect(l.map((c) => [c.vin, c.dealerLocation])).toEqual([[vinAt(2), "Reno"], [vinAt(3), "NV"]]);
  });

  test("an empty postal code is left out of the search line", async () => {
    const r = await run([apolloHtml({ ids: [1], postalCode: "  ", totalCount: 1 })]);
    expect(r.progress).toContain("[TrueCar] Search parameters: radius 75 mi; 1 total search results, 1 on this page");
  });
});

describe("TrueCar JSON-LD parser", () => {
  test("CollectionPage with string sellers (saved page shape): exact colors and dealer names", async () => {
    const r = await run([ldPage(COLLECTION_LD)]);
    expect(r.cars.map((c) => [c.vin, c.exteriorColor, c.interiorColor, c.dealerName, c.dealerLocation, c.price, c.year, c.trim])).toEqual([
      ["7SAXCBE68PF373817", "Gray", "Black", "Mercedes-Benz of Laguna Niguel - Murgado", "", 68488, 2023, "Plaid"],
      ["7SAXCDE5XRF437877", "Black", "Black", "Courtesy Chevrolet Center", "", 59235, 2024, "Long Range"],
    ]);
  });

  test("an object seller gives its name and the address's City, ST", () => {
    const ld = JSON.stringify({ "@type": "Vehicle", vehicles: [{
      vehicleIdentificationNumber: vinAt(5), color: "Blue",
      offers: { price: "70000", seller: { name: "Tesla Fremont", address: { addressLocality: "Fremont", addressRegion: "CA" } } },
    }] });
    const l = extractFromHtml(ldPage(ld));
    expect(l.map((c) => [c.dealerName, c.dealerLocation, c.exteriorColor])).toEqual([["Tesla Fremont", "Fremont, CA", "Blue"]]);
  });

  test("broken __NEXT_DATA__ JSON gives the same JSON-LD result, no throw", async () => {
    const broken = `<html><head><script type="application/ld+json">${COLLECTION_LD}</script></head><body><script id="__NEXT_DATA__" type="application/json">{"props": {</script></body></html>`;
    expect(extractFromApollo(broken)).toBeNull();
    const a = await run([broken]);
    const b = await run([ldPage(COLLECTION_LD)]);
    expect(a.error).toBeNull();
    expect(a.cars).toEqual(b.cars);
    expect(a.cars.length).toBe(2);
  });
});

describe("TrueCar Apollo paging", () => {
  const ids = (from: number, n: number) => Array.from({ length: n }, (_, k) => from + k);

  test("hasNextPage false: one fetch", async () => {
    const r = await run([apolloHtml({ ids: ids(0, 3), hasNextPage: false }), apolloHtml({ ids: ids(10, 3) })]);
    expect(r.error).toBeNull();
    expect(r.calls).toBe(1);
    expect(r.cars.length).toBe(3);
  });

  test("hasNextPage true, then the same page again: ScraperIncompleteError after page 1 was streamed", async () => {
    const p1 = apolloHtml({ ids: ids(0, 3), hasNextPage: true, totalCount: 45 });
    const r = await run([p1, p1]);
    expect(r.error).toBeInstanceOf(ScraperIncompleteError);
    expect(String((r.error as Error).message)).toBe(
      "TrueCar page 2 brought no new cars after page 1 said more were left: 3 of 45 listings");
    expect(r.streamed.length).toBe(3);
  });

  test("hasNextPage true, then page 2 with the same cars and hasNextPage false: still incomplete", async () => {
    const r = await run([
      apolloHtml({ ids: ids(0, 3), hasNextPage: true, totalCount: 45 }),
      apolloHtml({ ids: ids(0, 3), hasNextPage: false, totalCount: 45 }),
    ]);
    expect(r.error).toBeInstanceOf(ScraperIncompleteError);
    expect(r.streamed.length).toBe(3);
  });

  test("hasNextPage true, then an empty page: ScraperIncompleteError", async () => {
    const p1 = apolloHtml({ ids: ids(0, 3), hasNextPage: true });
    const empty = await run([p1, "<html><body></body></html>"]);
    expect(empty.error).toBeInstanceOf(ScraperIncompleteError);
    expect(String((empty.error as Error).message)).toContain("3 of ? listings");
    expect(empty.streamed.length).toBe(3);
    const emptyApollo = await run([apolloHtml({ ids: ids(0, 3), hasNextPage: true, totalCount: 45 }), apolloHtml({ ids: [], hasNextPage: false, totalCount: 0 })]);
    expect(emptyApollo.error).toBeInstanceOf(ScraperIncompleteError);
    expect(String((emptyApollo.error as Error).message)).toContain("3 of 45 listings");
  });

  test("hasNextPage true, then a real page 2 with hasNextPage false: both kept, no third fetch", async () => {
    const r = await run([
      apolloHtml({ ids: ids(0, 30), hasNextPage: true, totalCount: 33 }),
      apolloHtml({ ids: ids(30, 3), hasNextPage: false, totalCount: 33 }),
    ]);
    expect(r.error).toBeNull();
    expect(r.cars.length).toBe(33);
    expect(r.calls).toBe(2);
  });

  test("the flag does not carry over a page without Apollo data", async () => {
    const r = await run([
      apolloHtml({ ids: ids(0, 3), hasNextPage: true }),
      pageHtml(100, 4),
      "<html><body></body></html>",
    ]);
    expect(r.error).toBeNull();
    expect(r.cars.length).toBe(7);
    expect(r.calls).toBe(3);
  });

  test("as many pages as the cap, where the last says hasNextPage false: no cap error", async () => {
    const n = TRUECAR_MAX_PAGES;
    const pages = Array.from({ length: n }, (_, p) => apolloHtml({ ids: ids(p * 5, 5), hasNextPage: p < n - 1 }));
    const r = await run(pages);
    expect(r.error).toBeNull();
    expect(r.calls).toBe(n);
    expect(r.cars.length).toBe(n * 5);
  });
});

describe("TrueCar search line", () => {
  test("logged once from page 1 with parameters and counts", async () => {
    const r = await run([
      apolloHtml({ ids: Array.from({ length: 30 }, (_, k) => k), hasNextPage: true, totalCount: 45 }),
      apolloHtml({ ids: Array.from({ length: 15 }, (_, k) => 30 + k), hasNextPage: false, totalCount: 45 }),
    ]);
    const lines = r.progress.filter((m) => m.includes("Search parameters"));
    expect(lines).toEqual(["[TrueCar] Search parameters: radius 75 mi, postal code 92037; 45 total search results, 30 on this page"]);
  });

  test("a missing radius is left out", async () => {
    const r = await run([apolloHtml({ ids: [1], radius: null, totalCount: 1 })]);
    expect(r.progress).toContain("[TrueCar] Search parameters: postal code 92037; 1 total search results, 1 on this page");
  });

  test("a zero-result search still logs its counts before stopping", async () => {
    const r = await run([apolloHtml({ ids: [], totalCount: 0 })]);
    expect(r.progress).toContain("[TrueCar] Search parameters: radius 75 mi, postal code 92037; 0 total search results, 0 on this page");
    expect(r.cars.length).toBe(0);
  });

  test("searchLine: all fields missing gives no line", () => {
    expect(searchLine({ hasNextPage: null, totalCount: null, radius: null, postalCode: null, edgeCount: null })).toBeNull();
  });
});

describe("TrueCar through refresh()", () => {
  const def = (deps: TrueCarDeps): ScraperDef => ({
    name: "TrueCar", key: "truecar", timeout: 5000,
    fn: (onProgress, onPartial) => scrapeTrueCar(onProgress, onPartial, deps),
  });
  const count = () => (getDb().prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n;
  const status = () => getScraperLogs(5).find((l) => l.source === "TrueCar")!;

  test("page 1 succeeds, page 2 fails: page-1 cars are saved and the log says error", async () => {
    const site = fakeSite([30, 30], (p) => (p === 2 ? new Response("blocked", { status: 403 }) : null));
    await refresh(undefined, undefined, undefined, { scrapers: [def(site.deps)] });
    expect(count()).toBe(30);
    expect(status().status).toBe("error");
    expect(status().rawCount).toBe(30);
  });

  test("healthy control: a full run logs success", async () => {
    const site = fakeSite([30, 10]);
    await refresh(undefined, undefined, undefined, { scrapers: [def(site.deps)] });
    expect(count()).toBe(40);
    expect(status().status).toBe("success");
  });
});
