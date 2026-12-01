// Phase 4c Cars.com wrapper tests. A fake fetcher stands in for
// cars-com-fetch.py: a temp .js file that prints per-page markers, then exits with a chosen code.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb, getScraperLogs } from "../src/db.ts";
import { refresh, type ScraperDef } from "../scripts/refresh.ts";
import { scrapeCarsCom, type CarsComDeps } from "../src/scraper/cars-com.ts";
import { ScraperIncompleteError, ScraperTimeoutError } from "../src/scraper/types.ts";
import { MODEL_YEAR_RANGE } from "../src/scraper/model-years.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-carscom-"));
let dbCounter = 0;
let fakeCounter = 0;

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
const item = (i: number) => ({ vin: vinAt(i), url: `https://www.cars.com/vehicledetail/${i}/`, price: 70000 + i, mileage: 1000, year: 2023, trim: "Plaid", exteriorColor: "Red", interiorColor: "White", dealer: "D", location: "LA, CA" });
const page = (from: number, n: number) => JSON.stringify(Array.from({ length: n }, (_, k) => item(from + k)));

/** A fake fetcher: prints `pages` page markers, then a stderr line, then exits with `code` (or hangs). */
function fake(pages: number[], code: number, opts: { hang?: boolean; stderr?: string; echoArgs?: boolean } = {}): Partial<CarsComDeps> {
  let from = 0;
  const lines = pages.map((n) => { const s = `__CARSCOM_PAGE_RESULTS__${page(from, n)}__END_PAGE__`; from += n; return s; });
  const script = [
    `const NL = String.fromCharCode(10);`,
    `for (const l of ${JSON.stringify(lines)}) process.stdout.write(l + NL);`,
    `process.stderr.write(${JSON.stringify(opts.stderr ?? "[Cars.com] fake done")} + NL);`,
    opts.echoArgs ? `process.stderr.write("[Cars.com] args " + process.argv.slice(2).join(" ") + NL);` : ``,
    opts.hang ? `setInterval(() => {}, 1000);` : `process.exit(${code});`,
  ].join("\n");
  const file = join(TMP, `fake${++fakeCounter}.js`); // a file, since Windows mangles quoted -e scripts
  writeFileSync(file, script);
  return { cmd: [process.execPath, file], timeoutMs: opts.hang ? 1500 : 30_000 };
}

describe("scrapeCarsCom exit handling", () => {
  test("exit 0: all streamed pages are returned", async () => {
    const streamed: string[] = [];
    const r = await scrapeCarsCom(undefined, (b) => streamed.push(...b.map((x) => x.vin)), fake([50, 20], 0));
    expect(r.length).toBe(70);
    expect(streamed.length).toBe(70);
  });

  test("exit 3 after one page: page 1 is streamed, then it throws with the code and last fetcher line (not shutdown noise)", async () => {
    const streamed: string[] = [];
    const stderr = ["[Cars.com] 5 consecutive detail failures, stopping", "ValueError: I/O operation on closed pipe"].join(String.fromCharCode(10));
    const err = await scrapeCarsCom(undefined, (b) => streamed.push(...b.map((x) => x.vin)),
      fake([50], 3, { stderr })).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("code 3");
    expect(String(err)).toContain("5 consecutive detail failures");
    expect(streamed.length).toBe(50);
  });

  test("exit 2 (blocked) with no pages throws instead of reporting an empty run", async () => {
    await expect(scrapeCarsCom(undefined, undefined, fake([], 2, { stderr: "[Cars.com] Still blocked after retry, aborting" }))).rejects.toThrow(/code 2.*blocked/i);
  });

  test("exit 6 (stopped at a cap) throws ScraperIncompleteError after streaming", async () => {
    const streamed: string[] = [];
    const err = await scrapeCarsCom(undefined, (b) => streamed.push(...b.map((x) => x.vin)),
      fake([40], 6, { stderr: "[Cars.com] Detail cap: 60 of 75 listings" })).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(err)).toContain("Detail cap");
    expect(streamed.length).toBe(40);
  });

  test("internal timeout kills the fetcher and throws ScraperTimeoutError after streaming", async () => {
    const streamed: string[] = [];
    const err = await scrapeCarsCom(undefined, (b) => streamed.push(...b.map((x) => x.vin)), fake([30], 0, { hang: true })).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperTimeoutError);
    expect(streamed.length).toBe(30);
  }, 15_000);
});

test("the fetcher is given the shared model-year range", async () => {
  await expect(scrapeCarsCom(undefined, undefined, fake([], 1, { echoArgs: true }))).rejects.toThrow(`args --years ${MODEL_YEAR_RANGE}`);
});

describe("Cars.com through refresh()", () => {
  const def = (deps: Partial<CarsComDeps>): ScraperDef => ({
    name: "Cars.com", key: "carsCom", timeout: 10_000,
    fn: (onProgress, onPartial) => scrapeCarsCom(onProgress, onPartial, deps),
  });
  const count = () => (getDb().prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n;
  const status = () => getScraperLogs(5).find((l) => l.source === "Cars.com")!;

  test("page 1 succeeds, page 2 fails: page-1 cars are saved and the log says error", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([50], 2, { stderr: "[Cars.com] Blocked on page 2, stopping" }))] });
    expect(count()).toBe(50);
    const log = status();
    expect(log.status).toBe("error");
    expect(log.rawCount).toBe(50);
    expect(log.errorMessage).toContain("code 2");
  });

  test("internal timeout: streamed cars are saved and the log says timeout", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([30], 0, { hang: true }))] });
    expect(count()).toBe(30);
    expect(status().status).toBe("timeout");
  }, 15_000);

  test("cap: streamed cars are saved and the log says incomplete", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([40], 6, { stderr: "[Cars.com] Detail cap: 60 of 75 listings" }))] });
    expect(count()).toBe(40);
    expect(status().status).toBe("incomplete");
  });

  test("healthy control: exit 0 logs success", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([50, 50, 10], 0))] });
    expect(count()).toBe(110);
    expect(status().status).toBe("success");
  });
});
