// Phase 4c Cars.com wrapper tests. A fake fetcher stands in for
// cars-com-fetch.py: a temp .js file that prints per-page markers, then exits with a chosen code.
import { describe, test, expect, beforeEach, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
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

// ---------------------------------------------------------------------------
// 4g-C: the literal JavaScript snippets from cars-com-fetch.py, run in real headless
// Chromium (Playwright's installed browser, offline). Playwright hangs under Bun, so a
// small Node helper runs every case once; each fixture is served at a real Cars.com URL
// through page.route and every other request is aborted, so nothing reaches the network.
// The markup copies the saved search and detail pages (fuse-card with data-vehicle-details
// as HTML-escaped JSON, the link a few levels down with a tracking query string).
describe("cars-com-fetch.py snippets in real Chromium", () => {
  const ROOT = join(import.meta.dir, "..");
  const py = readFileSync(join(ROOT, "scripts/cars-com-fetch.py"), "utf8");
  const snip = (name: string) => py.split(`${name} = r"""`)[1]!.split('"""')[0]!;
  const SEARCH_JS = snip("EXTRACT_SEARCH_JS");
  const META_JS = snip("SEARCH_META_JS");
  const DETAIL_JS = snip("EXTRACT_DETAIL_JS");
  const SRP_URL = "https://www.cars.com/shopping/results/?makes[]=tesla&models[]=tesla-model_x&stock_type=used";
  const VDP_URL = "https://www.cars.com/vehicledetail/2a5c8892-0000-4000-8000-000000000001/";
  const P1 = "https://www.cars.com/vehicledetail/2a5c8892-0000-4000-8000-000000000001/";
  const P3 = "https://www.cars.com/vehicledetail/3b6d9903-0000-4000-8000-000000000003/";
  const P4 = "https://www.cars.com/vehicledetail/4c7ea014-0000-4000-8000-000000000004/";
  const P5 = "https://www.cars.com/vehicledetail/5d8fb125-0000-4000-8000-000000000005/";
  const P6 = "/vehicledetail/6e90c236-0000-4000-8000-000000000006/";
  const P7 = "https://www.cars.com/vehicledetail/7fa1d347-0000-4000-8000-000000000007/";
  const V1 = "7SAXCBE67PF404037";

  const doc = (body: string, head = "") => `<!doctype html><html><head><title>Cars.com</title>${head}</head><body>${body}</body></html>`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const details = (o: Record<string, unknown>) => esc(JSON.stringify(o));
  // A card as on the saved page: <fuse-card data-vehicle-details> with the link three
  // divs down and the card text in block lines.
  const card = (attr: string | null, hrefs: string[], lines: string[]) =>
    `<fuse-card${attr === null ? "" : ` data-vehicle-details="${attr}"`} data-listing-id="x">`
    + hrefs.map((h) => `<div><div><div><a data-card-link="" href="${h}" rel="nofollow"><img src="https://platform.cstatic-images.com/in/x.jpg">Used Tesla</a></div></div></div>`).join("")
    + lines.map((l) => `<div><span>${l}</span></div>`).join("")
    + `</fuse-card>`;
  const seller = { state: "IL", zip: "60527", city: "Willowbrook", customerId: "1", dealerName: "Highline Auto Sales" };
  const json1 = { vin: V1.toLowerCase(), listingId: "a1", year: "2023", price: "73372", mileage: "39343", trim: "Plaid", exteriorColor: "gray", primaryThumbnail: "https://platform.cstatic-images.com/in/thumb1.jpg", seller };
  // The card text deliberately differs from the JSON, so a value the JSON gives
  // cannot come from the text fallback.
  const dealerLines = ["$80,000", "11,111 mi.", "Est. $1,348/mo", "Used 2021 Tesla Model X Long Range", "Other Motors 4.6", "Springfield, MO (1,715 mi)", "Check Availability"];
  const q1 = "?attribution_type=p_one&amp;sid=111";
  const q2 = "?attribution_type=sponsored&amp;sid=222";
  const article = `<fuse-card class="orientation-card"><div>How to buy a used car</div></fuse-card>`;

  const srp = doc(
    article
    // standard card: photo and title link to the identical href
    + card(details(json1), [P1 + q1, P1 + q1], dealerLines)
    // sponsored copy of the same car: same path, different query string
    + card(details(json1), [P1 + q2], dealerLines)
    // a JSON price of "0" falls back to the card text; decimal mileage string rounds down
    + card(details({ ...json1, vin: "7SAXCBE60PF000003", price: "0", mileage: "41000.40", year: "2024" }), [P3 + "?sid=3"],
      ["$65,000", "12,345 mi.", "Used 2021 Tesla Model X Plaid", "Other Motors 4.6", "Springfield, MO (1,715 mi)"])
    // decimal price string rounds up
    + card(details({ ...json1, vin: "7SAXCBE60PF000004", price: "73372.60" }), [P4], dealerLines)
    // private seller: no dealerName/city/state; name and town on separate lines
    + card(details({ vin: "7SAXCBE60PF000005", year: "2022", price: "58000", mileage: "52000", trim: "Long Range", exteriorColor: null, seller: { zip: "60068", sellerId: "s9" } }), [P5],
      ["$58,000", "52,000 mi.", "Used 2022 Tesla Model X Long Range", "Private seller: Ilir", "Park Ridge, IL (1,723 mi)"])
    // malformed JSON: everything from the card text; relative href
    + card("{not json", [P6], ["$55,500", "22,100 mi.", "Used 2022 Tesla Model X Long Range", "Austin, TX (900 mi)"])
    // seller city without state: location comes from the card text
    + card(details({ vin: "7SAXCBE60PF000007", year: "2025", price: "61000", mileage: "9000", trim: "Plaid", seller: { city: "Miami", dealerName: "Sunshine Motors" } }), [P7],
      ["$61,000", "9,000 mi.", "Used 2025 Tesla Model X Plaid", "Sunshine Motors", "Tampa, FL (50 mi)"]),
  );
  const metaScript = `<script type="application/json" id="CarsWeb.SearchController.index">${JSON.stringify({ srp_results: { metadata: { page: 1, page_size: 24, total_pages: 2, total_listings: 28 } } })}</script>`;
  const activity = (vin: string) => `<script type="application/json" id="initial-activity-data">${JSON.stringify({ vin, interior_color: "Black", exterior_color: "gray", dealer_name: "Highline Auto Sales", page_type: "vehicle_details" })}</script>`;
  const vdp = (vin: string) => doc(`<h1>2023 Tesla Model X Plaid</h1><div>$73,372</div><div>39,343 mi.</div><div>VIN: ${V1}</div>`,
    `<script type="application/ld+json">${JSON.stringify({ "@type": "WebPage", name: "Used 2023 Tesla Model X" })}</script>` + activity(vin));

  const cases: Record<string, { url: string; html: string; expr: string }> = {
    search: { url: SRP_URL, html: srp, expr: SEARCH_JS },
    metaPresent: { url: SRP_URL, html: doc("<div>results</div>", metaScript), expr: META_JS },
    metaAbsent: { url: SRP_URL, html: doc("<div>results</div>"), expr: META_JS },
    detailMatch: { url: VDP_URL, html: vdp(V1), expr: DETAIL_JS },
    detailLower: { url: VDP_URL, html: vdp(V1.toLowerCase()), expr: DETAIL_JS },
    detailOther: { url: VDP_URL, html: vdp("7SAXCBE60PF999999"), expr: DETAIL_JS },
  };

  const out: Record<string, unknown> = {};
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "tmxd-cc-dom-"));
    const helper = join(dir, "run.cjs");
    const job = join(dir, "job.json");
    const res = join(dir, "out.json");
    writeFileSync(job, JSON.stringify({ cases }));
    writeFileSync(helper, [
      `const { createRequire } = require("module");`,
      `const fs = require("fs");`,
      `const req = createRequire(${JSON.stringify(join(ROOT, "package.json"))});`,
      `const { chromium } = req("playwright");`,
      `(async () => {`,
      `  const { cases } = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));`,
      `  const browser = await chromium.launch({ headless: true });`,
      `  const out = {};`,
      `  try {`,
      `    for (const [name, c] of Object.entries(cases)) {`,
      `      const page = await browser.newPage();`,
      `      await page.route("**/*", (route) => route.request().url() === c.url`,
      `        ? route.fulfill({ status: 200, contentType: "text/html", body: c.html })`,
      `        : route.abort());`,
      `      await page.goto(c.url);`,
      `      try { out[name] = await page.evaluate(c.expr); } catch (e) { out[name] = { error: String(e) }; }`,
      `      await page.close();`,
      `    }`,
      `  } finally { await browser.close(); }`,
      `  fs.writeFileSync(process.argv[3], JSON.stringify(out));`,
      `})().catch((e) => { console.error(e); process.exit(1); });`,
    ].join("\n"));
    const p = Bun.spawnSync(["node", helper, job, res], { stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`Chromium helper failed: ${p.stderr.toString()}`);
    Object.assign(out, JSON.parse(readFileSync(res, "utf8")));
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }, 30_000);

  const parsed = (k: string) => {
    expect(typeof out[k]).toBe("string");
    return JSON.parse(out[k] as string);
  };

  test("EXTRACT_SEARCH_JS returns one item per vehicledetail link, in page order", () => {
    const items = parsed("search");
    expect(items.map((i: any) => i.url)).toEqual([P1, P1, P1, P3, P4, P5, "https://www.cars.com" + P6, P7]);
  });
  test("EXTRACT_SEARCH_JS reads the card JSON: numbers from strings, VIN upper-cased, dealer, City ST, color, thumbnail", () => {
    const a = parsed("search")[0];
    expect(a.vin).toBe(V1);
    expect(a.price).toBe(73372);
    expect(a.mileage).toBe(39343);
    expect(a.year).toBe(2023);
    expect(a.trim).toBe("Plaid");
    expect(a.dealer).toBe("Highline Auto Sales");
    expect(a.location).toBe("Willowbrook, IL");
    expect(a.exteriorColor).toBe("gray");
    expect(a.imageUrl).toBe("https://platform.cstatic-images.com/in/thumb1.jpg");
  });
  test("EXTRACT_SEARCH_JS: url drops the query, fullUrl keeps it; repeated href and sponsored copy are separate items", () => {
    const [a, b, c] = parsed("search");
    expect(a.fullUrl).toBe(`${P1}?attribution_type=p_one&sid=111`);
    expect(b.fullUrl).toBe(a.fullUrl);
    expect(c.fullUrl).toBe(`${P1}?attribution_type=sponsored&sid=222`);
    expect(c.url).toBe(a.url);
    expect(c.vin).toBe(V1);
  });
  test("EXTRACT_SEARCH_JS: a JSON price of 0 falls back to the card text; decimal strings round to numbers", () => {
    const items = parsed("search");
    expect(items[3].price).toBe(65000);
    expect(items[3].mileage).toBe(41000);
    expect(items[3].year).toBe(2024);
    expect(items[4].price).toBe(73373);
  });
  test("EXTRACT_SEARCH_JS: a seller city without a state uses the card text's town", () => {
    const s = parsed("search")[7];
    expect(s.location).toBe("Tampa, FL");
    expect(s.dealer).toBe("Sunshine Motors");
    expect(s.year).toBe(2025);
  });
  test("EXTRACT_SEARCH_JS: a private-seller card gives the one-line town and no dealer", () => {
    const p = parsed("search")[5];
    expect(p.vin).toBe("7SAXCBE60PF000005");
    expect(p.dealer).toBe("");
    expect(p.location).toBe("Park Ridge, IL");
    expect(p.exteriorColor).toBeUndefined();
  });
  test("EXTRACT_SEARCH_JS: malformed card JSON falls back to the card text, numbers stay numbers", () => {
    const m = parsed("search")[6];
    expect(m.vin).toBeUndefined();
    expect(m.price).toBe(55500);
    expect(m.mileage).toBe(22100);
    expect(m.year).toBe(2022);
    expect(m.location).toBe("Austin, TX");
    expect(m.fullUrl).toBe("https://www.cars.com" + P6);
  });
  test("SEARCH_META_JS returns the page's paging metadata as a JSON string", () => {
    expect(parsed("metaPresent")).toEqual({ page: 1, total_pages: 2, total_listings: 28 });
  });
  test("SEARCH_META_JS without the script returns three nulls, no throw", () => {
    expect(parsed("metaAbsent")).toEqual({ page: null, total_pages: null, total_listings: null });
  });
  test("EXTRACT_DETAIL_JS reads colors and dealer from initial-activity-data for the page's VIN", () => {
    const d = parsed("detailMatch");
    expect(d.vin).toBe(V1);
    expect(d.interiorColor).toBe("Black");
    expect(d.exteriorColor).toBe("gray");
    expect(d.dealer).toBe("Highline Auto Sales");
  });
  test("EXTRACT_DETAIL_JS matches the activity VIN case-insensitively", () => {
    const d = parsed("detailLower");
    expect(d.interiorColor).toBe("Black");
    expect(d.exteriorColor).toBe("gray");
    expect(d.dealer).toBe("Highline Auto Sales");
  });
  test("EXTRACT_DETAIL_JS ignores initial-activity-data that names another VIN", () => {
    const d = parsed("detailOther");
    expect(d.vin).toBe(V1);
    expect(d.interiorColor).toBe("");
    expect(d.exteriorColor).toBe("");
    expect(d.dealer).toBe("");
  });
});
