// Phase 4b Auto.dev tests. Fake API only (injected fetch); temp DBs; no network.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb, getScraperLogs } from "../src/db.ts";
import { refresh, type ScraperDef } from "../scripts/refresh.ts";
import { scrapeAutoDev, MAX_PAGES, type AutoDevDeps } from "../src/scraper/auto-dev.ts";
import { ScraperIncompleteError } from "../src/scraper/types.ts";
import { MODEL_YEAR_RANGE } from "../src/scraper/model-years.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-autodev-"));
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

const item = (i: number, used = true) => ({
  vin: vinAt(i),
  vehicle: { vin: vinAt(i), year: 2023, make: "Tesla", model: "Model X", trim: "Plaid", exteriorColor: "Red", interiorColor: "White" },
  retailListing: { vdp: `https://dealer.example/${i}`, price: 70000 + i, used, miles: 1000, dealer: "D", city: "LA", state: "CA" },
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/**
 * Fake Auto.dev: `total` cars, at most `pageRows` per page (1-based `page` param).
 * `onPage(page)` can return a Response to override that page (errors, repeats).
 */
function fakeApi(total: number, pageRows: number, onPage?: (page: number) => Response | null) {
  const calls: { page: number; signal: boolean; years: string | null }[] = [];
  const fetch: AutoDevDeps["fetch"] = async (url, init) => {
    const q = new URL(url).searchParams;
    const page = Number(q.get("page"));
    calls.push({ page, signal: init?.signal instanceof AbortSignal, years: q.get("vehicle.year") });
    const override = onPage?.(page);
    if (override) return override;
    const start = (page - 1) * pageRows;
    const n = Math.max(0, Math.min(pageRows, total - start));
    return json({ data: Array.from({ length: n }, (_, k) => item(start + k)) });
  };
  return { calls, deps: { fetch, sleep: async () => {}, apiKey: "test-key" } as AutoDevDeps };
}

describe("scrapeAutoDev paging", () => {
  test("short pages do not end the run: pages until an empty page", async () => {
    const api = fakeApi(95, 10); // 10-row pages although 100 were asked for
    const streamed: string[] = [];
    const r = await scrapeAutoDev(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps);
    expect(r.length).toBe(95);
    expect(streamed.length).toBe(95);
    expect(api.calls.map((c) => c.page)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(api.calls.every((c) => c.signal)).toBe(true);
    expect(api.calls.every((c) => c.years === MODEL_YEAR_RANGE)).toBe(true);
  });

  test("healthy control: full 100-row pages", async () => {
    const api = fakeApi(250, 100);
    const r = await scrapeAutoDev(undefined, undefined, api.deps);
    expect(r.length).toBe(250);
    expect(api.calls.length).toBe(4);
  });

  test("stops on a page with no new raw VINs", async () => {
    const api = fakeApi(500, 100, (page) => (page === 2 ? json({ data: [item(0), item(1)] }) : null));
    const r = await scrapeAutoDev(undefined, undefined, api.deps);
    expect(r.length).toBe(100);
    expect(api.calls.length).toBe(2);
  });

  test("a page of only new-car rows counts as new VINs and paging continues", async () => {
    const api = fakeApi(300, 100, (page) =>
      page === 2 ? json({ data: Array.from({ length: 100 }, (_, k) => item(100 + k, false)) }) : null,
    );
    const r = await scrapeAutoDev(undefined, undefined, api.deps);
    expect(r.length).toBe(200); // pages 1 and 3; page 2's new cars are filtered out
    expect(api.calls.length).toBe(4);
  });

  test(`stops at ${MAX_PAGES} pages with ScraperIncompleteError, after streaming them`, async () => {
    const api = fakeApi(100_000, 5);
    const streamed: string[] = [];
    const err = await scrapeAutoDev(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(api.calls.length).toBe(MAX_PAGES);
    expect(streamed.length).toBe(MAX_PAGES * 5);
  });

  test("an HTTP error on page 1 throws", async () => {
    const api = fakeApi(100, 100, () => new Response("quota", { status: 429 }));
    await expect(scrapeAutoDev(undefined, undefined, api.deps)).rejects.toThrow(/API error 429 on page 1/);
  });

  test("a missing API key throws instead of reporting an empty run", async () => {
    const api = fakeApi(100, 100);
    await expect(scrapeAutoDev(undefined, undefined, { ...api.deps, apiKey: undefined })).rejects.toThrow(/AUTO_DEV_API_KEY/);
    expect(api.calls.length).toBe(0);
  });
});

describe("Auto.dev through refresh()", () => {
  const def = (deps: AutoDevDeps): ScraperDef => ({
    name: "Auto.dev", key: "autoDev", timeout: 5000,
    fn: (onProgress, onPartial) => scrapeAutoDev(onProgress, onPartial, deps),
  });
  const count = () => (getDb().prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n;
  const status = () => getScraperLogs(5).find((l) => l.source === "Auto.dev")!;

  test("page 1 succeeds, page 2 fails: page-1 cars are saved and the log says error", async () => {
    const api = fakeApi(300, 100, (page) => (page === 2 ? new Response("down", { status: 503 }) : null));
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(100);
    const log = status();
    expect(log.status).toBe("error");
    expect(log.rawCount).toBe(100);
    expect(log.errorMessage).toContain("503");
  });

  test("page cap: streamed cars are saved and the log says incomplete", async () => {
    const api = fakeApi(100_000, 1);
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(MAX_PAGES);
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
