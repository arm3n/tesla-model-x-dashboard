// Phase 2b filter tests. Temp DBs only. The DB-copy tests copy data/listings.db (+ WAL) into a
// temp folder and open only the copy; they are skipped when there is no local data file.
import { describe, test, expect, beforeAll, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync, copyFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { getDb, closeDb, upsertListings, getFilteredListings, excludeVin } from "../src/db.ts";
import { isBuyable, filterListings } from "../src/normalize.ts";
import { refresh, refreshVins, type ScraperDef } from "../scripts/refresh.ts";
import { checkHw4, getYearFromVin, getSeatCountFromVin, getTrimFromVin } from "../src/vin/hw4-check.ts";
import type { Listing, RawListing } from "../src/scraper/types.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-filter-"));
const LIVE = resolve(import.meta.dir, "../data/listings.db");
let dbCounter = 0;
afterAll(() => {
  closeDb();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

const NOW = Date.parse("2026-03-15T00:00:00.000Z");
const VIN = "7SAXCBE60RF000001"; // 2024 Plaid 6-seat → HW4 confirmed
const LR = "7SAXCBE50RF000009"; // the same car with VIN position 8 = 5: Long Range

function listing(over: Partial<Listing> = {}): Listing {
  const seen = new Date(NOW - 24 * 3600 * 1000).toISOString();
  return {
    vin: VIN, source: "tesla", url: "https://tesla.example/car", price: 80000, mileage: 10000, year: 2024,
    trim: "Plaid", exteriorColor: "Red", interiorColor: "White", seatCount: 6, hw4Status: "confirmed",
    dealerName: "Tesla", dealerLocation: "Fremont, CA", imageUrl: null, listedDate: null, firstSeen: seen,
    lastSeen: seen, isActive: true, titleStatus: "clean", accidentHistory: "clean", completenessScore: 12,
    urlVerified: true, ...over,
  };
}

// ---------------------------------------------------------------------------
describe("isBuyable", () => {
  test("healthy control passes", () => expect(isBuyable(listing(), NOW)).toBe(true));
  test("an 'ask dealer' car passes", () => expect(isBuyable(listing({ hw4Status: "ask dealer" }), NOW)).toBe(true));
  const rejects: [string, Partial<Listing>][] = [
    ["HW4 no", { hw4Status: "no" }],
    ["7 seats", { seatCount: 7 }],
    ["$0 price", { price: 0 }],
    ["$999 price", { price: 999 }],
    ["$85,001 price", { price: 85001 }],
    ["50,001 miles", { mileage: 50001 }],
    ["salvage title", { titleStatus: "Salvage" }],
    ["branded title", { titleStatus: "branded" }],
    ["accident", { accidentHistory: "accident" }],
    ["seen 15 days ago", { lastSeen: new Date(NOW - 15 * 86400000).toISOString() }],
    ["no lastSeen", { lastSeen: "" }],
  ];
  for (const [name, over] of rejects) test(`rejects: ${name}`, () => expect(isBuyable(listing(over), NOW)).toBe(false));
  const edges: [string, Partial<Listing>][] = [
    ["$1,000", { price: 1000 }], ["$85,000", { price: 85000 }], ["50,000 miles", { mileage: 50000 }],
    ["unknown seats", { seatCount: null }], ["empty trim", { trim: "" }], ["Black and White", { interiorColor: "Black and White leatherette" }],
    ["seen exactly 14 days ago", { lastSeen: new Date(NOW - 14 * 86400000).toISOString() }],
    // every trim and interior colour passes
    ["All Black leatherette", { interiorColor: "All Black leatherette" }], ["Black", { interiorColor: "Black" }],
    ["Long Range", { trim: "Long Range" }],
  ];
  for (const [name, over] of edges) test(`passes at the edge: ${name}`, () => expect(isBuyable(listing(over), NOW)).toBe(true));
  test("filterListings uses the same rule", () => {
    expect(filterListings([listing(), listing({ price: 0 })], NOW).length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
describe("getFilteredListings on a temp DB", () => {
  beforeEach(() => {
    closeDb();
    process.env.DASHBOARD_DB = join(TMP, `t${++dbCounter}.db`);
    getDb();
  });
  test("matches isBuyable and drops excluded VINs; black interiors and Long Range stay", () => {
    const V2 = "7SAXCBE61RF000002";
    const V3 = "7SAXCBE62RF000003";
    upsertListings([listing(), listing({ vin: V2, interiorColor: "Black" }), listing({ vin: V3 }), listing({ vin: LR, trim: "Long Range" })]);
    excludeVin(V3, "test");
    expect(getFilteredListings(NOW).map((l) => l.vin).sort()).toEqual([VIN, V2, LR].sort());
  });
  test("the independent reference rule agrees: Long Range and all-black pass, a 7-seat car does not", () => {
    const BLACK = "7SAXCBE63RF000004";
    const SEVEN = "7SAXCBE64RF000005";
    upsertListings([
      listing({ vin: LR, trim: "Long Range", interiorColor: "White" }),
      listing({ vin: BLACK, interiorColor: "All Black leatherette" }),
      listing({ vin: SEVEN, seatCount: 7 }),
    ]);
    const view = getFilteredListings(NOW).map((l) => l.vin).sort();
    expect(view).toEqual(reference(NOW));
    expect(view).toEqual([LR, BLACK].sort());
  });
});

// ---------------------------------------------------------------------------
describe("refresh and re-check store every trim", () => {
  beforeEach(() => {
    closeDb();
    process.env.DASHBOARD_DB = join(TMP, `t${++dbCounter}.db`);
    getDb();
  });
  function raw(vin: string): RawListing {
    return {
      vin, source: "tesla", url: `https://example.test/${vin}`, price: 70000, mileage: 9000, year: 2024, trim: "",
      exteriorColor: "Red", interiorColor: "Black", seatCount: 6, dealerName: "Dealer", dealerLocation: "Fremont, CA",
      imageUrl: null, listedDate: null, titleStatus: "clean", accidentHistory: "clean",
    };
  }
  const stub = (out: RawListing[]): ScraperDef[] => [{ name: "Stub Tesla", key: "tesla", timeout: 5000, fn: async () => out }];
  const trimOf = (vin: string) => (getDb().prepare("SELECT trim FROM listings WHERE vin = ?").get(vin) as any)?.trim;

  test("refresh() stores a Plaid and a Long Range car and logs the trim counts", async () => {
    const lines: string[] = [];
    await refresh((m) => lines.push(m), undefined, undefined, { scrapers: stub([raw(VIN), raw(LR)]) });
    expect(trimOf(VIN)).toBe("Plaid");
    expect(trimOf(LR)).toBe("Long Range");
    expect(lines).toContain("2 listings (1 Plaid, 1 Long Range, 0 trim unknown)");
  });
  test("refreshVins() of a Long Range VIN stores it", async () => {
    const r = await refreshVins([{ vin: LR, year: 2024, source: "tesla" }], undefined, undefined, { scrapers: stub([raw(LR)]) });
    expect(r.updated).toBe(1);
    expect(r.outcomes.get(LR)).toBe("found");
    expect(trimOf(LR)).toBe("Long Range");
  });
});

// ---------------------------------------------------------------------------
describe("VIN helpers", () => {
  test("a 2027 VIN decodes (V) and 2028 (W)", () => {
    expect(getYearFromVin("7SAXCBE60VF000001")).toBe(2027);
    expect(checkHw4("7SAXCBE60VF000001")).toBe("confirmed");
    expect(getYearFromVin("7SAXCBE60WF000001")).toBe(2028);
  });
  test("all four helpers accept lowercase input", () => {
    const v = "7saxcbe60rf000001";
    expect(checkHw4(v)).toBe("confirmed");
    expect(getYearFromVin(v)).toBe(2024);
    expect(getSeatCountFromVin(v)).toBe(6);
    expect(getTrimFromVin(v)).toBe("Plaid");
  });
});

/** Independent re-evaluation of the written rule, straight from SQL rows (no shared code).
 *  Every trim and every interior colour passes; the other rules are unchanged. */
function reference(now: number): string[] {
  const db = getDb();
  const excluded = new Set((db.prepare("SELECT vin FROM excluded_vins").all() as any[]).map((r) => r.vin));
  const rows = db.prepare("SELECT * FROM listings WHERE isActive = 1").all() as any[];
  const bad = /\b(salvage|rebuilt|flood|lemon|junk|parts only|certificate of destruction|non-repairable|branded)\b/i;
  return rows.filter((r) =>
    !excluded.has(r.vin) &&
    ["confirmed", "likely", "uncertain", "ask dealer"].includes(r.hw4Status) &&
    (r.seatCount == null || r.seatCount === 6) &&
    r.price >= 1000 && r.price <= 85000 &&
    r.mileage <= 50000 &&
    !(r.titleStatus && bad.test(r.titleStatus)) &&
    r.accidentHistory !== "accident" &&
    Date.parse(r.lastSeen) >= now - 14 * 86400000,
  ).map((r) => r.vin).sort();
}

// ---------------------------------------------------------------------------
const haveCopy = existsSync(LIVE);
describe.skipIf(!haveCopy)("default view on a copy of the local DB", () => {
  const ZERO_PRICE = "7SAXCBE64PF391800";
  let copyPath = "";

  beforeAll(() => {
    copyPath = join(TMP, "copy.db");
    copyFileSync(LIVE, copyPath); // read-only use of the live file; all work happens on the copy
    if (existsSync(LIVE + "-wal")) copyFileSync(LIVE + "-wal", copyPath + "-wal");
  });
  beforeEach(() => {
    closeDb();
    process.env.DASHBOARD_DB = copyPath;
    getDb();
  });

  test("at 2026-03-15 the default view is non-empty and equals the independent rule", () => {
    const view = getFilteredListings(NOW);
    expect(view.length).toBeGreaterThan(0);
    expect(view.map((l) => l.vin).sort()).toEqual(reference(NOW));
  });
  test("it excludes the $0 car", () => {
    const view = getFilteredListings(NOW);
    expect(view.some((l) => l.vin === ZERO_PRICE)).toBe(false);
  });
  test("it contains nothing seen more than 14 days before now", () => {
    for (const l of getFilteredListings(NOW)) expect(Date.parse(l.lastSeen)).toBeGreaterThanOrEqual(NOW - 14 * 86400000);
  });
  test("at the real current time the view equals the rule (empty while the data is stale)", () => {
    const now = Date.now();
    const view = getFilteredListings(now).map((l) => l.vin).sort();
    expect(view).toEqual(reference(now));
    const newest = (getDb().prepare("SELECT MAX(lastSeen) AS m FROM listings").get() as any).m;
    if (Date.parse(newest) < now - 14 * 86400000) expect(view).toEqual([]);
  });
});
