// Phase 4a MarketCheck tests. Fake API only (injected fetch); temp DBs; no network.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb, getScraperLogs } from "../src/db.ts";
import { refresh, type ScraperDef } from "../scripts/refresh.ts";
import { scrapeMarketCheck, MAX_PAGES, type MarketCheckDeps } from "../src/scraper/marketcheck.ts";
import { ScraperIncompleteError } from "../src/scraper/types.ts";
import { MODEL_YEAR_RANGE } from "../src/scraper/model-years.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-marketcheck-"));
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

const vinAt = (i: number) => `7SAXCBE60PF${String(i).padStart(6, "0")}`; // Plaid (position 8 = 6)

const item = (i: number) => ({
  vin: vinAt(i), heading: "2023 Tesla Model X Plaid", price: 70000 + i, miles: 1000, exterior_color: "Red",
  interior_color: "White", vdp_url: `https://dealer.example/${i}`, dealer: { name: "D", city: "LA", state: "CA" },
  build: { year: 2023, make: "Tesla", model: "Model X", trim: "Plaid", std_seating: "6", body_type: "SUV" },
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/**
 * Fake MarketCheck: `total` cars, at most `pageRows` per page whatever `rows` asks for.
 * `onPage(page)` can return a Response to override that page (errors, repeats).
 */
function fakeApi(total: number, pageRows: number, onPage?: (page: number, start: number) => Response | null) {
  const calls: { start: number; rows: number; signal: boolean; years: string | null }[] = [];
  const fetch: MarketCheckDeps["fetch"] = async (url, init) => {
    const q = new URL(url).searchParams;
    const start = Number(q.get("start"));
    const rows = Number(q.get("rows"));
    calls.push({ start, rows, signal: init?.signal instanceof AbortSignal, years: q.get("year_range") });
    const override = onPage?.(calls.length, start);
    if (override) return override;
    const n = Math.max(0, Math.min(pageRows, rows, total - start));
    return json({ num_found: total, listings: Array.from({ length: n }, (_, k) => item(start + k)) });
  };
  return { calls, deps: { fetch, sleep: async () => {}, apiKey: "test-key" } as MarketCheckDeps };
}

describe("scrapeMarketCheck paging", () => {
  test("10-row pages yield all 351 listings (offset follows rows returned)", async () => {
    const api = fakeApi(351, 10);
    const streamed: string[] = [];
    const r = await scrapeMarketCheck(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps);
    expect(r.length).toBe(351);
    expect(new Set(r.map((x) => x.vin)).size).toBe(351);
    expect(streamed.length).toBe(351);
    expect(api.calls.length).toBe(36);
    expect(api.calls.map((c) => c.start).slice(0, 3)).toEqual([0, 10, 20]);
    expect(api.calls.every((c) => c.signal)).toBe(true); // each fetch has a timeout signal
    expect(api.calls.every((c) => c.years === MODEL_YEAR_RANGE)).toBe(true);
  });

  test("healthy control: full 100-row pages", async () => {
    const api = fakeApi(250, 100);
    const r = await scrapeMarketCheck(undefined, undefined, api.deps);
    expect(r.length).toBe(250);
    expect(api.calls.map((c) => c.start)).toEqual([0, 100, 200]);
  });

  test("an empty page before num_found stops with ScraperIncompleteError, after streaming", async () => {
    const api = fakeApi(500, 100, (page) => (page === 3 ? json({ num_found: 500, listings: [] }) : null));
    const streamed: string[] = [];
    const err = await scrapeMarketCheck(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(err)).toContain("offset 200 of 500");
    expect(streamed.length).toBe(200);
    expect(api.calls.length).toBe(3);
  });

  test("a page with no new VINs before num_found stops with ScraperIncompleteError", async () => {
    const api = fakeApi(500, 100, (page) => (page === 2 ? json({ num_found: 500, listings: [item(0), item(1)] }) : null));
    const streamed: string[] = [];
    const err = await scrapeMarketCheck(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(streamed.length).toBe(100);
    expect(api.calls.length).toBe(2);
  });

  // Repeated rows never count toward the total: the stop test uses the
  // stopping page's own offset (100), so 100 < 200 is incomplete.
  test.each([200, 150])("total %p: page 2 repeats page 1's 100 cars -> incomplete", async (total) => {
    const page1 = Array.from({ length: 100 }, (_, k) => item(k));
    const api = fakeApi(total, 100, (page) => (page === 2 ? json({ num_found: total, listings: page1 }) : null));
    const err = await scrapeMarketCheck(undefined, undefined, api.deps).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(err)).toContain(`offset 100 of ${total}`);
  });

  test("num_found 0 on page 1 is an empty run, not incomplete", async () => {
    const api = fakeApi(0, 100);
    const r = await scrapeMarketCheck(undefined, undefined, api.deps);
    expect(r.length).toBe(0);
    expect(api.calls.length).toBe(1);
  });

  test(`stops at ${MAX_PAGES} pages with ScraperIncompleteError, after streaming them`, async () => {
    const api = fakeApi(100_000, 10);
    const streamed: string[] = [];
    const err = await scrapeMarketCheck(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(api.calls.length).toBe(MAX_PAGES);
    expect(streamed.length).toBe(MAX_PAGES * 10);
  });

  test("an exact final page at the cap is complete, not incomplete", async () => {
    const api = fakeApi(MAX_PAGES * 10, 10);
    const r = await scrapeMarketCheck(undefined, undefined, api.deps);
    expect(r.length).toBe(MAX_PAGES * 10);
  });

  test("an HTTP error on page 1 throws", async () => {
    const api = fakeApi(100, 100, () => new Response("quota", { status: 429 }));
    await expect(scrapeMarketCheck(undefined, undefined, api.deps)).rejects.toThrow(/API error 429 on page 1/);
  });

  test("a missing API key throws instead of reporting an empty run", async () => {
    const api = fakeApi(100, 100);
    await expect(scrapeMarketCheck(undefined, undefined, { ...api.deps, apiKey: undefined })).rejects.toThrow(/MARKETCHECK_API_KEY/);
    expect(api.calls.length).toBe(0);
  });
});

describe("MarketCheck through refresh()", () => {
  const def = (deps: MarketCheckDeps): ScraperDef => ({
    name: "MarketCheck", key: "marketcheck", timeout: 5000,
    fn: (onProgress, onPartial) => scrapeMarketCheck(onProgress, onPartial, deps),
  });
  const count = () => (getDb().prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n;
  const status = () => getScraperLogs(5).find((l) => l.source === "MarketCheck")!;

  test("page 1 succeeds, page 2 fails: page-1 cars are saved and the log says error", async () => {
    const api = fakeApi(300, 100, (page) => (page === 2 ? new Response("down", { status: 503 }) : null));
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(100);
    const log = status();
    expect(log.status).toBe("error");
    expect(log.rawCount).toBe(100);
    expect(log.errorMessage).toContain("503");
  });

  test("total 200, page 2 repeats page 1: 100 cars saved and the log says incomplete", async () => {
    const page1 = Array.from({ length: 100 }, (_, k) => item(k));
    const api = fakeApi(200, 100, (page) => (page === 2 ? json({ num_found: 200, listings: page1 }) : null));
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(100);
    expect(status().status).toBe("incomplete");
    expect(status().rawCount).toBe(100);
  });

  test("empty page 2 before total: page-1 cars saved and the log says incomplete", async () => {
    const api = fakeApi(300, 100, (page) => (page === 2 ? json({ num_found: 300, listings: [] }) : null));
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(100);
    expect(status().status).toBe("incomplete");
  });

  test("healthy control through refresh(): a complete run logs success", async () => {
    const api = fakeApi(250, 100);
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(250);
    expect(status().status).toBe("success");
  });

  test("zero results through refresh() log empty", async () => {
    const api = fakeApi(0, 100);
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(status().status).toBe("empty");
  });

  test("page cap: streamed cars are saved and the log says incomplete", async () => {
    const api = fakeApi(100_000, 2);
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(MAX_PAGES * 2);
    expect(status().status).toBe("incomplete");
  });

  test("healthy control: a full run logs success", async () => {
    const api = fakeApi(120, 50);
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(120);
    expect(status().status).toBe("success");
    expect(status().rawCount).toBe(120);
  });
});
