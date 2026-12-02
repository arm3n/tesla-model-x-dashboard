// Phase 3a API tests. In-process with stub runners and temp DBs; one subprocess for the bind check.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir, networkInterfaces } from "os";
import { join, resolve } from "path";
import {
  getDb, closeDb, upsertListings, insertScraperLog, saveEnrichment, applyEnrichmentCache,
  applyListingOverrides,
} from "../src/db.ts";
import { refresh, type ScraperDef } from "../scripts/refresh.ts";
import { createFetchHandler, parseLimit, type FetchHandlerDeps } from "../src/server.ts";
import type { Listing, RawListing } from "../src/scraper/types.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-api-"));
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

const VIN = "7SAXCBE60RF000001"; // 2024 Plaid 6-seat
const ORIGINAL_URL = "https://tesla.example/car";

function listing(over: Partial<Listing> = {}): Listing {
  const now = new Date().toISOString();
  return {
    vin: VIN, source: "tesla", url: ORIGINAL_URL, price: 80000, mileage: 10000, year: 2024, trim: "Plaid",
    exteriorColor: "Red", interiorColor: "White", seatCount: 6, hw4Status: "confirmed", dealerName: "Tesla",
    dealerLocation: "Fremont, CA", imageUrl: "https://img.example/1.jpg", listedDate: null, firstSeen: now,
    lastSeen: now, isActive: true, titleStatus: "clean", accidentHistory: "clean", completenessScore: 12,
    urlVerified: true, ...over,
  };
}
function raw(over: Partial<RawListing> = {}): RawListing {
  return {
    vin: VIN, source: "tesla", url: ORIGINAL_URL, price: 80000, mileage: 10000, year: 2024, trim: "Plaid",
    exteriorColor: "Red", interiorColor: "White", seatCount: 6, dealerName: "Tesla", dealerLocation: "CA",
    imageUrl: "https://img.example/scraped.jpg", listedDate: null, titleStatus: "salvage", accidentHistory: "clean",
    ...over,
  };
}
const row = (vin = VIN): any => getDb().prepare("SELECT * FROM listings WHERE vin = ?").get(vin);

let refreshCalls = 0;
const notCalled = async (): Promise<never> => { throw new Error("runner should not be called"); };
function handler(over: Partial<FetchHandlerDeps> = {}) {
  return createFetchHandler({
    refresh: (async () => { refreshCalls++; return { total: 0, filtered: 0 } as any; }) as any,
    refreshVins: notCalled as any, runEnrichment: notCalled as any, runEnrichmentForVins: notCalled as any,
    ...over,
  });
}
function req(method: string, path: string, body?: string | object): Request {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    init.headers = { "Content-Type": "application/json" };
  }
  return new Request(`http://localhost${path}`, init);
}
async function waitIdle(h: (r: Request) => Promise<Response>) {
  for (let i = 0; i < 200; i++) {
    const p = await (await h(req("GET", "/api/refresh/progress"))).json() as any;
    if (!p.inProgress) return;
    await Bun.sleep(5);
  }
  throw new Error("job did not finish");
}
const stubRefresh = (raws: RawListing[]) => refresh(() => {}, undefined, undefined, {
  scrapers: [{ name: "Stub", key: "tesla", timeout: 5000, fn: async () => raws } as ScraperDef],
});

