// R3: the real Python fetchers (tesla, edmunds, cars.com) run under a fake
// `nodriver` module, through their real TS wrappers via deps.cmd. Each case
// checks the exit status the wrapper throws and the reason text it carries.
import { describe, test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { scrapeTesla } from "../src/scraper/tesla.ts";
import { scrapeEdmunds } from "../src/scraper/edmunds.ts";
import { scrapeCarsCom } from "../src/scraper/cars-com.ts";
import { ScraperIncompleteError } from "../src/scraper/types.ts";
import type { RawListing } from "../src/scraper/types.ts";

const ROOT = resolve(import.meta.dir, "..");
const SCRIPTS = {
  tesla: join(ROOT, "scripts", "tesla-fetch.py"),
  edmunds: join(ROOT, "scripts", "edmunds-fetch.py"),
  cars: join(ROOT, "scripts", "cars-com-fetch.py"),
};
const TMP = mkdtempSync(join(tmpdir(), "tmxd-fetchers-"));
afterAll(() => {
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

// The harness: installs a fake nodriver driven by a scenario file, copies
// stderr to a log, sets sys.argv (keeping --years) and runs the real script
// as __main__, so its own entry point and exit code are what the wrapper sees.
const HARNESS = join(TMP, "harness.py");
writeFileSync(HARNESS, String.raw`
import sys, types, json, re, asyncio, runpy
sys.dont_write_bytecode = True
script, scenario_path = sys.argv[1], sys.argv[2]
rest = sys.argv[3:]
S = json.load(open(scenario_path, encoding="utf-8"))

class Tee:
    def __init__(self, a, path): self.a = a; self.f = open(path, "w", encoding="utf-8")
    def write(self, s): self.a.write(s); self.f.write(s); self.f.flush(); return len(s)
    def flush(self): self.a.flush(); self.f.flush()
sys.stderr = Tee(sys.stderr, S["stderr_log"])

async def no_sleep(*_a, **_k): return None
asyncio.sleep = no_sleep

def vin(i): return "7SAXCBE60PF%06d" % i

class Value:
    def __init__(self, v): self.value = v

class Page:
    def __init__(self, url): self.url = url
    def page_num(self):
        m = re.search(r"(?:pagenumber|[?&]page)=(\d+)", self.url)
        return int(m.group(1)) if m else 1
    async def evaluate(self, expr):
        kind = S["kind"]
        if expr == "document.title":
            if kind == "cars" and "vehicledetail" in self.url:
                return "Access Denied" if self.detail() == "blocked" else "Cars.com detail"
            return S.get("title", "Inventory")
        if expr == "document.body.scrollHeight" or "scroll" in expr[:40]:
            return 0
        if kind == "edmunds":
            pages = S["pages"]
            n = self.page_num()
            if "Go to the next page" in expr:
                return ("https://www.edmunds.com/inventory/srp.html?pagenumber=%d" % (n + 1)) if n < len(pages) else "none"
            if "__PRELOADED_STATE__" in expr:
                spec = pages[n - 1]
                if spec.get("missing"):
                    return json.dumps({"missing": "no __PRELOADED_STATE__"})
                items = [{"vin": vin(i), "year": 2024, "price": 70000 + i, "mileage": 1000, "trim": "Plaid", "exteriorColor": "Red", "numberOfSeats": 6} for i in spec["vins"]]
                return json.dumps({"items": items, "total": S["total"], "pages": len(pages)})
        if kind == "cars":
            # "cards": explicit pages of {id, vin, q} (vin None = a VIN-less card;
            # q = the link's query string); "repeat": pages 2-5 repeat page 1.
            cards = S.get("cards")
            if cards is not None and S.get("repeat"):
                cards = cards + [cards[0]] * 4
            pages = [len(p) for p in cards] if cards is not None else S["search"]
            n = self.page_num()
            start = sum(pages[: n - 1])
            if "vehicledetail" in self.url:
                d = self.detail()
                if d == "error": raise RuntimeError("detail page\ncrashed")
                if d == "error_blank": raise RuntimeError("")
                if d == "empty": return None
                if d == "nonstring": return {"vin": vin(self.index())}
                if d == "no_vin": return json.dumps({"vin": ""})
                dv = S.get("detail_vins", {}).get(str(self.index()))
                return json.dumps({"vin": vin(dv if dv is not None else self.index())})
            if "links.length" in expr:
                return pages[n - 1] if n <= len(pages) else 0
            if "total-filter-count" in expr:
                return S.get("total_count", 0)
            if "SearchController" in expr:
                return S["meta"] if "meta" in S else None
            if n > len(pages):
                return json.dumps([])
            if cards is not None:
                out = []
                for c in cards[n - 1]:
                    url = "https://www.cars.com/vehicledetail/%d/" % c["id"]
                    it = {"url": url, "fullUrl": url + c.get("q", ""), "year": 2024, "price": 70000, "mileage": 1000, "trim": "Plaid"}
                    if c.get("vin") is not None:
                        it["vin"] = vin(c["vin"])
                    out.append(it)
                return json.dumps(out)
            return json.dumps([{"url": "https://www.cars.com/vehicledetail/%d/" % (start + k), "year": 2024, "price": 70000, "mileage": 1000}
                               for k in range(pages[n - 1])])
        return None
    def index(self): return int(re.search(r"vehicledetail/(\d+)/", self.url).group(1))
    def detail(self): return S.get("details", {}).get(str(self.index()), "ok")
    async def send(self, expression):
        offset = int(re.search(r'"offset": (\d+)', expression).group(1))
        resp = S["api"].get(str(offset))
        return [Value(json.dumps(resp))] if resp is not None else [Value(None)]

class Browser:
    async def get(self, url): return Page(url)
    def stop(self): pass

fake = types.ModuleType("nodriver")
async def start(**_k):
    if "crash_on_start" in S: raise RuntimeError(S["crash_on_start"])
    return Browser()
fake.start = start
fake.cdp = types.SimpleNamespace(runtime=types.SimpleNamespace(evaluate=lambda **k: k["expression"]))
sys.modules["nodriver"] = fake
sys.argv = [script] + rest
runpy.run_path(script, run_name="__main__")
`);

let n = 0;
type Kind = keyof typeof SCRIPTS;
type Run = { err: unknown; cars: RawListing[]; stderr: string };

async function run(kind: Kind, scenario: Record<string, unknown>): Promise<Run> {
  const id = ++n;
  const scen = join(TMP, `s${id}.json`);
  const log = join(TMP, `s${id}.stderr.txt`);
  writeFileSync(scen, JSON.stringify({ kind, stderr_log: log, ...scenario }));
  const deps = { cmd: ["python", "-I", HARNESS, SCRIPTS[kind], scen], timeoutMs: 60_000 };
  const cars: RawListing[] = [];
  const onBatch = (b: RawListing[]) => cars.push(...b);
  const fn = kind === "tesla" ? scrapeTesla : kind === "edmunds" ? scrapeEdmunds : scrapeCarsCom;
  let err: unknown = null;
  try {
    await fn(undefined, onBatch, deps);
  } catch (e) {
    err = e;
  }
  const stderr = existsSync(log) ? readFileSync(log, "utf-8") : "";
  return { err, cars, stderr };
}

/** Last [Source] stderr line, which the wrapper puts in its error. */
const lastTagged = (stderr: string, tag: string) =>
  stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith(tag)).pop() ?? "";

function expectError(r: Run, code: number, reason: RegExp) {
  expect(r.err).toBeInstanceOf(Error);
  expect(r.err).not.toBeInstanceOf(ScraperIncompleteError);
  expect(String(r.err)).toContain(`exited with code ${code}`);
  expect(String(r.err)).toMatch(reason);
}
function expectHealthy(r: Run) {
  expect(r.err).toBeNull();
  expect(r.stderr).not.toContain("FAILED");
}

const range = (a: number, b: number) => Array.from({ length: b - a }, (_, k) => a + k);
const results = (a: number, b: number) =>
  range(a, b).map((i) => ({ VIN: `7SAXCBE60PF${String(i).padStart(6, "0")}`, Price: 70000, Odometer: 1000, Year: 2024, TrimName: "Plaid" }));
const apiPage = (total: number, a: number, b: number) => ({ total_matches_found: String(total), results: results(a, b) });

// ---------------------------------------------------------------------------
describe("tesla-fetch.py", () => {
  test("API error on the first request: error naming the API error", async () => {
    const r = await run("tesla", { api: { "0": { error: 503 } } });
    expectError(r, 3, /FAILED: API error at offset 0: 503/);
    expect(r.cars.length).toBe(0);
  });

  test("API error on page 2: error naming it, page 1 kept", async () => {
    const r = await run("tesla", { api: { "0": apiPage(80, 0, 50), "50": { error: 500 } } });
    expectError(r, 3, /FAILED: API error at offset 50: 500/);
    expect(r.cars.length).toBe(50);
  });

  test("an uncaught exception exits 1 with the message on one line", async () => {
    const r = await run("tesla", { crash_on_start: "chrome\n  not found" });
    expectError(r, 1, /FAILED: Crashed: chrome not found/);
  });

  test("an uncaught exception with an empty message names the exception type", async () => {
    const r = await run("tesla", { crash_on_start: "" });
    expectError(r, 1, /FAILED: Crashed: RuntimeError/);
  });

  test("healthy control: two pages reach the total, exit 0, no FAILED line", async () => {
    const r = await run("tesla", { api: { "0": apiPage(80, 0, 50), "50": apiPage(80, 50, 80) } });
    expectHealthy(r);
    expect(r.cars.length).toBe(80);
  });
});

// ---------------------------------------------------------------------------
describe("edmunds-fetch.py", () => {
  const p = (a: number, b: number) => ({ vins: range(a, b) });
  const MISSING = { missing: true };

  test("missing state on the middle page: error, other pages kept", async () => {
    const r = await run("edmunds", { total: 6, pages: [p(0, 2), MISSING, p(4, 6)] });
    expectError(r, 5, /FAILED: No page state on page 2/);
    expect(r.cars.length).toBe(4);
  });

  test("missing state on the last page: error", async () => {
    const r = await run("edmunds", { total: 6, pages: [p(0, 2), p(2, 4), MISSING] });
    expectError(r, 5, /FAILED: No page state on page 3/);
    expect(r.cars.length).toBe(4);
  });

  test("a 0-new stall ending on the last page of 3: short count", async () => {
    const r = await run("edmunds", { total: 6, pages: [p(0, 2), p(0, 2), p(0, 2)] });
    expectError(r, 4, /FAILED: No new items for 2 pages at page 3: short: 2 of 6/);
    expect(r.cars.length).toBe(2);
    expect(r.stderr).not.toContain("[Edmunds] short:"); // no second, redundant reason line
  });

  test("the same stall on a 4-page search stops early: short count", async () => {
    const r = await run("edmunds", { total: 8, pages: [p(0, 2), p(0, 2), p(0, 2), p(6, 8)] });
    expectError(r, 4, /FAILED: No new items for 2 pages at page 3: short: 2 of 8/);
    expect(r.cars.length).toBe(2);
  });

  test("one repeated final page (2 pages, total 4): short count", async () => {
    const r = await run("edmunds", { total: 4, pages: [p(0, 2), p(0, 2)] });
    expectError(r, 4, /FAILED: short: 2 of 4/);
    expect(r.cars.length).toBe(2);
  });

  test("page 3 repeating page 2 of 3: short count", async () => {
    const r = await run("edmunds", { total: 6, pages: [p(0, 2), p(2, 4), p(2, 4)] });
    expectError(r, 4, /FAILED: short: 4 of 6/);
    expect(r.cars.length).toBe(4);
  });

  test("healthy control: a cross-page duplicate and a VIN-less listing leave it short, but every page brings new items", async () => {
    // total 8: 6 unique VINs + one repeated on page 2 + one VIN-less row the page JS drops
    const r = await run("edmunds", { total: 8, pages: [p(0, 2), { vins: [1, 2, 3] }, p(4, 6)] });
    expectHealthy(r);
    expect(r.cars.length).toBe(6);
  });
});

// ---------------------------------------------------------------------------
describe("cars-com-fetch.py", () => {
  test("non-consecutive blocked details: error naming the first block, good cars kept", async () => {
    const r = await run("cars", { search: [10], details: { "1": "blocked", "4": "blocked" } });
    expectError(r, 2, /FAILED: Detail 2\/10 blocked/);
    expect(r.cars.length).toBe(8);
  });

  test("all 4 details blocked: error", async () => {
    const r = await run("cars", { search: [4], details: { "0": "blocked", "1": "blocked", "2": "blocked", "3": "blocked" } });
    expectError(r, 2, /FAILED: Detail 1\/4 blocked/);
    expect(r.cars.length).toBe(0);
  });

  test("one detail exception among good ones: exit 3, message on one line", async () => {
    const r = await run("cars", { search: [6], details: { "2": "error" } });
    expectError(r, 3, /FAILED: Detail 3\/6 error: detail page crashed/);
    expect(r.cars.length).toBe(5);
  });

  test("a detail exception with an empty message names the exception type", async () => {
    const r = await run("cars", { search: [3], details: { "1": "error_blank" } });
    expectError(r, 3, /FAILED: Detail 2\/3 error: RuntimeError/);
  });

  test("one empty-evaluate detail: exit 3", async () => {
    const r = await run("cars", { search: [6], details: { "2": "empty" } });
    expectError(r, 3, /FAILED: Detail 3\/6 returned no data/);
    expect(r.cars.length).toBe(5);
  });

  test("5 no-VIN details followed by good ones: exit 0, later cars kept", async () => {
    const details = Object.fromEntries(range(0, 6).map((i) => [String(i), "no_vin"]));
    const r = await run("cars", { search: [9], details });
    expectHealthy(r);
    expect(r.cars.length).toBe(3);
  });

  test("detail cap alone: incomplete, message names the cap", async () => {
    const r = await run("cars", { search: [50, 15] });
    expect(r.err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(r.err)).toMatch(/FAILED: detail cap: 60 of 65 listings/);
    expect(r.cars.length).toBe(60);
  });

  test("detail cap plus a blocked detail: error naming the block", async () => {
    const r = await run("cars", { search: [50, 15], details: { "2": "blocked" } });
    expectError(r, 2, /FAILED: Detail 3\/60 blocked/);
    expect(r.cars.length).toBe(59);
  });

  test("both caps: incomplete, the first cap reason (page cap) is kept", async () => {
    const r = await run("cars", { search: [20, 20, 20, 20, 20] });
    expect(r.err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(r.err)).toMatch(/FAILED: page cap: stopped at 5 search pages/);
    expect(r.stderr).toContain("detail cap: 60 of 100 listings");
  });

  test("healthy control: every detail found, exit 0, no FAILED line", async () => {
    const r = await run("cars", { search: [6] });
    expectHealthy(r);
    expect(r.cars.length).toBe(6);
  });

  // 4g-C: card VINs, dedup and the per-page diagnostics. A card is {id, vin, q}:
  // its url is vehicledetail/<id>/, its fullUrl adds q, and vin null means VIN-less
  // (the detail page then gives VIN <id>, or detail_vins[id]).
  const cd = (id: number, v: number | null = id, q = "") => ({ id, vin: v, q });
  const cardPage = (from: number, n: number) => range(from, from + n).map((i) => cd(i));
  const vinsOf = (r: Run) => r.cars.map((c) => c.vin);
  const noDetails = (r: Run) => expect(r.stderr).toContain("Fetching 0 detail pages");

  test("24 links with 2 repeated cars under other URLs: 22 cars, each VIN streamed once, no detail requests", async () => {
    const p1 = [...cardPage(0, 22), cd(100, 3, "?sid=s1"), cd(101, 7, "?sid=s2")];
    const r = await run("cars", { cards: [p1] });
    expectHealthy(r);
    expect(r.cars.length).toBe(22);
    expect(new Set(vinsOf(r)).size).toBe(22);
    noDetails(r);
  });

  test("a last page of 10 cars with two identical links each stops the loop, as today", async () => {
    const p2 = range(30, 40).flatMap((i) => [cd(i, i, "?a=1"), cd(i, i, "?a=1")]);
    const r = await run("cars", { cards: [cardPage(0, 24), p2, cardPage(50, 24)] });
    expectHealthy(r);
    expect(r.stderr).not.toContain("Loading page 3");
    expect(r.cars.length).toBe(34);
  });

  test("a card-VIN copy of an already-emitted car settles a URL a VIN-less card had queued: one car, no detail", async () => {
    const r = await run("cars", { cards: [[cd(1, 1), cd(2, null), cd(2, 1, "?sid=x")]] });
    expectHealthy(r);
    expect(r.stderr).toMatch(/\[Cars\.com\] page 1: .*distinct links 3, new VINs 1, waiting for detail 0,/);
    expect(vinsOf(r)).toEqual(["7SAXCBE60PF000001"]);
    noDetails(r);
  });

  test("VIN-less copy first, card-VIN copy of the same URL later on the page: one car, no detail", async () => {
    const r = await run("cars", { cards: [[cd(5, null), cd(5, 5, "?sid=x")]] });
    expectHealthy(r);
    expect(r.cars.length).toBe(1);
    noDetails(r);
  });

  test("VIN-less copy on page 1, card-VIN copy of the same URL on page 2: one car, no detail", async () => {
    const r = await run("cars", { cards: [[cd(500, null), ...cardPage(0, 20)], [cd(500, 500, "?sid=x")]] });
    expectHealthy(r);
    expect(r.cars.length).toBe(21);
    expect(new Set(vinsOf(r)).size).toBe(21);
    noDetails(r);
  });

  test("card-VIN copy first, VIN-less copy of the same URL later: one car, no detail", async () => {
    const r = await run("cars", { cards: [[cd(5, 5), cd(5, null, "?sid=x")]] });
    expectHealthy(r);
    expect(r.cars.length).toBe(1);
    noDetails(r);
  });

  test("a VIN-less card whose detail VIN was already emitted: one car", async () => {
    const r = await run("cars", { cards: [[cd(5, 5), cd(600, null)]], detail_vins: { "600": 5 } });
    expectHealthy(r);
    expect(r.stderr).toContain("Fetching 1 detail pages");
    expect(r.cars.length).toBe(1);
  });

  test("a VIN-less card whose detail VIN is new: one more car", async () => {
    const r = await run("cars", { cards: [[cd(5, 5), cd(600, null)]] });
    expectHealthy(r);
    expect(r.stderr).toContain("Fetching 1 detail pages");
    expect(r.cars.length).toBe(2);
    expect(new Set(vinsOf(r)).size).toBe(2);
  });

  test("65 card-VIN cars over 4 pages: no detail cap, 65 cars", async () => {
    const r = await run("cars", { cards: [cardPage(0, 20), cardPage(20, 20), cardPage(40, 20), cardPage(60, 5)] });
    expectHealthy(r);
    expect(r.cars.length).toBe(65);
    noDetails(r);
  });

  test("a non-string evaluate result on a detail page: exit 3, page script error", async () => {
    const r = await run("cars", { search: [3], details: { "1": "nonstring" } });
    expectError(r, 3, /FAILED: Detail 2\/3 page script error/);
    expect(r.cars.length).toBe(2);
  });

  test("the summary sample lines print with numbers", async () => {
    const r = await run("cars", { cards: [cardPage(0, 3)] });
    expectHealthy(r);
    expect(r.stderr).toMatch(/VIN=7SAXCBE60PF000000 \$70,000 2024 Plaid 1,000mi/);
  });

  test("a card-VIN page repeated as pages 2-5: page cap, incomplete (today's rule still fires)", async () => {
    const r = await run("cars", { cards: [cardPage(0, 22)], repeat: true });
    expect(r.err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(r.err)).toMatch(/FAILED: page cap: stopped at 5 search pages/);
    expect(r.cars.length).toBe(22);
  });

  test("diagnostics: the page line shows link counts, new VINs, waiting URLs and the page's metadata", async () => {
    const meta = JSON.stringify({ page: 1, total_pages: 2, total_listings: 28 });
    const r = await run("cars", { cards: [[...cardPage(0, 22), cd(100, 3, "?s")]], meta });
    expectHealthy(r);
    expect(r.stderr).toContain(
      "[Cars.com] page 1: links before scroll 23, links after scroll 23, distinct links 23, new VINs 22, waiting for detail 0, metadata page 1, total_pages 2, total_listings 28");
  });

  test("the Done total counts each car once after detail pages", async () => {
    const all = await run("cars", { search: [6] });
    expect(all.stderr).toContain("Done — 6 listings with VINs (6 total)");
    const mixed = await run("cars", { cards: [[cd(5, 5), cd(600, null)]] });
    expect(mixed.stderr).toContain("Done — 2 listings with VINs (2 total)");
    const dupDetail = await run("cars", { cards: [[cd(5, 5), cd(600, null)]], detail_vins: { "600": 5 } });
    expect(dupDetail.stderr).toContain("Done — 1 listings with VINs (1 total)");
    const capped = await run("cars", { search: [50, 15] });
    expect(capped.stderr).toContain("Done — 60 listings with VINs (65 total)");
    // failed and VIN-less detail pages stay counted as listings without VINs
    const failed = await run("cars", { search: [6], details: { "1": "error", "3": "no_vin" } });
    expect(failed.stderr).toContain("Done — 4 listings with VINs (6 total)");
  });

  test("diagnostics: new VINs and URLs waiting for detail are exact in any card order", async () => {
    const p1 = [...cardPage(0, 19), cd(99, null)];
    const line2 = (r: Run) => r.stderr.split(/\r?\n/).find((l) => l.startsWith("[Cars.com] page 2:")) ?? "";
    const withNew = await run("cars", { cards: [p1, [cd(99, 1), cd(200, 200)]] });
    expectHealthy(withNew);
    expect(withNew.stderr).toContain("distinct links 20, new VINs 19, waiting for detail 1,");
    expect(line2(withNew)).toContain("distinct links 2, new VINs 1, waiting for detail 0,");
    expect(withNew.cars.length).toBe(20);
    const without = await run("cars", { cards: [p1, [cd(99, 1)]] });
    expect(line2(without)).toContain("distinct links 1, new VINs 0, waiting for detail 0,");
    expect(without.cars.length).toBe(19);
    const own = await run("cars", { cards: [p1, [cd(99, 99)]] });
    expect(line2(own)).toContain("distinct links 1, new VINs 1, waiting for detail 0,");
    expect(own.cars.length).toBe(20);
    expect(own.stderr).toContain("Fetching 0 detail pages");
    // the queued URL and another URL carrying the same new VIN, in both orders
    for (const p2 of [[cd(200, 99), cd(99, 99)], [cd(99, 99), cd(200, 99)]]) {
      const r = await run("cars", { cards: [p1, p2] });
      expect(line2(r)).toContain("distinct links 2, new VINs 1, waiting for detail 0,");
      expect(r.cars.length).toBe(20);
      expect(r.stderr).toContain("Fetching 0 detail pages");
    }
  });

  test("diagnostics: an empty later page still logs its line, and the run stops as before", async () => {
    const meta = JSON.stringify({ page: 2, total_pages: 2, total_listings: 24 });
    const r = await run("cars", { cards: [cardPage(0, 24), []], meta });
    expectHealthy(r);
    expect(r.cars.length).toBe(24);
    expect(r.stderr).toContain("Page 2: 0 results, stopping");
    expect(r.stderr).toContain(
      "[Cars.com] page 2: links after scroll 0, distinct links 0, new VINs 0, waiting for detail 0, metadata page 2, total_pages 2, total_listings 24");
    expect(r.stderr).not.toContain("Loading page 3");
  });

  test("a known total counts distinct cars: 24 links of 22 cars with total 22 stops, with total 24 reads on", async () => {
    const p1 = [...cardPage(0, 22), cd(100, 3, "?sid=s1"), cd(101, 7, "?sid=s2")];
    const stop = await run("cars", { cards: [p1, cardPage(50, 5)], total_count: 22 });
    expectHealthy(stop);
    expect(stop.stderr).toContain("Collected 22 >= 22 reported, stopping");
    expect(stop.stderr).not.toContain("Loading page 2");
    const more = await run("cars", { cards: [p1, cardPage(50, 5)], total_count: 24 });
    expectHealthy(more);
    expect(more.stderr).toContain("Loading page 2");
    expect(more.cars.length).toBe(27);
  });

  test("a non-number total from the page counts as unknown", async () => {
    for (const total_count of ["30", true, { n: 30 }]) {
      const r = await run("cars", { cards: [cardPage(0, 3)], total_count });
      expectHealthy(r);
      expect(r.stderr).not.toContain("Page reports");
      expect(r.cars.length).toBe(3);
    }
  });

  test("diagnostics: a non-string, non-dict or missing metadata answer logs n/a and the run is unaffected", async () => {
    for (const meta of [{ page: 1 }, 7, "[1, 2]", "{bad json", undefined]) {
      const r = await run("cars", { cards: [cardPage(0, 3)], ...(meta === undefined ? {} : { meta }) });
      expectHealthy(r);
      expect(r.cars.length).toBe(3);
      expect(r.stderr).toContain("new VINs 3, waiting for detail 0, metadata page n/a, total_pages n/a, total_listings n/a");
    }
  });
});

test("the FAILED line is the last tagged stderr line (what the wrapper reports)", async () => {
  const r = await run("edmunds", { total: 6, pages: [{ vins: [0, 1] }, { missing: true }, { vins: [4, 5] }] });
  expect(lastTagged(r.stderr, "[Edmunds]")).toBe("[Edmunds] FAILED: No page state on page 2");
});
