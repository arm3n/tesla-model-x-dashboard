// Autotrader (scraper plan v6 + addendum 1 v4): the TS wrapper with a fake fetcher, the
// extractor through `autotrader-fetch.py --parse-file` on a trimmed inline fixture shaped like
// the saved search page, refresh() end to end, and the fetcher's in-page JavaScript in real
// headless Chromium.
import { describe, test, expect, beforeEach, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb, getScraperLogs } from "../src/db.ts";
import { refresh, type ScraperDef } from "../scripts/refresh.ts";
import { scrapeAutotrader, parseItem, defaultAutotraderCmd, type AutotraderDeps } from "../src/scraper/autotrader.ts";
import { ScraperIncompleteError, ScraperTimeoutError } from "../src/scraper/types.ts";
import { MODEL_YEAR_RANGE } from "../src/scraper/model-years.ts";

const ROOT = join(import.meta.dir, "..");
const FETCHER = join(ROOT, "scripts", "autotrader-fetch.py");
const TMP = mkdtempSync(join(tmpdir(), "tmxd-autotrader-"));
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

// ---------------------------------------------------------------------------
// The trimmed fixture: the saved page's shape (a type-0 push, then one type-1 push whose
// stream has a length-prefixed text row with multi-byte characters directly before the
// pageData row), with a few synthetic listings and public listing fields only.
const V = (n: number) => `7SAXCBE6${n}PF4${String(n).padStart(5, "0")}`;
const item = (n: number, over: Record<string, unknown> = {}) => ({
  vin: V(n), year: 2023, ownerId: 10, ownerName: "Kian Motors",
  mileage: { value: "28,024" }, pricingDetail: { salePrice: 73500 },
  color: { exteriorColor: "Stealth Grey", interiorColor: "Black" },
  trim: { code: "TESMODX|Plaid" },
  vdpBaseUrl: `/cars-for-sale/vehicle/77${n}?zip=10001`,
  images: { primary: 0, sources: [{ src: `https://images.autotrader.com/hn/c/${n}.jpg` }] },
  vhrPreview: ["NO_SALVAGE_TITLE", "NO_ACCIDENTS_REPORTED", "ONE_OWNER"],
  ...over,
});
const inventory: Record<string, unknown> = {
  "1": item(1),
  "2": item(2, { trim: undefined, vhrPreview: ["SALVAGE_TITLE", "NO_SALVAGE_TITLE", "ACCIDENTS_REPORTED", "NO_ACCIDENTS_REPORTED"],
    vdpBaseUrl: "//evil.example/x", images: null, ownerId: 99, ownerName: "" }),
  "3": item(3, { vdpBaseUrl: "   ", images: { primary: true, sources: [{ src: "https://x/1.jpg" }] }, vhrPreview: ["FREE_REPORT"] }),
  "4": item(4, { vin: V(4).toLowerCase(), images: { primary: -1, sources: [{ src: "https://x/1.jpg" }] }, mileage: { value: "" } }),
  "5": item(5, { vin: "5YJSA1E40PF000005" }),      // a Model S: dropped
  "6": item(6, { images: { primary: 3, sources: [{ src: "https://x/1.jpg" }] }, pricingDetail: { salePrice: true } }),
  "7": item(7, { images: { primary: 0, sources: [{ src: "http://images.autotrader.com/7.jpg" }] }, vdpBaseUrl: "https://www.autotrader.com/abs" }),
  "8": item(8, { images: { primary: 0, sources: [] } }), // sponsored
};
for (const k of Object.keys(inventory)) {
  const o = inventory[k] as Record<string, unknown>;
  for (const f of Object.keys(o)) if (o[f] === undefined) delete o[f];
}
const pageData = {
  inventory,
  owners: { "10": { name: "Kian Motors", location: { address: { city: "Plano", state: "TX" } } } },
  inventoryIds: [1, 2, 3, 4, 5, 6, 7], spotlightIds: [8], totalResultCount: 230, currentPage: 1,
  paginationLinks: [],
};
const text = "Tesla ᅠ café";
const stream = `79:T${Buffer.byteLength(text, "utf8").toString(16)},${text}`
  + `17:${JSON.stringify({ props: { pageData } })}\n`;
const SCRIPTS = ["(self.__next_f=self.__next_f||[]).push([0])", `self.__next_f.push([1,${JSON.stringify(stream)}])`];

