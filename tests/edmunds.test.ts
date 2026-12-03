// Phase 4c Edmunds wrapper tests. A fake fetcher stands in for
// edmunds-fetch.py: a temp .js file that prints per-page markers, then exits with a chosen code.
import { describe, test, expect, beforeEach, beforeAll, afterAll, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb, getScraperLogs } from "../src/db.ts";
import { refresh, SCRAPERS, type ScraperDef } from "../scripts/refresh.ts";
import { scrapeEdmunds, EDMUNDS_TIMEOUT_MS, type EdmundsDeps } from "../src/scraper/edmunds.ts";
import { ScraperTimeoutError } from "../src/scraper/types.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-edmunds-"));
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
const item = (i: number) => ({ vin: vinAt(i), price: 70000 + i, mileage: 1000, year: 2023, trim: "Plaid", exteriorColor: "Red", interiorColor: "White", dealerName: "D", dealerCity: "LA", dealerState: "CA" });
const page = (from: number, n: number) => JSON.stringify(Array.from({ length: n }, (_, k) => item(from + k)));

/** A fake fetcher: prints `pages` page markers, then a stderr line, then exits with `code` (or hangs). */
function fake(pages: number[], code: number, opts: { hang?: boolean; stderr?: string } = {}): Partial<EdmundsDeps> {
  let from = 0;
  const lines = pages.map((n) => { const s = `__EDMUNDS_PAGE_RESULTS__${page(from, n)}__END_PAGE__`; from += n; return s; });
  const script = [
    `const NL = String.fromCharCode(10);`,
    `for (const l of ${JSON.stringify(lines)}) process.stdout.write(l + NL);`,
    `process.stderr.write(${JSON.stringify(opts.stderr ?? "[Edmunds] fake done")} + NL);`,
    opts.hang ? `setInterval(() => {}, 1000);` : `process.exit(${code});`,
  ].join("\n");
  const file = join(TMP, `fake${++fakeCounter}.js`); // a file, since Windows mangles quoted -e scripts
  writeFileSync(file, script);
  return { cmd: [process.execPath, file], timeoutMs: opts.hang ? 1500 : 30_000 };
}

describe("scrapeEdmunds exit handling", () => {
  test("exit 0: all streamed pages are returned", async () => {
    const streamed: string[] = [];
    const r = await scrapeEdmunds(undefined, (b) => streamed.push(...b.map((x) => x.vin)), fake([50, 20], 0));
    expect(r.length).toBe(70);
    expect(streamed.length).toBe(70);
  });

  test("exit 5 after one page: page 1 is streamed, then it throws with the code and last fetcher line (not shutdown noise)", async () => {
    const streamed: string[] = [];
    const stderr = ["[Edmunds] No page state for 2 pages, stopping", "ValueError: I/O operation on closed pipe"].join(String.fromCharCode(10));
    const err = await scrapeEdmunds(undefined, (b) => streamed.push(...b.map((x) => x.vin)),
      fake([50], 5, { stderr })).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("code 5");
    expect(String(err)).toContain("No page state");
    expect(streamed.length).toBe(50);
  });

  test("exit 2 (blocked) with no pages throws instead of reporting an empty run", async () => {
    await expect(scrapeEdmunds(undefined, undefined, fake([], 2, { stderr: "[Edmunds] Still blocked on page 1, aborting" }))).rejects.toThrow(/code 2.*blocked/i);
  });

  test("internal timeout kills the fetcher and throws ScraperTimeoutError after streaming", async () => {
    const streamed: string[] = [];
    const err = await scrapeEdmunds(undefined, (b) => streamed.push(...b.map((x) => x.vin)), fake([30], 0, { hang: true })).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperTimeoutError);
    expect(streamed.length).toBe(30);
  }, 15_000);
});