// ---------------------------------------------------------------------------
describe("JSON input", () => {
  const routes: [string, string][] = [
    ["POST", "/api/exclude"], ["DELETE", "/api/exclude"], ["POST", "/api/hw4"],
    ["POST", "/api/url-override"], ["DELETE", "/api/url-override"],
    ["POST", "/api/favorite"], ["DELETE", "/api/favorite"], ["PATCH", "/api/listing"],
    ["DELETE", "/api/listing-overrides"], ["POST", "/api/enrich-vins"], ["POST", "/api/refresh"],
  ];
  for (const [method, path] of routes) {
    test(`${method} ${path} returns 400 for malformed and non-object bodies`, async () => {
      const h = handler();
      for (const bad of ["{not json", "[1,2]", "null", "\"text\"", "42"]) {
        const res = await h(req(method, path, bad));
        expect(res.status).toBe(400);
      }
    });
  }
  test("an empty-body refresh is accepted and calls the runner", async () => {
    refreshCalls = 0;
    const h = handler();
    const res = await h(req("POST", "/api/refresh"));
    expect(res.status).toBe(200);
    await waitIdle(h);
    expect(refreshCalls).toBe(1);
  });
  test("a malformed refresh body does not start a job", async () => {
    refreshCalls = 0;
    const h = handler();
    expect((await h(req("POST", "/api/refresh", "{oops"))).status).toBe(400);
    expect(refreshCalls).toBe(0);
  });
  test("an invalid ?limit falls back to the default", async () => {
    expect([parseLimit(null), parseLimit("abc"), parseLimit("-5"), parseLimit("0"), parseLimit("1.5"), parseLimit("5"), parseLimit("99999")])
      .toEqual([100, 100, 100, 100, 100, 5, 1000]);
    for (let i = 0; i < 120; i++) {
      insertScraperLog({ refreshId: `r${i}`, source: "Stub", status: "success", rawCount: 1, dedupedCount: 1, filteredCount: 1, errorMessage: null, durationMs: 1, timestamp: new Date(1_700_000_000_000 + i).toISOString(), type: "refresh" });
    }
    const h = handler();
    const n = async (q: string) => ((await (await h(req("GET", `/api/scraper-logs${q}`))).json()) as any).logs.length;
    expect(await n("?limit=abc")).toBe(100);
    expect(await n("?limit=-1")).toBe(100);
    expect(await n("?limit=7")).toBe(7);
  });
  test("static files cannot escape the public folder", async () => {
    const h = handler();
    for (const p of ["/%2e%2e/package.json", "/..%2fpackage.json", "/%E0%A4%A"]) {
      expect((await h(req("GET", p))).status).toBe(404);
    }
    expect((await h(req("GET", "/"))).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe("URL scheme", () => {
  for (const bad of ["javascript:alert(1)", "data:text/html,hi", "ftp://x.example/a", "/relative", "not a url"]) {
    test(`url override rejects ${bad}`, async () => {
      upsertListings([listing()]);
      const res = await handler()(req("POST", "/api/url-override", { vin: VIN, url: bad }));
      expect(res.status).toBe(400);
      expect(row().url).toBe(ORIGINAL_URL);
    });
    test(`imageUrl edit rejects ${bad}`, async () => {
      upsertListings([listing()]);
      const res = await handler()(req("PATCH", "/api/listing", { vin: VIN, fields: { imageUrl: bad } }));
      expect(res.status).toBe(400);
      expect(row().imageUrl).toBe("https://img.example/1.jpg");
    });
  }
  test("http and https are accepted on both routes", async () => {
    upsertListings([listing()]);
    const h = handler();
    expect((await h(req("POST", "/api/url-override", { vin: VIN, url: "https://dealer.example/car" }))).status).toBe(200);
    expect((await h(req("PATCH", "/api/listing", { vin: VIN, fields: { imageUrl: "http://img.example/2.jpg" } }))).status).toBe(200);
    expect(row().url).toBe("https://dealer.example/car");
    expect(row().imageUrl).toBe("http://img.example/2.jpg");
  });
  test("other field types are checked", async () => {
    upsertListings([listing()]);
    const h = handler();
    expect((await h(req("PATCH", "/api/listing", { vin: VIN, fields: { price: "cheap" } }))).status).toBe(400);
    expect((await h(req("PATCH", "/api/listing", { vin: VIN, fields: { interiorColor: 5 } }))).status).toBe(400);
    expect((await h(req("PATCH", "/api/listing", { vin: VIN, fields: { seatCount: 0 } }))).status).toBe(400);
    expect(row().price).toBe(80000);
  });
});

// ---------------------------------------------------------------------------
describe("overrides", () => {
  test("an imageUrl override survives a stubbed refresh", async () => {
    upsertListings([listing()]);
    await handler()(req("PATCH", "/api/listing", { vin: VIN, fields: { imageUrl: "https://img.example/mine.jpg" } }));
    await stubRefresh([raw({ titleStatus: "clean" })]);
    expect(row().imageUrl).toBe("https://img.example/mine.jpg");
  });

  test("URL reset after several edits restores the first original", async () => {
    upsertListings([listing()]);
    const h = handler();
    await h(req("POST", "/api/url-override", { vin: VIN, url: "https://a.example/1" }));
    await h(req("POST", "/api/url-override", { vin: VIN, url: "https://a.example/2" }));
    const res = await (await h(req("DELETE", "/api/url-override", { vin: VIN }))).json() as any;
    expect(res.restored).toBe(true);
    expect(row().url).toBe(ORIGINAL_URL);
  });

  test("field reset after several edits restores exactly the edited keys", async () => {
    upsertListings([listing()]);
    const h = handler();
    await h(req("PATCH", "/api/listing", { vin: VIN, fields: { interiorColor: "Cream" } }));
    await h(req("PATCH", "/api/listing", { vin: VIN, fields: { interiorColor: "Tan", price: 75000 } }));
    getDb().prepare("UPDATE listings SET exteriorColor = 'Blue' WHERE vin = ?").run(VIN); // not an edit
    const res = await (await h(req("DELETE", "/api/listing-overrides", { vin: VIN }))).json() as any;
    expect(res.originalStored).toBe(true);
    expect(res.restored.sort()).toEqual(["interiorColor", "price"]);
    expect([row().interiorColor, row().price, row().exteriorColor]).toEqual(["White", 80000, "Blue"]);
  });

  test("legacy URL row: removal deletes it, keeps the url and says the original was not stored", async () => {
    upsertListings([listing({ url: "https://legacy.example/x" })]);
    getDb().prepare("INSERT INTO url_overrides (vin, url, updatedAt) VALUES (?, ?, ?)").run(VIN, "https://legacy.example/x", "2026-02-01T00:00:00Z");
    const res = await (await handler()(req("DELETE", "/api/url-override", { vin: VIN }))).json() as any;
    expect([res.removed, res.restored]).toEqual([true, false]);
    expect(res.message).toContain("not stored");
    expect(row().url).toBe("https://legacy.example/x");
    expect(getDb().prepare("SELECT COUNT(*) n FROM url_overrides").get()).toEqual({ n: 0 });
  });

  test("legacy field row: non-null columns still apply; reset says the original was not stored", async () => {
    upsertListings([listing()]);
    getDb().prepare("INSERT INTO listing_overrides (vin, interiorColor, updatedAt) VALUES (?, '?', '2026-02-18T23:30:07Z')").run(VIN);
    applyListingOverrides();
    expect(row().interiorColor).toBe("?");
    const res = await (await handler()(req("DELETE", "/api/listing-overrides", { vin: VIN }))).json() as any;
    expect([res.removed, res.originalStored]).toEqual([true, false]);
    expect(res.message).toContain("not stored");
    expect(row().interiorColor).toBe("?");
  });

  test("a new edit on a legacy row keeps the legacy key and records the new key's original", async () => {
    upsertListings([listing()]);
    getDb().prepare("INSERT INTO listing_overrides (vin, interiorColor, updatedAt) VALUES (?, 'Cream', '2026-02-18T23:30:07Z')").run(VIN);
    applyListingOverrides();
    await handler()(req("PATCH", "/api/listing", { vin: VIN, fields: { price: 70000 } }));
    applyListingOverrides();
    expect([row().interiorColor, row().price]).toEqual(["Cream", 70000]);
    const res = await (await handler()(req("DELETE", "/api/listing-overrides", { vin: VIN }))).json() as any;
    expect(res.restored).toEqual(["price"]);
    expect(row().price).toBe(80000);
  });
});

// ---------------------------------------------------------------------------
describe("photo and title clearing", () => {
  for (const cleared of [null, ""]) {
    test(`a photo cleared with ${JSON.stringify(cleared)} stays cleared after a refresh and after enrichment`, async () => {
      upsertListings([listing()]);
      const res = await handler()(req("PATCH", "/api/listing", { vin: VIN, fields: { imageUrl: cleared } }));
      expect(res.status).toBe(200);
      expect(row().imageUrl).toBeNull();
      await stubRefresh([raw({ titleStatus: "clean" })]);
      expect(row().imageUrl).toBeNull();
      saveEnrichment(VIN, { imageUrl: "https://img.example/enriched.jpg" });
      applyEnrichmentCache();
      applyListingOverrides();
      expect(row().imageUrl).toBeNull();
    });
  }
  test("a title cleared to null stays cleared after a refresh", async () => {
    upsertListings([listing()]);
    expect((await handler()(req("PATCH", "/api/listing", { vin: VIN, fields: { titleStatus: null } }))).status).toBe(200);
    expect(row().titleStatus).toBeNull();
    await stubRefresh([raw({ titleStatus: "salvage" })]);
    expect(row().titleStatus).toBeNull();
  });
  test("a text field cleared with \"\" stays \"\"", async () => {
    upsertListings([listing()]);
    expect((await handler()(req("PATCH", "/api/listing", { vin: VIN, fields: { interiorColor: null } }))).status).toBe(200);
    await stubRefresh([raw({ titleStatus: "clean" })]);
    expect(row().interiorColor).toBe("");
  });
});

// ---------------------------------------------------------------------------
describe("listings and sources", () => {
  test("/api/listings reports staleCount for cars hidden only by the 14-day window", async () => {
    const old = new Date(Date.now() - 20 * 86400000).toISOString();
    upsertListings([
      listing({ lastSeen: old }),
      listing({ vin: "7SAXCBE61RF000002", lastSeen: old, interiorColor: "Black" }), // fails another rule too
      listing({ vin: "7SAXCBE62RF000003" }), // fresh
    ]);
    const body = await (await handler()(req("GET", "/api/listings"))).json() as any;
    expect(body.count).toBe(1);
    expect(body.staleCount).toBe(1);
  });
  test("/api/sources uses each source's latest refresh log, with no 5-source threshold", async () => {
    const log = (source: string, rawCount: number, ts: string, type: "refresh" | "rescrape") =>
      insertScraperLog({ refreshId: `${source}-${ts}`, source, status: "success", rawCount, dedupedCount: 0, filteredCount: 0, errorMessage: null, durationMs: 1, timestamp: ts, type });
    log("Edmunds", 10, "2026-03-01T00:00:00Z", "refresh");
    log("Edmunds", 12, "2026-03-02T00:00:00Z", "refresh");
    log("Edmunds", 1, "2026-03-03T00:00:00Z", "rescrape");
    log("TrueCar", 7, "2026-03-01T00:00:00Z", "refresh");
    const body = await (await handler()(req("GET", "/api/sources"))).json() as any;
    expect(body.rawBySrc.edmunds).toBe(12);
    expect(body.rawBySrc.truecar).toBe(7);
    expect(body.rawBySrc.tesla).toBe(0);
  });

  test("/api/sources lists disabled sources by API name with their reason", async () => {
    const fn = async () => [] as RawListing[];
    const scrapers: ScraperDef[] = [
      { name: "Stub CG", key: "carGurus", timeout: 1, fn, enabled: false, disabledReason: "Blocked by test" },
      { name: "Stub AT", key: "autotrader", timeout: 1, fn, enabled: false },
      { name: "Stub Tesla", key: "tesla", timeout: 1, fn },
    ];
    const body = await (await handler({ scrapers })(req("GET", "/api/sources"))).json() as any;
    expect(body.disabled).toEqual({ cargurus: "Blocked by test", autotrader: "Disabled" });
    const none = await (await handler({ scrapers: [scrapers[2]!] })(req("GET", "/api/sources"))).json() as any;
    expect(none.disabled).toEqual({});
    const real = await (await handler()(req("GET", "/api/sources"))).json() as any;
    expect(real.disabled).toEqual({ cargurus: "Blocked by a DataDome captcha (search page 403 in a nodriver browser; scraper request 406; checked 2026-12-02)" });
  });

  test("the re-check done message reports skipped (source disabled) apart from not found (unchecked)", async () => {
    const A = "7SAXCBE60RF000011", B = "7SAXCBE60RF000012", C = "7SAXCBE60RF000013";
    const h = handler({
      refreshVins: async () => ({
        updated: 1,
        outcomes: new Map([[A, "unchecked"], [B, "unchecked"], [C, "found"]] as const),
        disabledVins: [A],
      }),
    });
    await h(req("POST", "/api/refresh", { vins: [{ vin: A, source: "cargurus" }, { vin: B, source: "tesla" }, { vin: C, source: "tesla" }] }));
    await waitIdle(h);
    const p = await (await h(req("GET", "/api/refresh/progress"))).json() as any;
    const done = p.entries.find((e: any) => e.type === "done")!.msg;
    expect(done).toBe("Done! Re-scraped 1 listing(s) — 1 skipped (source disabled) — 1 not found (unchecked)");
  });
});

// ---------------------------------------------------------------------------
describe("binding", () => {
  test("the server binds 127.0.0.1 by default", async () => {
    const port = 39000 + Math.floor(Math.random() * 1000);
    const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../src/server.ts")], {
      env: { ...process.env, PORT: String(port), HOST: "", DASHBOARD_DB: join(TMP, "bind.db"), BRAVE_API_KEY: "" },
      stdout: "pipe", stderr: "pipe",
    });
    try {
      let ok = false;
      for (let i = 0; i < 100 && !ok; i++) {
        try { ok = (await fetch(`http://127.0.0.1:${port}/`)).status === 200; } catch { await Bun.sleep(50); }
      }
      expect(ok).toBe(true);
      const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal);
      if (lan) {
        let reached = false;
        try { await fetch(`http://${lan.address}:${port}/`, { signal: AbortSignal.timeout(1500) }); reached = true; } catch {}
        expect(reached).toBe(false);
      }
    } finally {
      proc.kill();
      await proc.exited;
    }
  }, 15000);
});