function parseFile(scripts: unknown[]): any {
  const f = join(TMP, `fixture${++fakeCounter}.json`);
  writeFileSync(f, JSON.stringify({ scripts }));
  const p = Bun.spawnSync(["python", "-I", FETCHER, "--parse-file", f], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`parse-file failed: ${p.stderr.toString()}`);
  return JSON.parse(p.stdout.toString());
}

describe("extractor (--parse-file) on the trimmed fixture", () => {
  const out = parseFile(SCRIPTS);
  const byVin = (n: number) => out.records.find((r: any) => r.vin === V(n));

  test("pagination fields from the one pageData dict, and the page counts as complete", () => {
    expect(out.pagination).toEqual({ currentPage: 1, totalResultCount: 230, organicCount: 7, organicIds: ["1", "2", "3", "4", "5", "6", "7"] });
    expect(out.complete).toBe(true);
  });

  test("records: Model X only (organic and sponsored), VIN upper-cased, the Model S dropped", () => {
    expect(out.records.map((r: any) => r.vin)).toEqual([1, 2, 3, 4, 6, 7, 8].map(V));
  });

  test("the output keys are the ones the wrapper reads", () => {
    expect(Object.keys(out.records[0]).sort()).toEqual(["accidentHistory", "dealer", "exteriorColor", "imageUrl", "interiorColor",
      "location", "mileage", "price", "titleStatus", "trim", "url", "vin", "year"].sort());
  });

  test("a full record: numbers, Plaid trim code, colors, dealer and the owner join, absolute URL, https image, history", () => {
    expect(byVin(1)).toEqual({
      vin: V(1), url: "https://www.autotrader.com/cars-for-sale/vehicle/771?zip=10001", price: 73500, mileage: 28024, year: 2023,
      trim: "Plaid", exteriorColor: "Stealth Grey", interiorColor: "Black", dealer: "Kian Motors", location: "Plano, TX",
      imageUrl: "https://images.autotrader.com/hn/c/1.jpg", titleStatus: "clean", accidentHistory: "clean",
    });
  });

  test("history: adverse tokens win over clean ones; unknown tokens map to nothing", () => {
    expect(byVin(2)).toMatchObject({ titleStatus: "salvage", accidentHistory: "accident" });
    expect(byVin(3)).toMatchObject({ titleStatus: null, accidentHistory: "unknown" });
  });

  test("absent trim, unknown owner, scheme-relative and blank URLs, absolute vdp path", () => {
    expect(byVin(2)).toMatchObject({ trim: null, location: "", dealer: "", url: "" });
    expect(byVin(3).url).toBe("");
    expect(byVin(7).url).toBe("");
  });

  test("image guards: null images, boolean, negative and out-of-range primary, empty sources, http", () => {
    for (const n of [2, 3, 4, 6, 7, 8]) expect(byVin(n).imageUrl).toBeNull();
  });

  test("a blank mileage and a boolean price become null", () => {
    expect(byVin(4).mileage).toBeNull();
    expect(byVin(6).price).toBeNull();
  });

  test("fixture shape: the text row and the pageData row share one line, as on the saved page", () => {
    // So a decoder that ends rows only at newlines finds no pageData (the mutation run checks this).
    const nl = stream.split("\n")[0]!;
    expect(nl.startsWith("79:T")).toBe(true);
    expect(nl.includes('"pageData"')).toBe(true);
  });

  test("every field comes from the one pageData dict that has an inventory: stray earlier fields are ignored", () => {
    const early = `1:${JSON.stringify({ widget: { totalResultCount: 999, currentPage: 4 } })}
2:${JSON.stringify({ pageData: { x: 1 } })}
`;
    const o = parseFile([`self.__next_f.push([1,${JSON.stringify(early + stream)}])`]);
    expect(o.complete).toBe(true);
    expect(o.pagination.totalResultCount).toBe(230);
    expect(o.pagination.currentPage).toBe(1);
    expect(o.records.length).toBe(7);
  });

  test("ill-typed or incomplete page data is not complete", () => {
    const variant = (pd: Record<string, unknown>) => {
      const s = `17:${JSON.stringify({ props: { pageData: { ...pageData, ...pd } } })}\n`;
      return parseFile([`self.__next_f.push([1,${JSON.stringify(s)}])`]).complete;
    };
    expect(variant({ totalResultCount: -1 })).toBe(false);
    expect(variant({ totalResultCount: false })).toBe(false);
    expect(variant({ currentPage: true })).toBe(false);
    expect(variant({ inventoryIds: [1, 2, 404] })).toBe(false);
    expect(variant({})).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The wrapper with a fake fetcher (a JS file printing page markers, then exiting).
const fixtureRecords: any[] = parseFile(SCRIPTS).records;

function fake(pages: any[][], code: number, opts: { hang?: boolean; stderr?: string; echoArgs?: boolean } = {}): Partial<AutotraderDeps> {
  const lines = pages.map((p) => `__AUTOTRADER_PAGE__${JSON.stringify(p)}__END_PAGE__`);
  const script = [
    `const NL = String.fromCharCode(10);`,
    `for (const l of ${JSON.stringify(lines)}) process.stdout.write(l + NL);`,
    `process.stderr.write(${JSON.stringify(opts.stderr ?? "[Autotrader] fake done")} + NL);`,
    opts.echoArgs ? `process.stderr.write("[Autotrader] args " + process.argv.slice(2).join(" ") + NL);` : ``,
    opts.hang ? `setInterval(() => {}, 1000);` : `process.exit(${code});`,
  ].join("\n");
  const file = join(TMP, `fake${++fakeCounter}.js`);
  writeFileSync(file, script);
  return { cmd: [process.execPath, file], timeoutMs: opts.hang ? 1500 : 30_000 };
}
const recs = (from: number, n: number) => Array.from({ length: n }, (_, k) => ({ ...fixtureRecords[0], vin: `7SAXCBE60PF${String(from + k).padStart(6, "0")}` }));

describe("scrapeAutotrader exit handling", () => {
  test("exit 0: all streamed pages are returned and streamed", async () => {
    const streamed: string[] = [];
    const r = await scrapeAutotrader(undefined, (b) => streamed.push(...b.map((x) => x.vin)), fake([recs(0, 25), recs(25, 5)], 0));
    expect(r.length).toBe(30);
    expect(streamed.length).toBe(30);
  });

  test("exit 6: ScraperIncompleteError after streaming", async () => {
    const streamed: string[] = [];
    const err = await scrapeAutotrader(undefined, (b) => streamed.push(...b.map((x) => x.vin)),
      fake([recs(0, 25)], 6, { stderr: "[Autotrader] FAILED: page cap: stopped at 2 pages" })).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(err)).toContain("page cap");
    expect(streamed.length).toBe(25);
  });

  test("exit 7: ScraperTimeoutError with the fetcher's reason", async () => {
    const err = await scrapeAutotrader(undefined, undefined, fake([recs(0, 25)], 7, { stderr: "[Autotrader] FAILED: Timed out after 480s" })).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperTimeoutError);
    expect(String(err)).toContain("Timed out after 480s");
  });

  for (const [code, reason] of [[1, "Crashed: x"], [2, "Blocked on page 1"], [4, "Pagination not honoured"], [5, "No page data on page 2"]] as const) {
    test(`exit ${code}: an error naming the reason, streamed pages kept`, async () => {
      const streamed: string[] = [];
      const err = await scrapeAutotrader(undefined, (b) => streamed.push(...b.map((x) => x.vin)),
        fake([recs(0, 3)], code, { stderr: `[Autotrader] FAILED: ${reason}` })).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ScraperIncompleteError);
      expect(err).not.toBeInstanceOf(ScraperTimeoutError);
      expect(String(err)).toContain(`code ${code}`);
      expect(String(err)).toContain(reason);
      expect(streamed.length).toBe(3);
    });
  }

  test("the internal timeout kills the fetcher: ScraperTimeoutError, streamed pages kept", async () => {
    const streamed: string[] = [];
    const err = await scrapeAutotrader(undefined, (b) => streamed.push(...b.map((x) => x.vin)), fake([recs(0, 10)], 0, { hang: true })).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperTimeoutError);
    expect(streamed.length).toBe(10);
  }, 15_000);

  test("the fetcher is given the shared model-year range", async () => {
    await expect(scrapeAutotrader(undefined, undefined, fake([], 1, { echoArgs: true }))).rejects.toThrow(`args --years ${MODEL_YEAR_RANGE}`);
  });

  test("a bad VIN in a record is dropped by the wrapper", async () => {
    const r = await scrapeAutotrader(undefined, undefined, fake([[...recs(0, 2), { ...recs(9, 1)[0], vin: "BADVIN" }]], 0));
    expect(r.length).toBe(2);
    expect(parseItem({ vin: "5YJSA1E40PF000005" })).toBeNull();
  });
});

