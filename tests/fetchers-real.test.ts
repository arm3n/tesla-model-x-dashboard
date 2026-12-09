// R3: the real Python fetchers (tesla, edmunds, cars.com, autotrader) run under a fake
// `nodriver` module, through their real TS wrappers via deps.cmd. Each case
// checks the exit status the wrapper throws and the reason text it carries.
import { describe, test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { scrapeTesla } from "../src/scraper/tesla.ts";
import { scrapeEdmunds } from "../src/scraper/edmunds.ts";
import { scrapeCarsCom } from "../src/scraper/cars-com.ts";
import { scrapeAutotrader } from "../src/scraper/autotrader.ts";
import { ScraperIncompleteError, ScraperTimeoutError } from "../src/scraper/types.ts";
import type { RawListing } from "../src/scraper/types.ts";

const ROOT = resolve(import.meta.dir, "..");
const SCRIPTS = {
  tesla: join(ROOT, "scripts", "tesla-fetch.py"),
  edmunds: join(ROOT, "scripts", "edmunds-fetch.py"),
  cars: join(ROOT, "scripts", "cars-com-fetch.py"),
  autotrader: join(ROOT, "scripts", "autotrader-fetch.py"),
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

real_sleep = asyncio.sleep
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
            # q = the link's query string); "repeat": pages 2-8 repeat page 1.
            cards = S.get("cards")
            if cards is not None and S.get("repeat"):
                cards = cards + [cards[0]] * 7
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

# Autotrader: pages keyed by page number (firstRecord / 25 + 1). A page spec:
# ids (organic), extra (sponsored), total, current (default N), status (default 200),
# challenge, title, missing (a field to drop), bad (field -> value), stale_polls,
# nonstring_polls, empty_polls (polls with an empty title and no data), unresolved, hang.
def at_item(i):
    return {"vin": vin(i), "year": 2024, "mileage": {"value": "1,000"}, "pricingDetail": {"salePrice": 70000 + i},
            "ownerId": 1, "ownerName": "Dealer", "vdpBaseUrl": "/cars-for-sale/vehicle/%d" % i,
            "trim": {"code": "TESMODX|Plaid"}, "vhrPreview": ["NO_SALVAGE_TITLE", "NO_ACCIDENTS_REPORTED"]}

def at_scripts(spec, n):
    ids = spec.get("ids", [])
    inv = {str(i): at_item(i) for i in ids + spec.get("extra", [])}
    for i in S.get("drop", []):
        if str(i) in inv:
            inv[str(i)]["vin"] = "5YJSA1E40PF%06d" % i
    for i in spec.get("unresolved", []):
        inv.pop(str(i), None)
    pd = {"inventory": inv, "owners": {"1": {"location": {"address": {"city": "Austin", "state": "TX"}}}},
          "inventoryIds": ids, "totalResultCount": spec.get("total", S.get("total", 0)),
          "currentPage": spec.get("current", n)}
    if spec.get("missing"):
        pd.pop(spec["missing"], None)
    pd.update(spec.get("bad", {}))
    text = "caf\u00e9 \u1160"
    stream = "79:T%x,%s" % (len(text.encode("utf-8")), text) + "17:" + json.dumps({"props": {"pageData": pd}}) + "\n"
    return ["(self.__next_f=self.__next_f||[]).push([0])", "self.__next_f.push([1," + json.dumps(stream) + "])"]

class ATTab:
    def __init__(self):
        self.target = types.SimpleNamespace(target_id="main")
        self.handlers = []
        self.url = "about:blank"
        self.stale = False
        self.polls = 0
    def n(self):
        m = re.search(r"[?&]firstRecord=(\d+)", self.url)
        return int(m.group(1)) // 25 + 1 if m else 1
    def spec(self):
        return S["pages"][self.n() - 1] if self.n() <= len(S["pages"]) else {"ids": []}
    def add_handler(self, ev, fn): self.handlers.append(fn)
    async def send(self, cmd):
        if isinstance(cmd, tuple) and cmd[0] == "navigate":
            self.url = cmd[1]
            self.polls = 0
            print("[harness] nav " + self.url, file=sys.stderr)
            st = self.spec().get("status", 200)
            ev = types.SimpleNamespace(type_="Document", frame_id="main", response=types.SimpleNamespace(status=st))
            for h in self.handlers: h(ev)
        return None
    async def evaluate(self, expr, return_by_value=False):
        if expr.startswith("window.__at_prev = 1"):
            self.stale = True
            return 1
        if "__at_prev" not in expr:
            return None
        if self.url == "about:blank":
            return json.dumps({"stale": False, "title": "", "challenge_hits": [], "scripts": []})
        spec = self.spec()
        self.polls += 1
        if spec.get("hang"):
            await real_sleep(30)
        stale = self.polls <= spec.get("stale_polls", 0)
        if stale:
            # the old page is still mounted: its flag is set, its data would be page N-1's
            return json.dumps({"stale": True, "title": "old", "challenge_hits": [], "scripts": []})
        if self.polls <= spec.get("nonstring_polls", 0):
            return {"not": "a string"}
        if self.polls <= spec.get("empty_polls", 0):
            return json.dumps({"stale": False, "title": "", "challenge_hits": [], "scripts": []})
        hits = ["captcha-delivery.com"] if spec.get("challenge") else []
        scripts = [] if spec.get("nodata") else at_scripts(spec, self.n())
        return json.dumps({"stale": False, "title": spec.get("title", "Used Tesla Model X - Autotrader"),
                           "challenge_hits": hits, "scripts": scripts})

class Browser:
    async def get(self, url):
        if S["kind"] == "autotrader": return ATTab()
        print("[harness] get " + url, file=sys.stderr)
        return Page(url)
    def stop(self): print("[harness] stop", file=sys.stderr)

REGISTERED = set()
fake = types.ModuleType("nodriver")
async def start(**k):
    print("[harness] start headless=%r args=%s" % (k.get("headless"), json.dumps(k.get("browser_args"))), file=sys.stderr)
    if "crash_on_start" in S: raise RuntimeError(S["crash_on_start"])
    b = Browser()
    REGISTERED.add(b)  # nodriver registers the instance once Chrome is launched
    if S.get("start_delay"):
        await real_sleep(S["start_delay"])
    return b
fake.start = start
fake.util = types.SimpleNamespace(get_registered_instances=lambda: REGISTERED)
fake.cdp = types.SimpleNamespace(
    runtime=types.SimpleNamespace(evaluate=lambda **k: k["expression"]),
    page=types.SimpleNamespace(navigate=lambda url: ("navigate", url)),
    network=types.SimpleNamespace(enable=lambda: ("enable",), ResponseReceived="ResponseReceived",
                                  ResourceType=types.SimpleNamespace(DOCUMENT="Document")),
)
sys.modules["nodriver"] = fake
sys.argv = [script] + rest
runpy.run_path(script, run_name="__main__")
`);

let n = 0;
type Kind = keyof typeof SCRIPTS;
type Run = { err: unknown; cars: RawListing[]; stderr: string };

async function run(kind: Kind, scenario: Record<string, unknown>, args: string[] = []): Promise<Run> {
  const id = ++n;
  const scen = join(TMP, `s${id}.json`);
  const log = join(TMP, `s${id}.stderr.txt`);
  writeFileSync(scen, JSON.stringify({ kind, stderr_log: log, ...scenario }));
  const deps = { cmd: ["python", "-I", HARNESS, SCRIPTS[kind], scen, ...args], timeoutMs: 60_000 };
  const cars: RawListing[] = [];
  const onBatch = (b: RawListing[]) => cars.push(...b);
  const fn = kind === "tesla" ? scrapeTesla : kind === "edmunds" ? scrapeEdmunds
    : kind === "autotrader" ? scrapeAutotrader : scrapeCarsCom;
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
const gets = (r: Run) => r.stderr.split(/\r?\n/).filter((l) => l.startsWith("[harness] get ")).map((l) => l.slice(14));

describe("edmunds-fetch.py", () => {
  const p = (a: number, b: number) => ({ vins: range(a, b) });
  const MISSING = { missing: true };

  test("the search asks for every Model X trim: no trim parameter, the other filters unchanged", async () => {
    const r = await run("edmunds", { total: 2, pages: [p(0, 2)] });
    expect(r.err).toBeNull();
    expect(gets(r)[0]).toBe("https://www.edmunds.com/inventory/srp.html?inventorytype=used&make=tesla&model=tesla|model-x&radius=6000&sort=price%3Aasc&year=2023-2027&maxMileage=50000&maxPrice=85000");
  });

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
  test("the search asks for every Model X trim: no trims[] parameter, the other filters unchanged", async () => {
    const r = await run("cars", { search: [3] });
    expect(r.err).toBeNull();
    expect(gets(r)[0]).toBe("https://www.cars.com/shopping/results/?stock_type=used&makes[]=tesla&models[]=tesla-model_x&list_price_max=85000&mileage_max=50000&maximum_distance=all&page_size=100&year_min=2023&year_max=2027");
  });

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
    const r = await run("cars", { search: [20, 20, 20, 20, 20, 20, 20, 20] });
    expect(r.err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(r.err)).toMatch(/FAILED: page cap: stopped at 8 search pages/);
    expect(r.stderr).toContain("detail cap: 60 of 160 listings");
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

  test("a card-VIN page repeated as pages 2-8: page cap, incomplete (today's rule still fires)", async () => {
    const r = await run("cars", { cards: [cardPage(0, 22)], repeat: true });
    expect(r.err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(r.err)).toMatch(/FAILED: page cap: stopped at 8 search pages/);
    expect(r.cars.length).toBe(22);
  });

  // Synthetic scenarios for the 8-page cap. Pages 1-5 copy the shape seen on
  // 2026-12-03 (24 cards each, 99 distinct cars, a reported total of 140); what
  // the site returns after page 5 has not been observed, so both outcomes are pinned.
  const searchLoads = (r: Run) => gets(r).filter((u) => u.includes("/shopping/results/")).length;
  const firstFivePages = () => {
    const pages: ReturnType<typeof cd>[][] = [];
    let id = 1000;
    let v = 0;
    for (const fresh of [24, 19, 19, 19, 18]) {
      // `fresh` new cars, then repeats of cars from page 1 under new links
      pages.push(range(0, 24).map((k) => cd(id++, k < fresh ? v++ : k - fresh)));
    }
    return { pages, nextId: id, nextVin: v };
  };

  test("assumed: a short page 6 and an empty page 7: 7 search pages, done, every distinct car", async () => {
    const { pages, nextId, nextVin } = firstFivePages();
    const p6 = range(0, 20).map((k) => cd(nextId + k, k < 10 ? nextVin + k : k - 10));
    const r = await run("cars", { cards: [...pages, p6], total_count: 140 });
    expectHealthy(r);
    expect(searchLoads(r)).toBe(7);
    expect(r.stderr).toContain("Page 7: 0 results, stopping");
    expect(new Set(vinsOf(r)).size).toBe(109);
    expect(r.cars.length).toBe(109);
  });

  test("assumed: full pages repeat past the last page: stops at the 8-page cap, incomplete", async () => {
    const { pages, nextId, nextVin } = firstFivePages();
    const p6 = range(0, 24).map((k) => cd(nextId + k, nextVin + k));
    const r = await run("cars", { cards: [...pages, p6, p6, p6], total_count: 140 });
    expect(r.err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(r.err)).toMatch(/FAILED: page cap: stopped at 8 search pages/);
    expect(searchLoads(r)).toBe(8);
    expect(r.cars.length).toBe(123);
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

// ---------------------------------------------------------------------------
// Autotrader (scraper plan v6 + addendum 1 v4): pages are loaded at firstRecord=(N-1)*25,
// never through a link. A page is {ids, extra, total, ...}; ids are organic, extra sponsored.
describe("autotrader-fetch.py", () => {
  const ids = (a: number, b: number) => range(a, b);
  const navs = (r: Run) => r.stderr.split(/\r?\n/).filter((l) => l.startsWith("[harness] nav ")).map((l) => l.slice(14));
  const vinsOf = (r: Run) => r.cars.map((c) => c.vin);
  const two = (args: string[] = []) => ["--max-pages", "2", ...args];

  test("healthy 3-page run (total 55): pages 2 and 3 at firstRecord 25 and 50, sponsored kept but not counted, exit 0", async () => {
    const r = await run("autotrader", { total: 55, pages: [
      { ids: ids(0, 25) }, { ids: ids(25, 50), extra: ids(900, 908) }, { ids: ids(50, 55) }] });
    expectHealthy(r);
    const n = navs(r);
    expect(n.length).toBe(3);
    expect(n[0]).not.toContain("firstRecord");
    expect(n[1]).toMatch(/&firstRecord=25$/);
    expect(n[2]).toMatch(/&firstRecord=50$/);
    expect(r.cars.length).toBe(63);
    expect(new Set(vinsOf(r)).size).toBe(63);
  });

  test("page 1 valid, total 230, --max-pages 2: page 2 at firstRecord=25, exit 6, both pages kept", async () => {
    const r = await run("autotrader", { total: 230, pages: [{ ids: ids(0, 25) }, { ids: ids(25, 50) }] }, two());
    expect(r.err).toBeInstanceOf(ScraperIncompleteError);
    expect(String(r.err)).toMatch(/FAILED: page cap: stopped at 2 pages, 50 of 230 results/);
    expect(navs(r).length).toBe(2);
    expect(r.cars.length).toBe(50);
  });

  test("healthy control: a dropped card and a cross-page duplicate leave seen VINs below the total, exit 0", async () => {
    // page 2's sponsored card repeats a page-1 VIN; one organic id is a non-Model-X VIN (dropped)
    const pages = [{ ids: ids(0, 25) }, { ids: ids(25, 30), extra: [3] }];
    const r = await run("autotrader", { total: 30, pages, drop: [27] });
    expectHealthy(r);
    expect(r.cars.length).toBe(29);
  });

  test("boundary shift: page 2 shares 2 of 25 ids with page 1, accepted", async () => {
    const r = await run("autotrader", { total: 75, pages: [{ ids: ids(0, 25) }, { ids: [23, 24, ...ids(25, 48)] }, { ids: ids(48, 73) }] });
    expectHealthy(r);
    expect(navs(r).length).toBe(3);
  });

  test("half rule: 13 of 25 unseen accepted, 12 of 25 rejected", async () => {
    const ok = await run("autotrader", { total: 50, pages: [{ ids: ids(0, 25) }, { ids: [...ids(13, 25), ...ids(25, 38)] }] });
    expectHealthy(ok);
    const bad = await run("autotrader", { total: 50, pages: [{ ids: ids(0, 25) }, { ids: [...ids(12, 25), ...ids(25, 37)] }] });
    expectError(bad, 4, /FAILED: Pagination not honoured: page 2 has 12 of 25 organic ids unseen/);
    expect(bad.cars.length).toBe(25);
  });

  test("half rule equality: 12 of 24 unseen (total 49) is exit 4 with no further navigation; 13 of 24 is accepted", async () => {
    const eq = await run("autotrader", { total: 49, pages: [{ ids: ids(0, 25) }, { ids: [...ids(13, 25), ...ids(25, 37)] }, { ids: ids(37, 49) }] });
    expectError(eq, 4, /FAILED: Pagination not honoured: page 2 has 12 of 24 organic ids unseen/);
    expect(navs(eq).length).toBe(2);
    expect(eq.cars.length).toBe(25);
    const ok = await run("autotrader", { total: 49, pages: [{ ids: ids(0, 25) }, { ids: [...ids(14, 25), ...ids(25, 38)] }] });
    expectHealthy(ok);
  });

  test("page 2 repeats page 1's organic ids while its sponsored cards add new VINs: exit 4", async () => {
    const r = await run("autotrader", { total: 50, pages: [{ ids: ids(0, 25) }, { ids: ids(0, 25), extra: ids(900, 908) }] });
    expectError(r, 4, /FAILED: Pagination not honoured: page 2 has 0 of 25/);
    expect(r.cars.length).toBe(25);
  });

  test("page 3 repeating page 1 after a distinct page 2: exit 4 (the check is cumulative)", async () => {
    const r = await run("autotrader", { total: 100, pages: [{ ids: ids(0, 25) }, { ids: ids(25, 50) }, { ids: ids(0, 25) }] });
    expectError(r, 4, /FAILED: Pagination not honoured: page 3 has 0 of 25/);
    expect(r.cars.length).toBe(50);
  });

  test("page 2 with no organic ids while the total says more: exit 4", async () => {
    const r = await run("autotrader", { total: 50, pages: [{ ids: ids(0, 25) }, { ids: [], extra: ids(900, 903) }] });
    expectError(r, 4, /FAILED: Pagination not honoured: page 2 has 0 of 0/);
    expect(r.cars.length).toBe(25);
  });

  test("currentPage wrong on page 1: exit 4, no page 2", async () => {
    const r = await run("autotrader", { total: 230, pages: [{ ids: ids(0, 25), current: 10 }] });
    expectError(r, 4, /FAILED: Pagination not honoured: page 1 reports currentPage 10/);
    expect(navs(r).length).toBe(1);
    expect(r.cars.length).toBe(0);
  });

  test("page 2 reports currentPage 1: exit 4, page 1 kept, no page 3", async () => {
    const r = await run("autotrader", { total: 230, pages: [{ ids: ids(0, 25) }, { ids: ids(25, 50), current: 1 }] });
    expectError(r, 4, /FAILED: Pagination not honoured: page 2 reports currentPage 1/);
    expect(navs(r).length).toBe(2);
    expect(r.cars.length).toBe(25);
  });

  test("page 1 with no cards: total above 0 is exit 4, total 0 is exit 0", async () => {
    const more = await run("autotrader", { total: 10, pages: [{ ids: [] }] });
    expectError(more, 4, /FAILED: Page 1 has no results but the total is 10/);
    const none = await run("autotrader", { total: 0, pages: [{ ids: [] }] });
    expectHealthy(none);
    expect(none.cars.length).toBe(0);
  });

  for (const page of [1, 2]) {
    test(`missing or ill-typed page data on page ${page}: exit 5, earlier pages kept`, async () => {
      const bads: Record<string, unknown>[] = [
        { missing: "currentPage" }, { missing: "totalResultCount" }, { missing: "inventoryIds" }, { missing: "inventory" },
        { bad: { totalResultCount: -1 } }, { bad: { totalResultCount: true } }, { bad: { currentPage: "1" } },
        { unresolved: [page === 1 ? 3 : 30] }, { nodata: true },
      ];
      for (const b of bads) {
        const pages = page === 1 ? [{ ids: ids(0, 25), ...b }] : [{ ids: ids(0, 25) }, { ids: ids(25, 50), ...b }];
        const r = await run("autotrader", { total: 100, pages });
        expectError(r, 5, new RegExp(`FAILED: No page data on page ${page}: page data missing`));
        expect(r.cars.length).toBe(page === 1 ? 0 : 25);
      }
    });
  }

  test("stale document: page 2's first polls still see page 1 mounted; the run waits and reads page 2", async () => {
    const r = await run("autotrader", { total: 50, pages: [{ ids: ids(0, 25) }, { ids: ids(25, 50), stale_polls: 3 }] });
    expectHealthy(r);
    expect(r.cars.length).toBe(50);
  });

  test("stale for every poll: exit 5 (the page did not load), never page 1's data", async () => {
    const r = await run("autotrader", { total: 50, pages: [{ ids: ids(0, 25) }, { ids: ids(25, 50), stale_polls: 99 }] });
    expectError(r, 5, /FAILED: No page data on page 2: page data missing \(the page did not load\)/);
    expect(r.cars.length).toBe(25);
  });

  test("poll order: an empty title before the data does not end polling; a non-string evaluate is no data yet", async () => {
    const r = await run("autotrader", { total: 25, pages: [{ ids: ids(0, 25), empty_polls: 2 }] });
    expectHealthy(r);
    const ns = await run("autotrader", { total: 25, pages: [{ ids: ids(0, 25), nonstring_polls: 2 }] });
    expectHealthy(ns);
    expect(ns.cars.length).toBe(25);
  });

  test("a challenge marker together with complete page data: exit 2", async () => {
    const r = await run("autotrader", { total: 25, pages: [{ ids: ids(0, 25), challenge: true }] });
    expectError(r, 2, /FAILED: Blocked on page 1: challenge evidence: captcha-delivery\.com/);
    expect(navs(r).length).toBe(1);
    expect(r.cars.length).toBe(0);
  });

  test("a challenge on page 3: exit 2, pages 1-2 kept, no retry", async () => {
    const r = await run("autotrader", { total: 100, pages: [{ ids: ids(0, 25) }, { ids: ids(25, 50) }, { ids: ids(50, 75), challenge: true }] });
    expectError(r, 2, /FAILED: Blocked on page 3/);
    expect(navs(r).length).toBe(3);
    expect(r.cars.length).toBe(50);
  });

  test("a 403 main-frame document on page 1: exit 2", async () => {
    const r = await run("autotrader", { total: 25, pages: [{ ids: ids(0, 25), status: 403 }] });
    expectError(r, 2, /FAILED: Blocked on page 1: HTTP 403 main-frame document/);
    expect(r.cars.length).toBe(0);
  });

  test("no page data and an empty title after every poll: exit 2, not 5", async () => {
    const r = await run("autotrader", { total: 25, pages: [{ ids: ids(0, 25), empty_polls: 99 }] });
    expectError(r, 2, /FAILED: Blocked on page 1: empty title/);
  });

  test("the URL builder: page 1 without firstRecord, the years from --years, only firstRecord added later", async () => {
    const r = await run("autotrader", { total: 50, pages: [{ ids: ids(0, 25) }, { ids: ids(25, 50) }] });
    const [p1, p2] = navs(r);
    expect(p1).toBe("https://www.autotrader.com/cars-for-sale/used-cars/tesla/model-x?startYear=2023&endYear=2027&maxMileage=50000&searchRadius=0&zip=10001");
    expect(p2).toBe(p1 + "&firstRecord=25");
  });

  test("the fetcher's own --timeout: exit 7 maps to a timeout, earlier pages kept", async () => {
    const r = await run("autotrader", { total: 100, pages: [{ ids: ids(0, 25) }, { ids: ids(25, 50), hang: true }] }, ["--timeout", "2"]);
    expect(r.err).toBeInstanceOf(ScraperTimeoutError);
    expect(String(r.err)).toMatch(/FAILED: Timed out after 2s/);
    expect(r.cars.length).toBe(25);
  }, 20_000);

  test("the --timeout covers Chrome startup: a stalled start exits 7 and the launched Chrome is stopped", async () => {
    const t0 = Date.now();
    const r = await run("autotrader", { start_delay: 30, total: 25, pages: [{ ids: ids(0, 25) }] }, ["--timeout", "1"]);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(r.err).toBeInstanceOf(ScraperTimeoutError);
    expect(String(r.err)).toMatch(/FAILED: Timed out after 1s/);
    expect(r.cars.length).toBe(0);
    expect(r.stderr.split(/\r?\n/).filter((l) => l === "[harness] stop").length).toBe(1);
  }, 20_000);

  test("a normal run stops the browser once", async () => {
    const r = await run("autotrader", { total: 25, pages: [{ ids: ids(0, 25) }] });
    expect(r.err).toBeNull();
    expect(r.stderr.split(/\r?\n/).filter((l) => l === "[harness] stop").length).toBe(1);
  });

  test("--minimized starts a headed Chrome off-screen and minimized; without it, plain headed", async () => {
    const starts = (r: Run) => r.stderr.split(/\r?\n/).filter((l) => l.startsWith("[harness] start "));
    const a = await run("autotrader", { total: 25, pages: [{ ids: ids(0, 25) }] }, ["--minimized"]);
    expect(starts(a)).toEqual([
      '[harness] start headless=False args=["--start-minimized", "--window-position=-32000,-32000", "--window-size=1366,900"]',
    ]);
    const b = await run("autotrader", { total: 25, pages: [{ ids: ids(0, 25) }] });
    // Plain run passes proxy_args(), which is [] without SCRAPER_PROXY; nodriver's Config treats [] like None.
    expect(starts(b)).toEqual(["[harness] start headless=False args=[]"]);
  });

  test("a crash at start: exit 1 with the message", async () => {
    const r = await run("autotrader", { crash_on_start: "chrome\n  not found", pages: [] });
    expectError(r, 1, /FAILED: Crashed: chrome not found/);
  });

  test("first failure wins: a challenge on page 2 after page 1 is reported as the block", async () => {
    const r = await run("autotrader", { total: 100, pages: [{ ids: ids(0, 25) }, { ids: ids(25, 50), challenge: true, current: 9 }] });
    expectError(r, 2, /FAILED: Blocked on page 2/);
  });

  test("records carry the mapped fields through the wrapper", async () => {
    const r = await run("autotrader", { total: 1, pages: [{ ids: [7] }] });
    expectHealthy(r);
    expect(r.cars[0]).toMatchObject({
      vin: "7SAXCBE60PF000007", source: "autotrader", price: 70007, mileage: 1000, year: 2024, trim: "Plaid",
      dealerName: "Dealer", dealerLocation: "Austin, TX", url: "https://www.autotrader.com/cars-for-sale/vehicle/7",
      titleStatus: "clean", accidentHistory: "clean",
    });
  });
});

test("the FAILED line is the last tagged stderr line (what the wrapper reports)", async () => {
  const r = await run("edmunds", { total: 6, pages: [{ vins: [0, 1] }, { missing: true }, { vins: [4, 5] }] });
  expect(lastTagged(r.stderr, "[Edmunds]")).toBe("[Edmunds] FAILED: No page state on page 2");
});
