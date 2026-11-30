// Phase 1A safety tests. In-process, temp DBs only; no live scraper, browser or network.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import {
  getDb, closeDb, upsertListings, getFilteredListings, getAllListings, purgeNonPlaid,
  setUrlOverride, updateListingFields, applyListingOverrides, saveEnrichment, excludeVin,
  favoriteVin, setHw4Override, getScraperLogs, SEEN_WINDOW_DAYS,
} from "../src/db.ts";
import { refresh, refreshVins, type ScraperDef } from "../scripts/refresh.ts";
import { createFetchHandler, type FetchHandlerDeps, type EnrichOutcome } from "../src/server.ts";
import type { Listing, RawListing } from "../src/scraper/types.ts";

const LIVE_DB = resolve(import.meta.dir, "../data/listings.db");
const TMP = mkdtempSync(join(tmpdir(), "tmxd-safety-"));
let dbCounter = 0;

function freshDb(): void {
  closeDb();
  process.env.DASHBOARD_DB = join(TMP, `t${++dbCounter}.db`);
  getDb();
}

beforeEach(() => freshDb());
afterAll(() => {
  closeDb();
  // Best effort: on Windows SQLite may still hold a WAL handle; the OS temp folder is cleaned later.
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

const PLAID = "7SAXCBE60PF000001"; // position 4 = X, position 8 = 6
const PLAID2 = "7SAXCBE61PF000002";
const LONG_RANGE = "7SAXCBE50PF000003"; // position 8 = 5
const NOW_ISO = new Date().toISOString();

function listing(over: Partial<Listing> = {}): Listing {
  return {
    vin: PLAID, source: "tesla", url: "https://tesla.example/car", price: 80000, mileage: 10000,
    year: 2024, trim: "Plaid", exteriorColor: "Red", interiorColor: "Black", seatCount: 6,
    hw4Status: "confirmed", dealerName: "Tesla Fremont", dealerLocation: "Fremont, CA",
    imageUrl: "https://img.example/1.jpg", listedDate: "2026-11-01", firstSeen: NOW_ISO, lastSeen: NOW_ISO,
    isActive: true, titleStatus: "clean", accidentHistory: "clean", completenessScore: 14, urlVerified: true,
    ...over,
  };
}

function row(vin = PLAID): any {
  return getDb().prepare("SELECT * FROM listings WHERE vin = ?").get(vin);
}
function historyCount(vin = PLAID): number {
  return (getDb().prepare("SELECT COUNT(*) AS n FROM price_history WHERE vin = ?").get(vin) as any).n;
}
function count(table: string, vin: string): number {
  return (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE vin = ?`).get(vin) as any).n;
}

describe("isolation", () => {
  test("bun test sets NODE_ENV=test", () => {
    expect(process.env.NODE_ENV).toBe("test");
  });
  test("getDb throws when DASHBOARD_DB is unset", () => {
    closeDb();
    delete process.env.DASHBOARD_DB;
    expect(() => getDb()).toThrow(/DASHBOARD_DB must be set/);
  });
  test("getDb throws when DASHBOARD_DB points at the live DB (any case)", () => {
    closeDb();
    process.env.DASHBOARD_DB = LIVE_DB.toUpperCase();
    expect(() => getDb()).toThrow(/live database/);
    process.env.DASHBOARD_DB = LIVE_DB;
    expect(() => getDb()).toThrow(/live database/);
  });
  test("healthy control: a temp path opens, and a path change reopens", () => {
    const a = getDb();
    process.env.DASHBOARD_DB = join(TMP, "switch.db");
    const b = getDb();
    expect(b).not.toBe(a);
    expect(getDb()).toBe(b);
  });
});

describe("refresh never hides cars", () => {
  test("all-error / timeout / empty scrapers change no row and deactivate nothing", async () => {
    upsertListings([listing(), listing({ vin: PLAID2, source: "edmunds" })]);
    const before = getDb().prepare("SELECT * FROM listings ORDER BY vin").all();
    const stubs: ScraperDef[] = [
      { name: "Stub Error", key: "tesla", timeout: 5000, fn: async () => { throw new Error("blocked"); } },
      { name: "Stub Timeout", key: "edmunds", timeout: 50, fn: () => new Promise<RawListing[]>(() => {}) },
      { name: "Stub Empty", key: "carsCom", timeout: 5000, fn: async () => [] },
    ];
    const stats = await refresh(undefined, undefined, undefined, { scrapers: stubs });
    const after = getDb().prepare("SELECT * FROM listings ORDER BY vin").all();
    expect(after).toEqual(before);
    expect(after.every((r: any) => r.isActive === 1)).toBe(true);
    expect(stats.total).toBe(0);

    const logs = getScraperLogs(10);
    const status = Object.fromEntries(logs.map(l => [l.source, l.status]));
    expect(status["Stub Error"]).toBe("error");
    expect(status["Stub Timeout"]).toBe("timeout");
    expect(status["Stub Empty"]).toBe("empty");
    expect(logs.every(l => l.filteredCount === 0)).toBe(true);
  });

  test("healthy control: a returning scraper logs success and its filtered count", async () => {
    const raw: RawListing = {
      vin: PLAID, source: "tesla", url: "https://tesla.example/car", price: 80000, mileage: 10000, year: 2024,
      trim: "Plaid", exteriorColor: "Red", interiorColor: "White", seatCount: 6, dealerName: "Tesla",
      dealerLocation: "CA", imageUrl: null, listedDate: null, titleStatus: "clean", accidentHistory: "clean",
    };
    // Seed the car with an HW4 override so it passes the dashboard filter after the refresh
    upsertListings([listing({ interiorColor: "White", lastSeen: "2026-01-01T00:00:00.000Z" })]);
    setHw4Override(PLAID, "confirmed");
    expect(getFilteredListings().length).toBe(0); // stale before the refresh
    const stubs: ScraperDef[] = [
      { name: "Stub OK", key: "tesla", timeout: 5000, fn: async () => [raw] },
      { name: "Stub Empty", key: "carsCom", timeout: 5000, fn: async () => [] },
    ];
    await refresh(undefined, undefined, undefined, { scrapers: stubs });
    expect(row().isActive).toBe(1);
    expect(getFilteredListings().map(l => l.vin)).toEqual([PLAID]);
    const logs = getScraperLogs(10);
    const ok = logs.find(l => l.source === "Stub OK")!;
    expect(ok.status).toBe("success");
    expect(ok.filteredCount).toBe(1);
    expect(logs.find(l => l.source === "Stub Empty")!.filteredCount).toBe(0);
  });
});

describe("seen window", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  test(`a car last seen ${SEEN_WINDOW_DAYS + 1} days ago is hidden from the default view but in Show all`, () => {
    const old = new Date(now - 15 * day).toISOString();
    const today = new Date(now).toISOString();
    upsertListings([
      listing({ vin: PLAID, interiorColor: "White", lastSeen: old }),
      listing({ vin: PLAID2, interiorColor: "White", lastSeen: today }),
    ]);
    const filtered = getFilteredListings(now).map(l => l.vin);
    expect(filtered).toEqual([PLAID2]);
    const all = getAllListings().map(l => l.vin).sort();
    expect(all).toEqual([PLAID, PLAID2].sort());
  });
});

describe("upsert keeps data", () => {
  test("a fresher, less complete record updates price and mileage", () => {
    upsertListings([listing()]);
    upsertListings([listing({ source: "edmunds", price: 75000, mileage: 12000, completenessScore: 3, interiorColor: "", dealerName: "" })]);
    const r = row();
    expect(r.price).toBe(75000);
    expect(r.mileage).toBe(12000);
    expect(r.interiorColor).toBe("Black");
    expect(r.dealerName).toBe("Tesla Fremont");
  });

  test("price 0 or under 1000 keeps the stored price", () => {
    upsertListings([listing()]);
    upsertListings([listing({ price: 0 })]);
    expect(row().price).toBe(80000);
    upsertListings([listing({ price: 999 })]);
    expect(row().price).toBe(80000);
    expect(historyCount()).toBe(0);
  });

  test("a new insert with an invalid price or mileage stores 0", () => {
    upsertListings([listing({ price: 129, mileage: -5 })]);
    expect(row().price).toBe(0);
    expect(row().mileage).toBe(0);
  });

  test("'Unspecified' keeps 'Black'; healthy control: 'White' replaces it", () => {
    upsertListings([listing()]);
    upsertListings([listing({ interiorColor: "Unspecified" })]);
    expect(row().interiorColor).toBe("Black");
    upsertListings([listing({ interiorColor: "White" })]);
    expect(row().interiorColor).toBe("White");
  });

  test("null listedDate, null title and 'unknown' accident keep the stored values", () => {
    upsertListings([listing()]);
    upsertListings([listing({ listedDate: null, titleStatus: null, accidentHistory: "unknown" })]);
    const r = row();
    expect(r.listedDate).toBe("2026-11-01");
    expect(r.titleStatus).toBe("clean");
    expect(r.accidentHistory).toBe("clean");
  });

  test("a blank url keeps the stored url", () => {
    upsertListings([listing()]);
    upsertListings([listing({ url: "" })]);
    expect(row().url).toBe("https://tesla.example/car");
  });

  test("year 0 keeps 2024 and null seats keep 6; healthy control: valid values replace", () => {
    upsertListings([listing()]);
    upsertListings([listing({ year: 0, seatCount: null })]);
    expect(row().year).toBe(2024);
    expect(row().seatCount).toBe(6);
    upsertListings([listing({ year: 2025, seatCount: 7 })]);
    expect(row().year).toBe(2025);
    expect(row().seatCount).toBe(7);
  });

  test("adverse history is sticky", () => {
    upsertListings([listing({ titleStatus: "salvage" })]);
    upsertListings([listing({ titleStatus: "clean" })]);
    expect(row().titleStatus).toBe("salvage");

    upsertListings([listing({ vin: PLAID2, accidentHistory: "accident" })]);
    upsertListings([listing({ vin: PLAID2, accidentHistory: "clean" })]);
    expect(row(PLAID2).accidentHistory).toBe("accident");
  });

  test("healthy control: adverse news replaces clean", () => {
    upsertListings([listing()]);
    upsertListings([listing({ titleStatus: "Salvage Title", accidentHistory: "accident" })]);
    expect(row().titleStatus).toBe("Salvage Title");
    expect(row().accidentHistory).toBe("accident");
  });

  test("a newer non-Tesla sighting takes source and url; a url override still wins", () => {
    upsertListings([listing()]);
    upsertListings([listing({ source: "cars.com", url: "https://cars.example/1", completenessScore: 2 })]);
    expect(row().source).toBe("cars.com");
    expect(row().url).toBe("https://cars.example/1");

    setUrlOverride(PLAID, "https://dealer.example/mine");
    upsertListings([listing({ source: "edmunds", url: "https://edmunds.example/1" })]);
    expect(row().source).toBe("edmunds");
    expect(row().url).toBe("https://dealer.example/mine");
  });

  test("completeness score is computed from the merged row", () => {
    upsertListings([listing()]);
    upsertListings([listing({ completenessScore: 1, interiorColor: "", dealerName: "", imageUrl: null })]);
    expect(row().completeness_score).toBe(14);
  });

  test("hw4 override keeps its value", () => {
    upsertListings([listing()]);
    setHw4Override(PLAID, "ask dealer");
    upsertListings([listing({ hw4Status: "no" })]);
    expect(row().hw4Status).toBe("ask dealer");
  });
});

describe("price history", () => {
  test("no row for an unchanged price", () => {
    upsertListings([listing()]);
    upsertListings([listing()]);
    expect(historyCount()).toBe(0);
  });
  test("no row for a price of 0", () => {
    upsertListings([listing()]);
    upsertListings([listing({ price: 0 })]);
    expect(historyCount()).toBe(0);
  });
  test("no row for a VIN with a manual price override", () => {
    upsertListings([listing()]);
    updateListingFields(PLAID, { price: 70000 });
    upsertListings([listing({ price: 75000 })]);
    applyListingOverrides();
    expect(historyCount()).toBe(0);
    expect(row().price).toBe(70000);
  });
  test("healthy control: a real change writes one row", () => {
    upsertListings([listing()]);
    upsertListings([listing({ price: 75000 })]);
    upsertListings([listing({ price: 75000 })]);
    expect(historyCount()).toBe(1);
  });
});

describe("purge", () => {
  test("a Long Range VIN loses its scraped data but keeps all user data; 'Plaid AWD' is untouched", () => {
    upsertListings([listing({ vin: LONG_RANGE }), listing({ vin: PLAID2, trim: "Plaid AWD" })]);
    upsertListings([listing({ vin: LONG_RANGE, price: 79000 })]); // price_history row
    saveEnrichment(LONG_RANGE, { price: 79000 });
    excludeVin(LONG_RANGE, "test");
    favoriteVin(LONG_RANGE);
    setHw4Override(LONG_RANGE, "likely");
    setUrlOverride(LONG_RANGE, "https://dealer.example/lr");
    updateListingFields(LONG_RANGE, { mileage: 5000 });
    favoriteVin(PLAID2);
    for (const t of ["listings", "price_history", "enrichment_cache", "excluded_vins", "favorites", "hw4_overrides", "url_overrides", "listing_overrides"]) {
      expect(count(t, LONG_RANGE)).toBe(1);
    }

    expect(purgeNonPlaid()).toBe(1);

    for (const t of ["listings", "price_history", "enrichment_cache"]) expect(count(t, LONG_RANGE)).toBe(0);
    for (const t of ["excluded_vins", "favorites", "hw4_overrides", "url_overrides", "listing_overrides"]) expect(count(t, LONG_RANGE)).toBe(1);
    expect(row(PLAID2).trim).toBe("Plaid AWD");
    expect(count("favorites", PLAID2)).toBe(1);
  });
});

describe("re-check and enrichment endpoints", () => {
  const notCalled = async (): Promise<never> => { throw new Error("must not be called"); };
  function deps(over: Partial<FetchHandlerDeps>): FetchHandlerDeps {
    return { refresh: notCalled, refreshVins: notCalled, runEnrichment: notCalled, runEnrichmentForVins: notCalled, ...over };
  }
  async function waitIdle(handler: (r: Request) => Promise<Response>): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const res = await handler(new Request("http://t/api/refresh/progress"));
      if (!(await res.json() as any).inProgress) return;
      await Bun.sleep(10);
    }
    throw new Error("job did not finish");
  }
  const post = (path: string, body?: unknown) =>
    new Request(`http://t${path}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body), headers: { "Content-Type": "application/json" } });

  const shapes: [string, EnrichOutcome][] = [
    ["no details (no-key path)", { candidates: 0, searched: 0, enriched: 0 }],
    ["skipped: true", { candidates: 0, searched: 0, enriched: 0, details: [], skipped: true }],
  ];
  for (const [label, shape] of shapes) {
    for (const path of ["/api/enrich", "/api/enrich-vins"]) {
      test(`${path} with ${label} logs "skipped" and no "error"`, async () => {
        const run = async () => shape;
        const handler = createFetchHandler(deps({ runEnrichment: run, runEnrichmentForVins: run }));
        const res = await handler(post(path, path === "/api/enrich-vins" ? { vins: [PLAID] } : undefined));
        expect(res.status).toBe(200);
        await waitIdle(handler);
        const logs = getScraperLogs(10).filter(l => l.type === "enrich");
        expect(logs.some(l => l.status === "skipped")).toBe(true);
        expect(logs.some(l => l.status === "error")).toBe(false);
      });
    }
  }

  test("healthy control: a real enrichment result logs success", async () => {
    const run = async (): Promise<EnrichOutcome> => ({ candidates: 1, searched: 1, enriched: 1, details: [{ vin: PLAID, fields: ["price"], dealerUrl: null }] });
    const handler = createFetchHandler(deps({ runEnrichment: run }));
    await handler(post("/api/enrich"));
    await waitIdle(handler);
    expect(getScraperLogs(10).filter(l => l.type === "enrich").map(l => l.status)).toEqual(["success"]);
  });

  test("re-check of a VIN no scraper returns marks nothing sold and starts no enrichment", async () => {
    upsertListings([listing()]);
    const stubs: ScraperDef[] = [{ name: "Stub Tesla", key: "tesla", timeout: 5000, fn: async () => [] }];
    const messages: string[] = [];
    const handler = createFetchHandler(deps({
      refreshVins: (vins, onProgress, onStatus) => refreshVins(vins, (m) => { messages.push(m); onProgress?.(m); }, onStatus, { scrapers: stubs, edmundsVdp: notCalled }),
    }));
    await handler(post("/api/refresh", { vins: [{ vin: PLAID, year: 2024, source: "tesla" }] }));
    await waitIdle(handler);
    expect(row().possiblySold).toBeNull();
    expect(row().isActive).toBe(1);
    expect(messages.some(m => m.includes(`${PLAID}: not found (unchecked)`))).toBe(true);
    const log = getScraperLogs(10).find(l => l.type === "rescrape")!;
    expect(log.status).toBe("empty");
    expect(log.errorMessage).toContain("not found (unchecked)");
  });
});