describe("Autotrader through refresh()", () => {
  const def = (deps: Partial<AutotraderDeps>): ScraperDef => ({
    name: "Autotrader", key: "autotrader", timeout: 10_000,
    fn: (onProgress, onPartial) => scrapeAutotrader(onProgress, onPartial, deps),
  });
  const status = () => getScraperLogs(5).find((l) => l.source === "Autotrader")!;

  test("the fixture's real extractor records are stored with every field; the log says success", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([fixtureRecords], 0))] });
    expect(status().status).toBe("success");
    const row = getDb().prepare("SELECT * FROM listings WHERE vin = ?").get(V(1)) as any;
    expect(row).toMatchObject({
      source: "autotrader", url: "https://www.autotrader.com/cars-for-sale/vehicle/771?zip=10001", price: 73500, mileage: 28024,
      year: 2023, trim: "Plaid", exteriorColor: "Stealth Grey", interiorColor: "Black", dealerName: "Kian Motors",
      dealerLocation: "Plano, TX", imageUrl: "https://images.autotrader.com/hn/c/1.jpg", accidentHistory: "clean",
    });
    const salvage = getDb().prepare("SELECT titleStatus, accidentHistory FROM listings WHERE vin = ?").get(V(2)) as any;
    expect(salvage).toMatchObject({ titleStatus: "salvage", accidentHistory: "accident" });
  });

  test("cap: streamed cars are saved and the log says incomplete", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([fixtureRecords], 6, { stderr: "[Autotrader] FAILED: page cap" }))] });
    expect(status().status).toBe("incomplete");
  });

  test("the fetcher's own timeout: the log says timeout", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([fixtureRecords], 7, { stderr: "[Autotrader] FAILED: Timed out after 480s" }))] });
    expect(status().status).toBe("timeout");
  });

  test("a block: the log says error with the reason", async () => {
    await refresh(undefined, undefined, undefined, { scrapers: [def(fake([], 2, { stderr: "[Autotrader] FAILED: Blocked on page 1: HTTP 403 main-frame document" }))] });
    const log = status();
    expect(log.status).toBe("error");
    expect(log.errorMessage).toContain("HTTP 403");
  });
});