describe("Edmunds through refresh()", () => {
  const def = (deps: Partial<EdmundsDeps>): ScraperDef => ({
    name: "Edmunds", key: "edmunds", timeout: 10_000,
    fn: (onProgress, onPartial) => scrapeEdmunds(onProgress, onPartial, deps),
  });
  const count = () => (getDb().prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n;
  const status = () => getScraperLogs(5).find((l) => l.source === "Edmunds")!;

  test("page 1 succeeds, page 2 fails: page-1 cars are saved and the log says error", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([50], 4, { stderr: "[Edmunds] No Next link on page 1, stopping" }))] });
    expect(count()).toBe(50);
    const log = status();
    expect(log.status).toBe("error");
    expect(log.rawCount).toBe(50);
    expect(log.errorMessage).toContain("code 4");
  });

  test("internal timeout: streamed cars are saved and the log says timeout", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([30], 0, { hang: true }))] });
    expect(count()).toBe(30);
    expect(status().status).toBe("timeout");
  }, 15_000);

  test("healthy control: exit 0 logs success", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([50, 50, 10], 0))] });
    expect(count()).toBe(110);
    expect(status().status).toBe("success");
  });
});

// ---------------------------------------------------------------------------
// 4g-E: the literal JavaScript snippets from edmunds-fetch.py, run in real headless
// Chromium (Playwright's installed browser, offline). Playwright hangs under Bun, so a
// small Node helper runs every case once; each fixture is served at the real Edmunds URL
// through page.route and every other request is aborted, so nothing reaches the network.
describe("edmunds-fetch.py snippets in real Chromium", () => {
  const ROOT = join(import.meta.dir, "..");
  const py = readFileSync(join(ROOT, "scripts/edmunds-fetch.py"), "utf8");
  const snip = (name: string) => py.split(`${name} = """`)[1]!.split('"""')[0]!;
  const STATE_JS = snip("EXTRACT_STATE_JS");
  const NEXT_JS = snip("CLICK_NEXT_JS");
  const URL0 = "https://www.edmunds.com/inventory/srp.html?inventorytype=used&make=tesla&model=tesla%7Cmodel-x";
  const SRP = "/inventory/srp.html?inventorytype=used&amp;make=tesla&amp;model=tesla%7Cmodel-x";
  const V1 = "7SAXCBE60PF000101";
  const V2 = "7SAXCBE60PF000102";
  const V3 = "7SAXCBE60PF000103";

  const doc = (body: string, head = "") => `<!doctype html><html><head><title>Edmunds</title>${head}</head><body>${body}</body></html>`;
  const result = (vin: string, history: Record<string, unknown>) => ({
    vin, prices: { displayPrice: 79000 }, listedSince: 1764547200000,
    vehicleInfo: { mileage: 1200, styleInfo: { year: 2024, trim: "Plaid" }, vehicleColors: { exterior: { name: "Red" } } },
    dealerInfo: { name: "Dealer", address: { city: "Fremont", stateCode: "CA" } }, historyInfo: history,
  });
  const state = (results: unknown[]) => ({ inventory: { searchResults: { inventories: { totalNumber: results.length, totalPages: 1, results } } } });
  // The saved page sets the state with an inline script: window.EDM.preloadedState = {...}
  const edmScript = (s: unknown) => `<script>window.EDM = window.EDM || {}; window.EDM.preloadedState = ${JSON.stringify(s)};</script>`;
  const oldScript = (s: unknown) => `<script>window.__PRELOADED_STATE__ = ${JSON.stringify(s)};</script>`;

  // Pagination markup copied from the saved page (buttons with `to`, no href).
  const btn = (cls: string, label: string | null, to: string | null, text: string, disabled = false) =>
    `<li><button type="button" class="${cls}" role="link"${label ? ` aria-label="${label}"` : ""}${to ? ` to="${to}"` : ""}${disabled ? ' disabled=""' : ""}>${text}</button></li>`;
  const pager = (items: string) =>
    `<div class="common-pagination row"><div class="common-pagination-inner"><nav class="pagination-component" aria-label="Pagination"><ul>${items}</ul></nav></div></div>`;
  const arrow = "arrow-link d-flex align-items-center text-blue-30";

  const cases: Record<string, { html: string; expr: string }> = {
    stateEdm: { html: doc("<div>results</div>", edmScript(state([
      result(V1, { cleanTitle: false, titleDescription: "Lemon reported", accidentText: "0", ownerText: "1 owner" }),
      result(V2, { cleanTitle: true, accidentText: 0 }),
    ]))), expr: STATE_JS },
    stateNone: { html: doc("<div>no state</div>"), expr: STATE_JS },
    stateBoth: { html: doc("", oldScript(state([result(V3, {})])) + edmScript(state([result(V1, {})]))), expr: STATE_JS },
    nextPage1: { html: doc(pager(
      btn(`${arrow} disabled`, "No previous page", null, "Previous", true)
      + btn("num-link", "Go to page #2", `${SRP}&amp;pagenumber=2`, "2")
      + btn(arrow, "Go to the next page", `${SRP}&amp;pagenumber=2`, "Next"))), expr: NEXT_JS },
    nextPage2: { html: doc(pager(
      btn(arrow, "Go to the previous page", `${SRP}&amp;pagenumber=1`, "Previous")
      + btn(arrow, "Go to the next page", `${SRP}&amp;pagenumber=3`, "Next"))), expr: NEXT_JS },
    nextDisabledBoth: { html: doc(pager(btn(`${arrow} disabled`, "Go to the next page", `${SRP}&amp;pagenumber=5`, "Next", true))), expr: NEXT_JS },
    nextDisabledClass: { html: doc(pager(btn(`${arrow} disabled`, "Go to the next page", `${SRP}&amp;pagenumber=5`, "Next"))), expr: NEXT_JS },
    nextDisabledAttr: { html: doc(pager(btn(arrow, "Go to the next page", `${SRP}&amp;pagenumber=5`, "Next", true))), expr: NEXT_JS },
    nextPrevOnly: { html: doc(pager(
      btn(arrow, "Go to the previous page", `${SRP}&amp;pagenumber=3`, "Previous")
      + btn(`${arrow} disabled`, "Go to the next page", null, "Next", true))), expr: NEXT_JS },
    nextOldAnchor: { html: doc(`<div class="common-pagination"><a class="arrow-link" aria-label="Go to the next page" href="https://www.edmunds.com/inventory/srp.html?pagenumber=7">Next</a></div>`), expr: NEXT_JS },
    nextTextButton: { html: doc(pager(
      btn(arrow, null, `${SRP}&amp;pagenumber=1`, "Previous")
      + btn(arrow, null, `${SRP}&amp;pagenumber=4`, " Next "))), expr: NEXT_JS },
    nextNoHref: { html: doc(pager(btn(arrow, "Go to the next page", null, "Next"))), expr: NEXT_JS },
    // Icon-only Next (no "Next" text): only the aria-label path can find it.
    nextIconOnly: { html: doc(pager(
      btn(arrow, "Go to the previous page", `${SRP}&amp;pagenumber=5`, '<i class="icon-arrow-left4" aria-hidden="true"></i>')
      + btn(arrow, "Go to the next page", `${SRP}&amp;pagenumber=6`, '<i class="icon-arrow-right4" aria-hidden="true"></i>'))), expr: NEXT_JS },
  };

  const out: Record<string, unknown> = {};
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "tmxd-edm-dom-"));
    const helper = join(dir, "run.cjs");
    const job = join(dir, "job.json");
    const res = join(dir, "out.json");
    writeFileSync(job, JSON.stringify({ url: URL0, cases }));
    writeFileSync(helper, [
      `const { createRequire } = require("module");`,
      `const fs = require("fs");`,
      `const req = createRequire(${JSON.stringify(join(ROOT, "package.json"))});`,
      `const { chromium } = req("playwright");`,
      `(async () => {`,
      `  const { url, cases } = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));`,
      `  const browser = await chromium.launch({ headless: true });`,
      `  const out = {};`,
      `  try {`,
      `    for (const [name, c] of Object.entries(cases)) {`,
      `      const page = await browser.newPage();`,
      `      await page.route("**/*", (route) => route.request().url() === url`,
      `        ? route.fulfill({ status: 200, contentType: "text/html", body: c.html })`,
      `        : route.abort());`,
      `      await page.goto(url);`,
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

  const parsed = (k: string) => JSON.parse(out[k] as string);

  test("EXTRACT_STATE_JS reads window.EDM.preloadedState with title and accident fields", () => {
    const d = parsed("stateEdm");
    expect(d.missing).toBeUndefined();
    expect(d.items.map((i: any) => i.vin)).toEqual([V1, V2]);
    expect(d.items[0].titleDescription).toBe("Lemon reported");
    expect(d.items[0].cleanTitle).toBe(false);
    expect(d.items[0].accidentText).toBe("0");
    expect(d.items[1].accidentText).toBe(0);
    expect(d.items[1].titleDescription).toBeNull();
    expect(d.items[0].dealerCity).toBe("Fremont");
  });
  test("EXTRACT_STATE_JS with neither state reports missing, naming both places", () => {
    expect(parsed("stateNone").missing).toContain("EDM.preloadedState");
  });
  test("EXTRACT_STATE_JS with both states: the old __PRELOADED_STATE__ wins", () => {
    expect(parsed("stateBoth").items.map((i: any) => i.vin)).toEqual([V3]);
  });
  test("CLICK_NEXT_JS on page-1 markup (button with `to`) gives the absolute page-2 URL", () => {
    const u = out.nextPage1 as string;
    expect(u.startsWith("https://www.edmunds.com/inventory/srp.html?")).toBe(true);
    expect(new URL(u).searchParams.get("pagenumber")).toBe("2");
  });
  test("CLICK_NEXT_JS on page 2 skips the enabled Previous arrow", () => {
    expect(new URL(out.nextPage2 as string).searchParams.get("pagenumber")).toBe("3");
  });
  test("CLICK_NEXT_JS returns 'none' for a disabled Next (class, attribute or both)", () => {
    expect(out.nextDisabledBoth).toBe("none");
    expect(out.nextDisabledClass).toBe("none");
    expect(out.nextDisabledAttr).toBe("none");
    expect(out.nextPrevOnly).toBe("none");
  });
  test("CLICK_NEXT_JS keeps the old <a aria-label href> form", () => {
    expect(out.nextOldAnchor).toBe("https://www.edmunds.com/inventory/srp.html?pagenumber=7");
  });
  test("CLICK_NEXT_JS falls back to a text-'Next' button inside the pagination", () => {
    expect(new URL(out.nextTextButton as string).searchParams.get("pagenumber")).toBe("4");
  });
  test("CLICK_NEXT_JS finds an icon-only Next button by its aria-label", () => {
    expect(new URL(out.nextIconOnly as string).searchParams.get("pagenumber")).toBe("6");
  });
  test("CLICK_NEXT_JS returns 'found-no-href' for an enabled Next with neither href nor to", () => {
    expect(out.nextNoHref).toBe("found-no-href");
  });
});

describe("Edmunds time limits", () => {
  test("the fetcher may run 420 s and the refresh ceiling is 30 s above it", () => {
    expect(EDMUNDS_TIMEOUT_MS).toBe(420_000);
    const def = SCRAPERS.find((s) => s.key === "edmunds");
    expect(def?.timeout).toBe(EDMUNDS_TIMEOUT_MS + 30_000);
  });

  test("scrapeEdmunds uses EDMUNDS_TIMEOUT_MS when no timeout is given", async () => {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    const spy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms?: number, ...rest: any[]) => {
      delays.push(Number(ms));
      return real(fn, ms, ...rest);
    }) as any);
    try {
      // A child that exits at once; only the default timeout is under test.
      await scrapeEdmunds(undefined, undefined, { cmd: [process.execPath, "-e", "0"] }).then(() => null, (e) => e);
    } finally {
      spy.mockRestore();
    }
    expect(delays).toContain(EDMUNDS_TIMEOUT_MS);
  });
});
