// Phase 1C enrichment tests. In-process, temp DBs only; transport is mocked (no network, no curl).
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  getDb, closeDb, upsertListings, saveEnrichment, applyEnrichmentCache, applyListingOverrides,
  updateListingFields, markPossiblySold,
} from "../src/db.ts";
import {
  runEnrichment, runEnrichmentForVins, parseNumber, getBraveApiKey,
  type EnrichDeps, type PageFetch,
} from "../src/scraper/enrich.ts";
import type { Listing } from "../src/scraper/types.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-enrich-"));
let dbCounter = 0;
beforeEach(() => {
  closeDb();
  process.env.DASHBOARD_DB = join(TMP, `t${++dbCounter}.db`);
  getDb();
});
afterAll(() => {
  closeDb();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

const VIN = "7SAXCBE60PF000001";
const OTHER = "7SAXCBE69PF000099";
const DEALER = "https://dealer.test";
const STORED_URL = "https://tesla.example/car";

function listing(over: Partial<Listing> = {}): Listing {
  const now = new Date().toISOString();
  return {
    vin: VIN, source: "autotrader", url: STORED_URL, price: 80000, mileage: 10000, year: 2024, trim: "Plaid",
    exteriorColor: "Red", interiorColor: "", seatCount: 6, hw4Status: "confirmed", dealerName: "Test Motors",
    dealerLocation: "Fremont, CA", imageUrl: null, listedDate: null, firstSeen: now, lastSeen: now,
    isActive: true, titleStatus: "clean", accidentHistory: "clean", completenessScore: 10, urlVerified: true,
    ...over,
  };
}
const row = (vin = VIN): any => getDb().prepare("SELECT * FROM listings WHERE vin = ?").get(vin);
const cacheRow = (vin = VIN): any => getDb().prepare("SELECT * FROM enrichment_cache WHERE vin = ?").get(vin);

const ld = (obj: unknown) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
const car = (vin: string, over: Record<string, unknown> = {}) => ({
  "@type": "Car", vehicleIdentificationNumber: vin, color: "Blue", vehicleInteriorColor: "White",
  mileageFromOdometer: { "@type": "QuantitativeValue", value: "10,500", unitCode: "SMI" },
  offers: { "@type": "Offer", price: "79,995.00", priceCurrency: "USD" },
  image: `https://img.test/${vin}.jpg`, ...over,
});
const page = (body: string, title = "Inventory") => `<html><head><title>${title}</title></head><body>${body}</body></html>`;

type Route = { status?: number; html?: string; effective?: string };

/** Mock transport. Unrouted pages answer 200 with an empty page (a clean "no match"). */
function mock(opts: {
  pages?: Record<string, Route>;
  dealerSearch?: { ok: boolean; urls?: string[] };
  siteSearch?: { ok: boolean; urls?: string[] };
}) {
  const fetched: string[] = [];
  const deps: Partial<EnrichDeps> = {
    apiKey: "test-key",
    sleep: async () => {},
    fetchPage: async (url): Promise<PageFetch> => {
      fetched.push(url);
      const r = opts.pages?.[url] ?? { status: 200, html: page("nothing here") };
      const status = r.status ?? 200;
      if (status < 200 || status >= 300) return { ok: false, reason: `HTTP ${status}` };
      return { ok: true, html: r.html ?? "", url: r.effective ?? url };
    },
    braveSearch: async (query) => {
      const r = query.includes("site:") ? (opts.siteSearch ?? { ok: true, urls: [] }) : (opts.dealerSearch ?? { ok: true, urls: [`${DEALER}/about`] });
      return r.ok ? { ok: true, urls: r.urls ?? [] } : { ok: false, reason: "HTTP 503" };
    },
  };
  return { deps, fetched };
}
const BRAVE_HIT = `${DEALER}/used/2024-Tesla-Model-X-Plaid-for-sale-abc.htm`;
const SEARCH_1 = `${DEALER}/used-inventory/index.htm?search=${VIN}`;

// ---------------------------------------------------------------------------
describe("rejections", () => {
  test("a search page that echoes the VIN in its title but shows another car yields nothing", async () => {
    upsertListings([listing()]);
    const { deps } = mock({ siteSearch: { ok: true, urls: [BRAVE_HIT] }, pages: {
      [BRAVE_HIT]: { html: page(`<h1>Results for ${VIN}</h1>${ld(car(OTHER))}<p>$61,000 · 4,000 mi · Interior: Cream</p>`, `Search ${VIN}`) },
    } });
    const r = await runEnrichmentForVins([VIN], undefined, deps);
    expect(r.enriched).toBe(0);
    expect(row().interiorColor).toBe("");
    expect(cacheRow().price).toBeNull(); // searched, nothing found
  });

  test("a multi-car page whose JSON-LD covers only other VINs yields nothing", async () => {
    upsertListings([listing()]);
    const { deps } = mock({ pages: {
      [SEARCH_1]: { html: page(`<p>${VIN}</p>${ld([car(OTHER), car("7SAXCBE68PF000098")])}`) },
    } });
    const r = await runEnrichmentForVins([VIN], undefined, deps);
    expect(r.enriched).toBe(0);
    expect(row().interiorColor).toBe("");
  });

  test("an unrelated JSON-LD image (or og:image) is not used", async () => {
    upsertListings([listing()]);
    const html = page(
      `<meta property="og:image" content="https://img.test/og.jpg">` +
      ld({ "@type": "Organization", image: "https://img.test/logo.jpg" }) +
      ld(car(VIN, { image: undefined })),
    );
    const { deps } = mock({ siteSearch: { ok: true, urls: [BRAVE_HIT] }, pages: { [BRAVE_HIT]: { html } } });
    const r = await runEnrichmentForVins([VIN], undefined, deps);
    expect(r.enriched).toBe(1);
    expect(row().imageUrl).toBeNull();
    expect(cacheRow().imageUrl).toBeNull();
    expect(row().interiorColor).toBe("White");
  });

  test("a redirect to another car's page yields nothing", async () => {
    upsertListings([listing()]);
    const { deps } = mock({ siteSearch: { ok: true, urls: [BRAVE_HIT] }, pages: {
      [BRAVE_HIT]: { html: page(ld(car(OTHER))), effective: `${DEALER}/used/other-car.htm` },
    } });
    const r = await runEnrichmentForVins([VIN], undefined, deps);
    expect(r.enriched).toBe(0);
    expect(row().interiorColor).toBe("");
  });
});

// ---------------------------------------------------------------------------
describe("acceptance", () => {
  test("healthy control: exact-VIN JSON-LD yields its fields; url untouched; dealerUrl is the effective page", async () => {
    upsertListings([listing({ mileage: 0, price: 0 })]);
    const { deps } = mock({ siteSearch: { ok: true, urls: [BRAVE_HIT] }, pages: {
      [BRAVE_HIT]: { html: page(ld(car(VIN))), effective: `${DEALER}/vdp/final` },
    } });
    const r = await runEnrichmentForVins([VIN], undefined, deps);
    expect(r.enriched).toBe(1);
    expect(r.details[0]!.dealerUrl).toBe(`${DEALER}/vdp/final`);
    const l = row();
    expect(l.price).toBe(79995);
    expect(l.mileage).toBe(10500);
    expect(l.interiorColor).toBe("White");
    expect(l.exteriorColor).toBe("Red"); // not blank, so not replaced
    expect(l.imageUrl).toBe(`https://img.test/${VIN}.jpg`);
    expect(l.url).toBe(STORED_URL);
  });

  test("exact-VIN JSON-LD with the VIN absent from visible text is accepted on the Brave path", async () => {
    upsertListings([listing()]);
    const { deps } = mock({ siteSearch: { ok: true, urls: [BRAVE_HIT] }, pages: {
      [BRAVE_HIT]: { html: page(`<p>0 vehicles matching</p>${ld(car(VIN))}`) },
    } });
    expect((await runEnrichmentForVins([VIN], undefined, deps)).enriched).toBe(1);
    expect(row().interiorColor).toBe("White");
  });

  test("exact-VIN JSON-LD with the VIN absent from visible text is accepted on the dealer search path", async () => {
    upsertListings([listing()]);
    const { deps } = mock({ siteSearch: { ok: true, urls: [] }, pages: {
      [SEARCH_1]: { html: page(`<p>No vehicles found</p>${ld(car(VIN))}`) },
    } });
    const r = await runEnrichmentForVins([VIN], undefined, deps);
    expect(r.enriched).toBe(1);
    expect(r.details[0]!.dealerUrl).toBe(SEARCH_1);
  });

  test("a lowercase VIN inside @graph with an array @type is accepted", async () => {
    upsertListings([listing()]);
    const graph = { "@context": "https://schema.org", "@graph": [{ "@type": "WebPage" }, car(VIN.toLowerCase(), { "@type": ["Product", "Car"] })] };
    const { deps } = mock({ siteSearch: { ok: true, urls: [BRAVE_HIT] }, pages: { [BRAVE_HIT]: { html: page(ld(graph)) } } });
    expect((await runEnrichmentForVins([VIN], undefined, deps)).enriched).toBe(1);
  });

  test("an enrichment found clears the re-check note", async () => {
    upsertListings([listing()]);
    markPossiblySold([VIN]);
    const { deps } = mock({ siteSearch: { ok: true, urls: [BRAVE_HIT] }, pages: { [BRAVE_HIT]: { html: page(ld(car(VIN))) } } });
    await runEnrichmentForVins([VIN], undefined, deps);
    expect(row().possiblySold).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("failures are unchecked and never cached", () => {
  test("Brave 503 on the dealer lookup", async () => {
    upsertListings([listing()]);
    const { deps } = mock({ dealerSearch: { ok: false } });
    const r = await runEnrichment(undefined, deps);
    expect(r.enriched).toBe(0);
    expect(cacheRow()).toBeNull();
  });

  test("Brave 503 on the site search", async () => {
    upsertListings([listing()]);
    const { deps } = mock({ siteSearch: { ok: false } });
    await runEnrichmentForVins([VIN], undefined, deps);
    expect(cacheRow()).toBeNull();
  });

  test("dealer pages answer 403", async () => {
    upsertListings([listing()]);
    const forbidden: Record<string, Route> = {};
    for (const u of [BRAVE_HIT, SEARCH_1, `${DEALER}/search/?q=${VIN}`, `${DEALER}/inventory/?q=${VIN}`, `${DEALER}/vehicles/?search=${VIN}`]) forbidden[u] = { status: 403 };
    const { deps } = mock({ siteSearch: { ok: true, urls: [BRAVE_HIT] }, pages: forbidden });
    await runEnrichmentForVins([VIN], undefined, deps);
    expect(cacheRow()).toBeNull();
    expect(row().interiorColor).toBe("");
  });

  test("no dealer domain in the search results", async () => {
    upsertListings([listing()]);
    const { deps, fetched } = mock({ dealerSearch: { ok: true, urls: ["https://www.cars.com/x", "https://www.yelp.com/y"] } });
    await runEnrichmentForVins([VIN], undefined, deps);
    expect(cacheRow()).toBeNull();
    expect(fetched).toEqual([]);
  });

  test("a failed dealer lookup is not cached for the next VIN in the run", async () => {
    const VIN2 = "7SAXCBE61PF000002";
    upsertListings([listing(), listing({ vin: VIN2 })]);
    let calls = 0;
    const { deps } = mock({});
    const base = deps.braveSearch!;
    deps.braveSearch = async (q, k) => (!q.includes("site:") && calls++ === 0 ? { ok: false, reason: "HTTP 503" } : base(q, k));
    await runEnrichmentForVins([VIN, VIN2], undefined, deps);
    expect(calls).toBe(2); // the second VIN asked again
  });

  test("control: every page answering with no match caches an empty row (not_found)", async () => {
    upsertListings([listing()]);
    const { deps } = mock({});
    await runEnrichmentForVins([VIN], undefined, deps);
    expect(cacheRow()).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("parsing", () => {
  test("decimal price strings parse correctly", () => {
    expect(parseNumber("79,995.00")).toBe(79995);
    expect(parseNumber("$79,995.00")).toBe(79995);
    expect(parseNumber("USD 64500.5")).toBe(64501);
    expect(parseNumber(71200)).toBe(71200);
    expect(parseNumber("")).toBeNull();
    expect(parseNumber("0")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("cache application", () => {
  test("leaves the url alone and fills only blank fields", () => {
    upsertListings([listing({ interiorColor: "" })]);
    saveEnrichment(VIN, { interiorColor: "White", exteriorColor: "Blue", price: 1, dealerUrl: `${DEALER}/vdp` });
    applyEnrichmentCache();
    const l = row();
    expect(l.url).toBe(STORED_URL);
    expect(l.interiorColor).toBe("White");
    expect(l.exteriorColor).toBe("Red");
    expect(l.price).toBe(80000);
  });

  test("a placeholder interior counts as blank", () => {
    upsertListings([listing({ interiorColor: "Black" })]);
    getDb().prepare("UPDATE listings SET interiorColor = 'Unspecified' WHERE vin = ?").run(VIN);
    saveEnrichment(VIN, { interiorColor: "White" });
    applyEnrichmentCache();
    expect(row().interiorColor).toBe("White");
  });

  test("manual edits win over enrichment", () => {
    upsertListings([listing()]);
    updateListingFields(VIN, { interiorColor: "Cream" });
    getDb().prepare("UPDATE listings SET interiorColor = '' WHERE vin = ?").run(VIN);
    saveEnrichment(VIN, { interiorColor: "White" });
    applyEnrichmentCache();
    applyListingOverrides();
    expect(row().interiorColor).toBe("Cream");
  });
});

// ---------------------------------------------------------------------------
describe("no key, key source and one-time purge", () => {
  test("no key: both runners return skipped with empty details", async () => {
    const a = await runEnrichment(undefined, { apiKey: "" });
    const b = await runEnrichmentForVins([VIN], undefined, { apiKey: "  " });
    for (const r of [a, b]) {
      expect(r.skipped).toBe(true);
      expect(r.details).toEqual([]);
    }
  });

  test("BRAVE_API_KEY in the environment wins; an empty value means no key", () => {
    const saved = process.env.BRAVE_API_KEY;
    try {
      process.env.BRAVE_API_KEY = "env-key";
      expect(getBraveApiKey()).toBe("env-key");
      process.env.BRAVE_API_KEY = "";
      expect(getBraveApiKey()).toBe("");
    } finally {
      if (saved === undefined) delete process.env.BRAVE_API_KEY; else process.env.BRAVE_API_KEY = saved;
    }
  });

  test("old cache rows are deleted once, and the step never runs again", () => {
    const path = process.env.DASHBOARD_DB!;
    getDb().prepare("DELETE FROM meta").run(); // simulate a DB from before this change
    saveEnrichment(VIN, { interiorColor: "Old" });
    closeDb();
    process.env.DASHBOARD_DB = path;
    getDb();
    expect(cacheRow()).toBeNull();
    const meta = getDb().prepare("SELECT value FROM meta WHERE key = 'enrichment_cache_purged_exact_vin_v1'").get() as any;
    expect(JSON.parse(meta.value).removed).toBe(1);

    saveEnrichment(VIN, { interiorColor: "New" });
    closeDb();
    process.env.DASHBOARD_DB = path;
    getDb();
    expect(cacheRow().interiorColor).toBe("New");
  });
});

// ---------------------------------------------------------------------------
describe("a failure during enrichment", () => {
  test("waits for every running lookup before it throws, and starts no new one", async () => {
    const A = "7SAXCBE60PF000011", B = "7SAXCBE60PF000012", C = "7SAXCBE60PF000013", D = "7SAXCBE60PF000014";
    upsertListings([A, B, C, D].map((vin) => listing({ vin, url: `${STORED_URL}/${vin}` })));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const fetched: string[] = [];
    const deps: Partial<EnrichDeps> = {
      apiKey: "test-key",
      sleep: async () => {},
      fetchPage: async (url): Promise<PageFetch> => {
        fetched.push(url);
        if (url.includes(A)) {
          // Once B and C are in flight, make every write fail: A's save throws
          while (!(fetched.some((u) => u.includes(B)) && fetched.some((u) => u.includes(C)))) await Bun.sleep(2);
          getDb().exec("PRAGMA query_only = ON");
        }
        if (url.includes(B) || url.includes(C)) await gate;
        return { ok: true, html: page("nothing here"), url };
      },
      braveSearch: async () => ({ ok: true, urls: [`${DEALER}/about`] }),
    };
    try {
      let settled = false;
      const p = runEnrichmentForVins([A, B, C, D], undefined, deps);
      p.then(() => { settled = true; }, () => { settled = true; });
      await Bun.sleep(100);
      expect(fetched.some((u) => u.includes(B))).toBe(true);
      expect(settled).toBe(false);
      release();
      await expect(p).rejects.toThrow();
      expect(fetched.some((u) => u.includes(D))).toBe(false);
    } finally {
      getDb().exec("PRAGMA query_only = OFF");
    }
  });
});