// ---------------------------------------------------------------------------
// The fetcher's in-page JavaScript in real headless Chromium (offline: each fixture is served
// at a real Autotrader URL through page.route and every other request is aborted).
describe("autotrader-fetch.py snippets in real Chromium", () => {
  const py = readFileSync(FETCHER, "utf8");
  const SNAPSHOT_JS = py.split('SNAPSHOT_JS = r"""')[1]!.split('"""')[0]!;
  const MARK_STALE_JS = py.split('MARK_STALE_JS = "')[1]!.split('"')[0]!;
  const URL = "https://www.autotrader.com/cars-for-sale/used-cars/tesla/model-x?startYear=2023&endYear=2027&maxMileage=50000&searchRadius=0&zip=10001";
  const esc = (s: string) => s.replace(/<\/script/gi, "<\\/script");
  const doc = (title: string, body: string, head = "") => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;
  // An earlier script replaces push and empties the array, as Next.js does after hydration.
  const hijack = `<script>self.__next_f = []; self.__next_f.push = function () {};</script>`;
  const payload = SCRIPTS.map((s) => `<script>${esc(s)}</script>`).join("");
  const normal = doc("Used Tesla Model X for Sale - Autotrader", `<div>results</div>` + hijack + payload + `<script src="https://www.autotrader.com/x.js"></script>`);

  const cases: Record<string, { html: string; steps: string[] }> = {
    normal: { html: normal, steps: [SNAPSHOT_JS] },
    marker: { html: doc("Autotrader", `<iframe src="https://geo.captcha-delivery.com/captcha/"></iframe>`), steps: [SNAPSHOT_JS] },
    denial: { html: doc("Access Denied", `<h1>Access Denied</h1>`), steps: [SNAPSHOT_JS] },
    // The edge block page the hosted browser got on 2026-12-09 (wording and asset path as saved)
    akamai: { html: doc("Autotrader - page unavailable", `<link href="/akamai-block/style.css"><p>We're sorry for any inconvenience, but the site is currently unavailable.</p><p>Incident Number: 18.0</p>`), steps: [SNAPSHOT_JS] },
    emptyTitle: { html: doc("", `<div>loading</div>`), steps: [SNAPSHOT_JS] },
    stale: { html: normal, steps: [MARK_STALE_JS, SNAPSHOT_JS, "__goto__", SNAPSHOT_JS] },
  };

  const out: Record<string, unknown[]> = {};
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "tmxd-at-dom-"));
    const helper = join(dir, "run.cjs");
    const job = join(dir, "job.json");
    const res = join(dir, "out.json");
    writeFileSync(job, JSON.stringify({ cases, url: URL }));
    writeFileSync(helper, [
      `const { createRequire } = require("module");`,
      `const fs = require("fs");`,
      `const req = createRequire(${JSON.stringify(join(ROOT, "package.json"))});`,
      `const { chromium } = req("playwright");`,
      `(async () => {`,
      `  const { cases, url } = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));`,
      `  const browser = await chromium.launch({ headless: true });`,
      `  const out = {};`,
      `  try {`,
      `    for (const [name, c] of Object.entries(cases)) {`,
      `      const page = await browser.newPage();`,
      `      await page.route("**/*", (route) => route.request().url() === url`,
      `        ? route.fulfill({ status: 200, contentType: "text/html", body: c.html })`,
      `        : route.abort());`,
      `      await page.goto(url);`,
      `      out[name] = [];`,
      `      for (const s of c.steps) {`,
      `        if (s === "__goto__") { await page.goto(url); continue; }`,
      `        try { out[name].push(await page.evaluate(s)); } catch (e) { out[name].push({ error: String(e) }); }`,
      `      }`,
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

  const snap = (k: string, i = 0) => {
    const v = out[k]![i];
    expect(typeof v).toBe("string");
    return JSON.parse(v as string);
  };

  test("SNAPSHOT_JS returns one JSON string; the payload survives a replaced push and decodes to the page data", () => {
    const s = snap("normal");
    expect(s.stale).toBe(false);
    expect(s.challenge_hits).toEqual([]);
    expect(s.title).toContain("Autotrader");
    expect(s.scripts.some((t: string) => t.startsWith("self.__next_f.push([1,"))).toBe(true);
    const decoded = parseFile(s.scripts);
    expect(decoded.complete).toBe(true);
    expect(decoded.pagination.totalResultCount).toBe(230);
    expect(decoded.records.length).toBe(7);
  });

  test("SNAPSHOT_JS reports a challenge marker, denial text and an empty title", () => {
    expect(snap("marker").challenge_hits).toEqual(["captcha-delivery.com"]);
    expect(snap("denial").challenge_hits).toEqual(["denial-text"]);
    expect(snap("akamai").challenge_hits).toEqual(["/akamai-block/", "denial-text"]);
    expect(snap("emptyTitle").title).toBe("");
    expect(snap("emptyTitle").challenge_hits).toEqual([]);
  });

  test("the stale flag: set by the fetcher's statement (scripts withheld), gone after a new document loads", () => {
    expect(out.stale![0]).toBe(1);
    const before = snap("stale", 1);
    expect(before.stale).toBe(true);
    expect(before.scripts).toEqual([]);
    const after = snap("stale", 2);
    expect(after.stale).toBe(false);
    expect(after.scripts.length).toBeGreaterThan(0);
  });
});

