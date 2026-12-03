// Phase 4e eBay tests. Fake API only (injected fetch); temp DBs; no network.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb, getScraperLogs } from "../src/db.ts";
import { ScraperIncompleteError } from "../src/scraper/types.ts";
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
  vinOf?: (i: number) => string;
  yearOf?: (i: number) => string;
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
    const vin = opts.vinOf?.(i) ?? vinAt(i);
    const year = opts.yearOf?.(i) ?? "2023";
    return json({ localizedAspects: [{ name: "VIN", value: vin }, { name: "Year", value: year }, { name: "Mileage", value: "1,000" }] });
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

  test("each search page's cars are streamed before the next search request", async () => {
    const order: string[] = [];
    const api = fakeApi(400, 200);
    const fetch: EbayDeps["fetch"] = async (url, init) => {
      if (url.includes("/item_summary/search")) order.push("search");
      return api.deps.fetch(url, init);
    };
    await scrapeEbayMotors(undefined, (b) => order.push(`stream:${b.length}`), { ...api.deps, fetch });
    const secondSearch = order.indexOf("search", 1);
    expect(order.slice(0, secondSearch).filter((x) => x.startsWith("stream")).length).toBe(20); // 200 cars in batches of 10
  });

  test.each([
    ["a network error", () => { throw new Error("ECONNRESET"); }, /Search request failed on page 2: ECONNRESET/],
    ["bad JSON", () => new Response("<html>oops</html>", { status: 200 }), /Search request failed on page 2/],
    ["a null body", () => json(null), /page 2 returned a non-object body/],
    ["an array body", () => json([]), /page 2 returned a non-object body/],
    ["non-list itemSummaries", () => json({ total: 400, itemSummaries: "bad" }), /page 2 returned itemSummaries that is not a list/],
  ])("%s on search page 2 keeps page 1's cars, then throws", async (_name, page2, re) => {
    const api = fakeApi(400, 200, { onSearch: (p) => (p === 2 ? (page2 as () => Response)() : null) });
    const streamed: string[] = [];
    const err = await scrapeEbayMotors(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ScraperIncompleteError);
    expect(String(err)).toMatch(re as RegExp);
    expect(streamed.length).toBe(200);
  });

  test.each([
    ["a null body", () => json(null)],
    ["an array body", () => json([])],
    ["a number body", () => json(5)],
    ["a string body", () => json("oops")],
    ["non-list localizedAspects", () => json({ localizedAspects: "bad" })],
    ["a null aspect entry", () => json({ localizedAspects: [null] })],
    ["an aspect without a string name", () => json({ localizedAspects: [{ value: "x" }] })],
    ["an aspect with a non-string value", () => json({ localizedAspects: [{ name: "VIN", value: 17 }] })],
  ])("%s from a detail request counts as a failed detail, not a VIN-less car", async (_name, body) => {
    const api = fakeApi(2, 200, { onDetail: (i) => (i === 1 ? (body as () => Response)() : null) });
    const streamed: string[] = [];
    const err = await scrapeEbayMotors(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("1 of 2 detail requests failed");
    expect(streamed).toEqual([vinAt(0)]);
  });

  test("control: a detail object without aspects is a VIN-less car, not a failure", async () => {
    const api = fakeApi(2, 200, { onDetail: (i) => (i === 1 ? json({}) : null) });
    const logs: string[] = [];
    const r = await scrapeEbayMotors((m) => logs.push(m), undefined, api.deps);
    expect(r.map((x) => x.vin)).toEqual([vinAt(0)]);
    expect(logs.some((m) => m.includes("Skipped"))).toBe(false); // a VIN-less car is not an old car
  });

  test("the 10-page cap with more items left throws ScraperIncompleteError after streaming", async () => {
    const api = fakeApi(55, 5);
    const streamed: string[] = [];
    const err = await scrapeEbayMotors(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(err)).toContain("50 of 55 search items");
    expect(streamed.length).toBe(50);
    expect(api.calls.search).toBe(10);
  });

  test("reaching the last item exactly on page 10 is complete", async () => {
    const api = fakeApi(50, 5);
    const r = await scrapeEbayMotors(undefined, undefined, api.deps);
    expect(r.length).toBe(50);
  });

  test("detail failures plus the cap report an error, not incomplete", async () => {
    const api = fakeApi(55, 5, { onDetail: (i) => (i === 3 ? new Response("err", { status: 500 }) : null) });
    const err = await scrapeEbayMotors(undefined, undefined, api.deps).catch((e) => e);
    expect(err).not.toBeInstanceOf(ScraperIncompleteError);
    expect(String(err)).toContain("1 of 50 detail requests failed");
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

// 4f: eBay keeps only cars whose VIN year is MODEL_YEARS.min (2023) or later.
// VIN position 10 is the year code; position 8 stays "6" (Plaid) so refresh()'s
// Plaid-only step can never be what removes a car.
const vinYr = (code: string, i: number) => `7SAXCBE60${code}F${String(i).padStart(6, "0")}`;

describe("4f: VIN year filter", () => {
  const skipLines = (logs: string[]) => logs.filter((m) => m.includes("Skipped"));

  test("old and undecodable VIN years are skipped; 2023, 2027, 2028 and lower-case VINs are kept; the skip count runs across pages", async () => {
    // page 1: H (2017), P (2023), V (2027); page 2: N (2022), W (2028), lower-case p (2023);
    // page 3: R, S, T (no skips; the running total is still reported)
    const vins = [vinYr("H", 0), vinYr("P", 1), vinYr("V", 2), vinYr("N", 3), vinYr("W", 4), vinYr("P", 5).toLowerCase(),
      vinYr("R", 6), vinYr("S", 7), vinYr("T", 8)];
    const api = fakeApi(9, 3, { vinOf: (i) => vins[i]! });
    const logs: string[] = [];
    const streamed: string[] = [];
    const r = await scrapeEbayMotors((m) => logs.push(m), (b) => streamed.push(...b.map((x) => x.vin)), api.deps);
    const kept = [vinYr("P", 1), vinYr("V", 2), vinYr("W", 4), vinYr("P", 5), vinYr("R", 6), vinYr("S", 7), vinYr("T", 8)];
    expect(r.map((x) => x.vin)).toEqual(kept);
    expect(streamed).toEqual(kept);
    expect(skipLines(logs)).toEqual([
      "[eBay] Skipped 1 listings with a VIN year before 2023 or not decodable",
      "[eBay] Skipped 2 listings with a VIN year before 2023 or not decodable",
      "[eBay] Skipped 2 listings with a VIN year before 2023 or not decodable",
    ]);
    // The count lines count kept cars, not every car with a VIN.
    expect(logs).toContain("[eBay] Details: 9 fetched, 7 kept");
    expect(logs).toContain("[eBay] Done — 7 listings kept");
  });

  test("a placeholder VIN (all zeros) is skipped as not decodable", async () => {
    const api = fakeApi(2, 200, { vinOf: (i) => (i === 0 ? "00000000000000000" : vinYr("T", 1)), yearOf: () => "2026" });
    const logs: string[] = [];
    const r = await scrapeEbayMotors((m) => logs.push(m), undefined, api.deps);
    expect(r.map((x) => x.vin)).toEqual([vinYr("T", 1)]);
    expect(skipLines(logs)).toEqual(["[eBay] Skipped 1 listings with a VIN year before 2023 or not decodable"]);
  });

  test("the VIN decides, not the seller's Year aspect", async () => {
    // item 0: Year aspect 2024, VIN K (2019) -> skipped; item 1: Year aspect 2019, VIN R (2024) -> kept
    const api = fakeApi(2, 200, {
      vinOf: (i) => (i === 0 ? vinYr("K", 0) : vinYr("R", 1)),
      yearOf: (i) => (i === 0 ? "2024" : "2019"),
    });
    const r = await scrapeEbayMotors(undefined, undefined, api.deps);
    expect(r.map((x) => x.vin)).toEqual([vinYr("R", 1)]);
  });

  test("old cars plus one failed detail: the error counts only the failure", async () => {
    const vins = [vinYr("H", 0), vinYr("N", 1), "", vinYr("P", 3)];
    const api = fakeApi(4, 200, {
      vinOf: (i) => vins[i]!,
      onDetail: (i) => (i === 2 ? new Response("err", { status: 500 }) : null),
    });
    const streamed: string[] = [];
    const err = await scrapeEbayMotors(undefined, (b) => streamed.push(...b.map((x) => x.vin)), api.deps).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("1 of 4 detail requests failed");
    expect(streamed).toEqual([vinYr("P", 3)]);
  });

  test("healthy control: all 2023 VINs are kept and no skip line is written", async () => {
    const api = fakeApi(12, 5);
    const logs: string[] = [];
    const r = await scrapeEbayMotors((m) => logs.push(m), undefined, api.deps);
    expect(r.length).toBe(12);
    expect(skipLines(logs)).toEqual([]);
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

  test("page 2 network error through refresh(): page-1 cars are saved and the log says error", async () => {
    const api = fakeApi(400, 200, { onSearch: (p) => { if (p === 2) throw new Error("ECONNRESET"); return null; } });
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(200);
    expect(status().status).toBe("error");
  });

  test("page-2 search hangs past the refresh timeout: page-1 cars are saved and the log says timeout", async () => {
    const api = fakeApi(400, 200);
    let searches = 0;
    let endHang!: () => void;
    const fetch: EbayDeps["fetch"] = async (url, init) => {
      if (url.includes("/item_summary/search") && ++searches === 2) {
        return new Promise<Response>((_res, rej) => {
          endHang = () => rej(new Error("aborted"));
          init?.signal?.addEventListener("abort", endHang);
        });
      }
      return api.deps.fetch(url, init);
    };
    const shortDef: ScraperDef = { ...def({ ...api.deps, fetch }), timeout: 1500 };
    let returned = false;
    const run = refresh(undefined, undefined, undefined, { scrapers: [shortDef] }).then(() => { returned = true; });
    // Saved and logged at the 1.5 s deadline; refresh() itself waits until the hung source stops
    for (let i = 0; i < 100 && count() < 200; i++) await Bun.sleep(30);
    await Bun.sleep(100);
    expect(count()).toBe(200);
    expect(status().status).toBe("timeout");
    expect(returned).toBe(false);
    endHang();
    await run;
    expect(returned).toBe(true);
  });

  test("a null detail body through refresh(): the good car is saved and the log says error", async () => {
    const api = fakeApi(2, 200, { onDetail: (i) => (i === 1 ? json(null) : null) });
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(1);
    expect(status().status).toBe("error");
    expect(status().errorMessage).toContain("1 of 2 detail requests failed");
  });

  test("bad JSON on search page 2 through refresh(): page-1 cars are saved and the log says error", async () => {
    const api = fakeApi(400, 200, { onSearch: (p) => (p === 2 ? new Response("<html>oops</html>", { status: 200 }) : null) });
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(200);
    expect(status().status).toBe("error");
  });

  test("a search that fails after the refresh timeout leaves the progress status at timeout", async () => {
    const api = fakeApi(400, 200);
    let searches = 0;
    let rejected!: () => void;
    const lateFailure = new Promise<void>((r) => { rejected = r; });
    const fetch: EbayDeps["fetch"] = async (url, init) => {
      if (url.includes("/item_summary/search") && ++searches === 2) {
        await new Promise((r) => setTimeout(r, 1500));
        setTimeout(rejected, 50);
        throw new Error("ECONNRESET");
      }
      return api.deps.fetch(url, init);
    };
    const calls: string[] = [];
    const shortDef: ScraperDef = { ...def({ ...api.deps, fetch }), timeout: 800 };
    await refresh(undefined, undefined, (name, s) => { if (name === "eBay Motors") calls.push(s.status); }, { scrapers: [shortDef] });
    await lateFailure;
    expect(calls).toContain("timeout");
    expect(calls[calls.length - 1]).toBe("timeout");
    expect(status().status).toBe("timeout");
  });

  test("cars streamed after the refresh timeout leave the progress status at timeout", async () => {
    const api = fakeApi(5, 200);
    let streamedLate!: () => void;
    const late = new Promise<void>((r) => { streamedLate = r; });
    let details = 0;
    const fetch: EbayDeps["fetch"] = async (url, init) => {
      if (url.includes("/item/") && ++details === 5) {
        await new Promise((r) => setTimeout(r, 1500));
        setTimeout(streamedLate, 50);
      }
      return api.deps.fetch(url, init);
    };
    const calls: string[] = [];
    const shortDef: ScraperDef = { ...def({ ...api.deps, fetch }), timeout: 800 };
    await refresh(undefined, undefined, (name, s) => { if (name === "eBay Motors") calls.push(s.status); }, { scrapers: [shortDef] });
    await late;
    expect(calls[calls.length - 1]).toBe("timeout");
  });

  test("the page cap through refresh(): streamed cars are saved and the log says incomplete", async () => {
    const api = fakeApi(55, 5);
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(50);
    expect(status().status).toBe("incomplete");
  });

  test("4f: every car old: no throw, nothing saved, the log says empty", async () => {
    const vins = [vinYr("H", 0), vinYr("N", 1), vinYr("K", 2)];
    const api = fakeApi(3, 200, { vinOf: (i) => vins[i]! });
    expect(await scrapeEbayMotors(undefined, undefined, api.deps)).toEqual([]);
    await refresh(undefined, undefined, undefined, { scrapers: [def(fakeApi(3, 200, { vinOf: (i) => vins[i]! }).deps)] });
    expect(count()).toBe(0);
    expect(status().status).toBe("empty");
  });

  test("healthy control: a full run logs success", async () => {
    const api = fakeApi(30, 200);
    await refresh(undefined, undefined, undefined, { scrapers: [def(api.deps)] });
    expect(count()).toBe(30);
    expect(status().status).toBe("success");
  });
});
