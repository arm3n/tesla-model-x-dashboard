// Phase 4e TrueCar page-loop tests (in-process path). Fake site only; temp DBs; no network.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb, getScraperLogs } from "../src/db.ts";
import { refresh, type ScraperDef } from "../scripts/refresh.ts";
import { scrapeTrueCar, type TrueCarDeps } from "../src/scraper/truecar.ts";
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

  test("the 20-page cap with new cars on page 20 throws ScraperIncompleteError", async () => {
    const site = fakeSite(Array(25).fill(5));
    const err = await scrapeTrueCar(undefined, undefined, site.deps).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(site.calls).toBe(20);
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