// G9-AT-NAS: on the hosted server AUTOTRADER_REMOTE=nas runs the fetch on the home NAS runner.
describe("Autotrader command selection", () => {
  test("AUTOTRADER_REMOTE=nas: scripts/remote-run.py", () => {
    const cmd = defaultAutotraderCmd({ AUTOTRADER_REMOTE: "nas" });
    expect(cmd[0]).toBe("python");
    expect(cmd[1]!.replace(/\\/g, "/")).toEndWith("scripts/remote-run.py");
  });
  test("unset or empty: the local fetcher", () => {
    for (const env of [{}, { AUTOTRADER_REMOTE: "" }]) {
      expect(defaultAutotraderCmd(env)[1]!.replace(/\\/g, "/")).toEndWith("scripts/autotrader-fetch.py");
    }
  });
  test("any other value: a warning, then the local fetcher", () => {
    const warn = console.warn;
    const seen: string[] = [];
    console.warn = (m: string) => { seen.push(String(m)); };
    try {
      expect(defaultAutotraderCmd({ AUTOTRADER_REMOTE: "NAS " })[1]!.replace(/\\/g, "/")).toEndWith("scripts/autotrader-fetch.py");
    } finally {
      console.warn = warn;
    }
    expect(seen.length).toBe(1);
    expect(seen[0]).toContain("not recognised");
  });
});
