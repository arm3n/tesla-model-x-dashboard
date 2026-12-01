// Phase 4e eBay tests. Fake API only (injected fetch); temp DBs; no network.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb, getScraperLogs } from "../src/db.ts";
import { refresh, type ScraperDef } from "../scripts/refresh.ts";
import { scrapeEbayMotors, type EbayDeps } from "../src/scraper/ebay-motors.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-ebay-"));
let dbCounter = 0;
let clientCounter = 0;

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
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/**
 * Fake eBay: `total` items, `pageSize` per search page. `onSearch(page)` and
 * `onDetail(i)` can return a Response (or throw) to override that request.
 */
function fakeApi(total: number, pageSize: number, opts: {
  onSearch?: (page: number) => Response | null;
  onDetail?: (i: number) => Response | null;
  onToken?: () => Response | null;
} = {}) {
  const calls = { token: 0, search: 0, detail: 0 };
  const fetch: EbayDeps["fetch"] = async (url) => {
    if (url.includes("/oauth2/token")) {
      calls.token++;
      return opts.onToken?.() ?? json({ access_token: "tok", expires_in: 7200 });
    }
    if (url.includes("/item_summary/search")) {
      const page = ++calls.search;
      const override = opts.onSearch?.(page);
      if (override) return override;
      const start = (page - 1) * pageSize;
      const n = Math.max(0, Math.min(pageSize, total - start));
      const items = Array.from({ length: n }, (_, k) => ({
        itemId: `item-${start + k}`, title: "2023 Tesla Model X Plaid", price: { value: "70000.00", currency: "USD" },
      }));
      return json({ total, offset: start, limit: pageSize, itemSummaries: items, next: start + n < total ? "more" : undefined });
    }
    calls.detail++;
    const i = Number(url.split("item-")[1]);
    const override = opts.onDetail?.(i);
    if (override) return override;
    return json({ localizedAspects: [{ name: "VIN", value: vinAt(i) }, { name: "Year", value: "2023" }, { name: "Mileage", value: "1,000" }] });
  };
  // A fresh client id per fake keeps the module's token cache from leaking between tests.
  const deps: EbayDeps = { fetch, sleep: async () => {}, clientId: `test-${++clientCounter}`, clientSecret: "s" };
  return { calls, deps };
}

describe("scrapeEbayMotors", () => {
  test("healthy run: every item is streamed and returned", async () => {
    const api = fakeApi(35, 200);
    const streamed: string[] = [];
    const r = await scrapeEbayMotors(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps);
    expect(r.length).toBe(35);
    expect(streamed.length).toBe(35);
  });

  test("a failed detail request throws after streaming the rest", async () => {
    const api = fakeApi(25, 200, { onDetail: (i) => (i === 3 ? new Response("err", { status: 500 }) : null) });
    const streamed: string[] = [];
    const err = await scrapeEbayMotors(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps).catch((e) => e);
    expect(String(err)).toContain("1 of 25 detail requests failed");
    expect(streamed.length).toBe(24);
  });

  test("a search error on page 2 keeps page 1's cars, then throws", async () => {
    const api = fakeApi(400, 200, { onSearch: (p) => (p === 2 ? new Response("down", { status: 503 }) : null) });
    const streamed: string[] = [];
    const err = await scrapeEbayMotors(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps).catch((e) => e);
    expect(String(err)).toContain("Search API error 503 on page 2");
    expect(streamed.length).toBe(200);
  });

  test("a search error on page 1 throws", async () => {
    const api = fakeApi(10, 200, { onSearch: () => new Response("quota", { status: 429 }) });
    await expect(scrapeEbayMotors(undefined, undefined, api.deps)).rejects.toThrow(/Search API error 429 on page 1/);
  });

  test("an OAuth failure throws", async () => {
    const api = fakeApi(10, 200, { onToken: () => new Response("bad", { status: 401 }) });
    await expect(scrapeEbayMotors(undefined, undefined, api.deps)).rejects.toThrow(/OAuth failed \(401\)/);
  });

  test("missing credentials throw instead of reporting an empty run", async () => {
    const api = fakeApi(10, 200);
    await expect(scrapeEbayMotors(undefined, undefined, { ...api.deps, clientSecret: undefined })).rejects.toThrow(/EBAY_CLIENT_ID/);
    expect(api.calls.token).toBe(0);
  });
});

describe("eBay through refresh()", () => {
  const def = (deps: EbayDeps): ScraperDef => ({
    name: "eBay Motors", key: "ebay", timeout: 5000,
    fn: (onProgress, onPartial) => scrapeEbayMotors(onProgress, onPartial, deps),
  });
  const count = () => (getDb().prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n;
  const status = () => getScraperLogs(5).find((l) => l.source === "eBay Motors")!;

  test("page 1 succeeds, page 2 fails: page-1 cars are saved and the log says error", async () => {
    const api = fakeApi(400, 200, { onSearch: (p) => (p === 2 ? new Response("down", { status: 503 }) : null) });
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(200);
    const log = status();
    expect(log.status).toBe("error");
    expect(log.rawCount).toBe(200);
    expect(log.errorMessage).toContain("503");
  });

  test("healthy control: a full run logs success", async () => {
    const api = fakeApi(30, 200);
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(30);
    expect(status().status).toBe("success");
  });
});
