// Phase 1B re-check tests. In-process, temp DBs only; no live scraper, browser or network.
// The Python fetcher runs once under a fake nodriver module (no browser is started).
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { getDb, closeDb, upsertListings, markPossiblySold, getScraperLogs } from "../src/db.ts";
import { refreshVins, type ScraperDef, type EdmundsVdpRunner, type ScraperStatus } from "../scripts/refresh.ts";
import { parseVdpOutput, scrapeEdmundsVdp } from "../src/scraper/edmunds.ts";
import { ScraperIncompleteError } from "../src/scraper/types.ts";
import type { Listing, RawListing } from "../src/scraper/types.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-recheck-"));
const VDP_SCRIPT = resolve(import.meta.dir, "../scripts/edmunds-vdp-fetch.py");
let dbCounter = 0;

beforeEach(() => {
  closeDb();
  process.env.DASHBOARD_DB = join(TMP, `t${++dbCounter}.db`);
  getDb();
});
afterAll(() => {
  closeDb();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

const A = "7SAXCBE60PF000001";
const B = "7SAXCBE61PF000002";
const C = "7SAXCBE62PF000003";
const OTHER = "7SAXCBE63PF000009";
const OLD_SEEN = "2026-11-01T00:00:00.000Z";

function listing(vin: string, over: Partial<Listing> = {}): Listing {
  return {
    vin, source: "edmunds", url: `https://www.edmunds.com/tesla/model-x/2024/vin/${vin}/`, price: 80000,
    mileage: 10000, year: 2024, trim: "Plaid", exteriorColor: "Red", interiorColor: "Black", seatCount: 6,
    hw4Status: "confirmed", dealerName: "Dealer", dealerLocation: "Fremont, CA", imageUrl: null,
    listedDate: null, firstSeen: OLD_SEEN, lastSeen: OLD_SEEN, isActive: true, titleStatus: "clean",
    accidentHistory: "clean", completenessScore: 10, urlVerified: true, ...over,
  };
}
function raw(vin: string, source: RawListing["source"] = "edmunds", price = 79000): RawListing {
  return {
    vin, source, url: `https://example.test/${vin}`, price, mileage: 10500, year: 2024, trim: "Plaid",
    exteriorColor: "Red", interiorColor: "Black", seatCount: 6, dealerName: "Dealer", dealerLocation: "CA",
    imageUrl: null, listedDate: null, titleStatus: "clean", accidentHistory: "clean",
  };
}
/** Fetcher-shaped item (what EXTRACT_VDP_JS returns under `item`). */
function vdpItem(vin: string) {
  return { vin, price: 79000, mileage: 10500, year: 2024, trim: "Plaid", numberOfSeats: 6, exteriorColor: "Red", interiorColor: "Black", dealerName: "Dealer", dealerCity: "Fremont", dealerState: "CA", cleanTitle: true, noAccidents: true };
}
const result = (vin: string) => `__VDP_RESULT__${JSON.stringify(vdpItem(vin))}__END_VDP__\n`;
const notFound = (vin: string) => `__VDP_NOTFOUND__${vin}__END_VDP__\n`;
const blocked = (vin: string) => `__VDP_BLOCKED__${vin}__END_VDP__\n`;

/** Edmunds runner stub that replays canned fetcher stdout through the real parser. */
function vdpStub(stdout: string): EdmundsVdpRunner {
  return async (vins) => parseVdpOutput(vins.map((v) => v.vin), stdout);
}
const noScrapers: ScraperDef[] = [];
const edmundsReq = (...vins: string[]) => vins.map((vin) => ({ vin, year: 2024, source: "edmunds" }));
function row(vin: string): any {
  return getDb().prepare("SELECT * FROM listings WHERE vin = ?").get(vin);
}

// ---------------------------------------------------------------------------
describe("Edmunds markers", () => {
  test("mixed batch: A found, B blocked leaves B unchanged", async () => {
    upsertListings([listing(A), listing(B)]);
    const before = row(B);
    const r = await refreshVins(edmundsReq(A, B), undefined, undefined, { scrapers: noScrapers, edmundsVdp: vdpStub(result(A) + blocked(B)) });
    expect(r.outcomes.get(A)).toBe("found");
    expect(r.outcomes.get(B)).toBe("unchecked");
    expect(row(B)).toEqual(before);
    expect(row(A).lastSeen > OLD_SEEN).toBe(true);
  });

  test("timeout midway leaves the remaining VINs unchecked", () => {
    const cut = result(A) + `__VDP_NOTFOUND__${B}`; // killed before __END_VDP__; C never reached
    const r = parseVdpOutput([A, B, C], cut);
    expect([...r.outcomes]).toEqual([[A, "found"], [B, "unchecked"], [C, "unchecked"]]);
    expect(r.listings.map((l) => l.vin)).toEqual([A]);
  });

  test("not_found marker gives not_found; blocked gives blocked; no output gives unchecked", () => {
    const r = parseVdpOutput([A, B, C], notFound(A) + blocked(B));
    expect([...r.outcomes]).toEqual([[A, "not_found"], [B, "blocked"], [C, "unchecked"]]);
  });

  test("rows and markers for VINs that were not requested are dropped", () => {
    const r = parseVdpOutput([A], result(OTHER) + notFound(OTHER));
    expect(r.listings).toEqual([]);
    expect([...r.outcomes]).toEqual([[A, "unchecked"]]);
  });

  test("refreshVins keeps only Edmunds rows for requested VINs", async () => {
    upsertListings([listing(A)]);
    const stray: EdmundsVdpRunner = async () => ({ listings: [{ ...raw(OTHER) }], outcomes: new Map([[A, "found" as const]]) });
    const r = await refreshVins(edmundsReq(A), undefined, undefined, { scrapers: noScrapers, edmundsVdp: stray });
    expect(row(OTHER)).toBeNull();
    expect(r.outcomes.get(A)).toBe("unchecked"); // no row for A was actually returned
  });

  test("a throwing Edmunds runner changes nothing", async () => {
    upsertListings([listing(A)]);
    const before = row(A);
    const r = await refreshVins(edmundsReq(A), undefined, undefined, { scrapers: noScrapers, edmundsVdp: async () => { throw new Error("spawn failed"); } });
    expect(r.outcomes.get(A)).toBe("unchecked");
    expect(row(A)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
describe("Edmunds extractor (real EXTRACT_VDP_JS)", () => {
  const py = readFileSync(VDP_SCRIPT, "utf8");
  const snippet = py.split('EXTRACT_VDP_JS = """')[1]!.split('"""')[0]!;
  function extractWin(win: unknown, target: string): any {
    const fn = new Function("window", `return ${snippet.trim()};`)(win);
    return JSON.parse(fn(target));
  }
  const extract = (state: unknown, target: string): any => extractWin({ __PRELOADED_STATE__: state }, target);
  const edm = (state: unknown, target: string): any => extractWin({ EDM: { preloadedState: state } }, target);
  const srp = (results: unknown) => ({ inventory: { searchResults: { inventories: { results } } } });
  const srpRow = (vin: string) => ({ vin, prices: { displayPrice: 79000 }, vehicleInfo: { mileage: 10500, styleInfo: { year: 2024, trim: "Plaid" } } });

  test("empty results array gives not_found", () => {
    expect(extract(srp([]), A).status).toBe("not_found");
  });
  test("missing state gives blocked", () => {
    expect(extract(undefined, A).status).toBe("blocked");
    expect(extract({ other: 1 }, A).status).toBe("blocked");
  });
  test("non-empty results without the target give blocked", () => {
    expect(extract(srp([srpRow(OTHER)]), A).status).toBe("blocked");
  });
  test("target at index 1 counts as found", () => {
    const out = extract(srp([srpRow(OTHER), srpRow(A)]), A);
    expect(out.status).toBe("found");
    expect(out.item.vin).toBe(A);
    expect(out.item.price).toBe(79000);
  });
  test("target matching ignores case", () => {
    expect(extract(srp([srpRow(A)]), A.toLowerCase()).status).toBe("found");
  });

  // 4g-E: Edmunds now sets window.EDM.preloadedState instead of __PRELOADED_STATE__.
  test("state under window.EDM.preloadedState: found / not_found / blocked", () => {
    expect(edm(srp([srpRow(A)]), A).status).toBe("found");
    expect(edm(srp([]), A).status).toBe("not_found");
    expect(edm(srp([srpRow(OTHER)]), A).status).toBe("blocked");
  });
  test("neither state present gives blocked naming both places", () => {
    const out = extractWin({}, A);
    expect(out.status).toBe("blocked");
    expect(out.reason).toContain("EDM.preloadedState");
    expect(extractWin({ EDM: {} }, A).status).toBe("blocked");
  });
  test("both present: the old __PRELOADED_STATE__ wins", () => {
    expect(extractWin({ __PRELOADED_STATE__: srp([]), EDM: { preloadedState: srp([srpRow(A)]) } }, A).status).toBe("not_found");
  });
  test("found item carries titleDescription and a numeric accidentText 0 (not null)", () => {
    const row = { ...srpRow(A), historyInfo: { cleanTitle: false, titleDescription: "Lemon reported", accidentText: 0 } };
    const out = edm(srp([row]), A);
    expect(out.status).toBe("found");
    expect(out.item.titleDescription).toBe("Lemon reported");
    expect(out.item.accidentText).toBe(0);
    const s = edm(srp([{ ...srpRow(A), historyInfo: { accidentText: "0" } }]), A);
    expect(s.item.accidentText).toBe("0");
  });
});

// ---------------------------------------------------------------------------
describe("Edmunds history mapping (parseItem via parseVdpOutput)", () => {
  function mapped(history: Record<string, unknown>) {
    const item = { vin: A, price: 79000, mileage: 10500, year: 2024, trim: "Plaid", ...history };
    const r = parseVdpOutput([A], `__VDP_RESULT__${JSON.stringify(item)}__END_VDP__
`);
    return r.listings[0]!;
  }
  test("title: old fields keep today's order", () => {
    expect(mapped({ cleanTitle: true, titleDescription: "Lemon reported" }).titleStatus).toBe("clean");
    expect(mapped({ cleanTitle: false, salvageHistory: true }).titleStatus).toBe("salvage");
    expect(mapped({ cleanTitle: false, lemonHistory: true }).titleStatus).toBe("lemon");
  });
  test("title: cleanTitle false with a lemon description is lemon, otherwise branded", () => {
    expect(mapped({ cleanTitle: false, titleDescription: "Lemon reported" }).titleStatus).toBe("lemon");
    expect(mapped({ cleanTitle: false, titleDescription: "Manufacturer buyback reported" }).titleStatus).toBe("branded");
    expect(mapped({ cleanTitle: false, titleDescription: "Frame damage reported" }).titleStatus).toBe("branded");
    expect(mapped({ cleanTitle: false }).titleStatus).toBe("branded");
    expect(mapped({}).titleStatus).toBeNull();
  });
  test("accidents: noAccidents wins when present", () => {
    expect(mapped({ noAccidents: true, accidentText: "2" }).accidentHistory).toBe("clean");
    expect(mapped({ noAccidents: false, accidentText: "0" }).accidentHistory).toBe("accident");
  });
  test("accidents: accidentText digits map 0 to clean, 1+ to accident, anything else unknown", () => {
    expect(mapped({ accidentText: "0" }).accidentHistory).toBe("clean");
    expect(mapped({ accidentText: 0 }).accidentHistory).toBe("clean");
    expect(mapped({ accidentText: "1" }).accidentHistory).toBe("accident");
    expect(mapped({ accidentText: "2" }).accidentHistory).toBe("accident");
    expect(mapped({ accidentText: "" }).accidentHistory).toBe("unknown");
    expect(mapped({ accidentText: null }).accidentHistory).toBe("unknown");
    expect(mapped({ accidentText: "unknown" }).accidentHistory).toBe("unknown");
    expect(mapped({}).accidentHistory).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
describe("Python fetcher batch (fake nodriver)", () => {
  test("a per-VIN exception yields blocked and the batch continues", () => {
    const harness = join(TMP, "harness.py");
    writeFileSync(harness, `
import sys, types, json, asyncio, importlib.util
sys.dont_write_bytecode = True
script, a, b, c, d = sys.argv[1:6]
async def no_sleep(*_a, **_k): return None
asyncio.sleep = no_sleep
class Page:
    def __init__(self, url): self.url = url
    async def evaluate(self, expr):
        if expr == "document.title":
            return "Access Denied" if d in self.url else "Edmunds"
        if expr.startswith("window.scrollBy"): return None
        if a in expr[-30:]: return json.dumps({"status": "found", "item": {"vin": a, "price": 79000, "mileage": 10500}})
        if b in expr[-30:]: raise RuntimeError("page crashed")
        if c in expr[-30:]: return json.dumps({"status": "not_found", "reason": "search results empty"})
        return None
class Browser:
    async def get(self, url): return Page(url)
    def stop(self): pass
fake = types.ModuleType("nodriver")
async def start(**_k): return Browser()
fake.start = start
sys.modules["nodriver"] = fake
spec = importlib.util.spec_from_file_location("vdp", script)
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
sys.argv = [script] + [f"{v}:2024" for v in (a, b, c, d)]
asyncio.run(mod.main())
`);
    const proc = Bun.spawnSync(["python", "-I", harness, VDP_SCRIPT, A, B, C, OTHER], { stdout: "pipe", stderr: "pipe" });
    const stdout = proc.stdout.toString();
    expect(proc.exitCode).toBe(0);
    const r = parseVdpOutput([A, B, C, OTHER], stdout);
    expect([...r.outcomes]).toEqual([[A, "found"], [B, "blocked"], [C, "not_found"], [OTHER, "blocked"]]);
  });
});

// ---------------------------------------------------------------------------
describe("non-Edmunds sources never write a note", () => {
  const req = (vin: string) => [{ vin, year: 2024, source: "tesla" }];
  const stub = (fn: ScraperDef["fn"]): ScraperDef[] => [{ name: "Stub Tesla", key: "tesla", timeout: 5000, fn }];

  test("a source that errors changes nothing", async () => {
    upsertListings([listing(A, { source: "tesla" })]);
    const before = row(A);
    const r = await refreshVins(req(A), undefined, undefined, { scrapers: stub(async () => { throw new Error("503"); }), edmundsVdp: vdpStub("") });
    expect(r.outcomes.get(A)).toBe("unchecked");
    expect(row(A)).toEqual(before);
  });
  test("a source that returns nothing changes nothing", async () => {
    upsertListings([listing(A, { source: "tesla" })]);
    const before = row(A);
    const r = await refreshVins(req(A), undefined, undefined, { scrapers: stub(async () => []), edmundsVdp: vdpStub("") });
    expect(r.outcomes.get(A)).toBe("unchecked");
    expect(row(A)).toEqual(before);
  });
  test("a clean run that lacks the VIN changes nothing", async () => {
    upsertListings([listing(A, { source: "tesla" })]);
    const before = row(A);
    const r = await refreshVins(req(A), undefined, undefined, { scrapers: stub(async () => [raw(B, "tesla")]), edmundsVdp: vdpStub("") });
    expect(r.outcomes.get(A)).toBe("unchecked");
    expect(row(A)).toEqual(before);
    expect(row(B)).toBeNull(); // unrequested VINs are not upserted
  });
  test("a run that contains the VIN gives found and clears an existing note", async () => {
    upsertListings([listing(A, { source: "tesla" })]);
    markPossiblySold([A]);
    expect(row(A).possiblySold).not.toBeNull();
    const r = await refreshVins(req(A), undefined, undefined, { scrapers: stub(async () => [raw(A, "tesla")]), edmundsVdp: vdpStub("") });
    expect(r.outcomes.get(A)).toBe("found");
    expect(row(A).possiblySold).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("note lifecycle", () => {
  test("an Edmunds not_found sets a dated note without hiding; a later found clears it", async () => {
    upsertListings([listing(A)]);
    const messages: string[] = [];
    const r1 = await refreshVins(edmundsReq(A), (m) => messages.push(m), undefined, { scrapers: noScrapers, edmundsVdp: vdpStub(notFound(A)) });
    expect(r1.outcomes.get(A)).toBe("not_found");
    const noted = row(A);
    expect(noted.possiblySold).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(noted.isActive).toBe(1);
    expect(noted.lastSeen).toBe(OLD_SEEN);
    expect(messages.some((m) => m.includes(`${A}: no Edmunds results`))).toBe(true);
    const log = getDb().prepare("SELECT * FROM scraper_logs WHERE type = 'rescrape' ORDER BY id DESC").get() as any;
    expect(log.errorMessage).toContain("no Edmunds results (re-check note)");

    const r2 = await refreshVins(edmundsReq(A), undefined, undefined, { scrapers: noScrapers, edmundsVdp: vdpStub(result(A)) });
    expect(r2.outcomes.get(A)).toBe("found");
    expect(row(A).possiblySold).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// R4: the real scrapeEdmundsVdp runs a fake fetcher process (a temp .js file
// run by bun) that prints markers and stderr, then exits with a code or hangs.
let fakeN = 0;
function fakeVdp(stdout: string, opts: { code?: number; stderr?: string; hang?: boolean; timeoutMs?: number } = {}): EdmundsVdpRunner {
  const file = join(TMP, `vdp${++fakeN}.js`);
  writeFileSync(file, `
process.stdout.write(${JSON.stringify(stdout)});
${opts.stderr ? `process.stderr.write(${JSON.stringify(opts.stderr + "\n")});` : ""}
${opts.hang ? "setInterval(() => {}, 1000);" : `process.stdout.write("", () => process.exit(${opts.code ?? 0}));`}
`);
  return (vins, onProgress) => scrapeEdmundsVdp(vins, onProgress, { cmd: [process.execPath, file], timeoutMs: opts.timeoutMs ?? 30_000 });
}

describe("re-check status from the Edmunds per-VIN run", () => {
  async function run(vdp: EdmundsVdpRunner, vins = [A, B]) {
    upsertListings(vins.map((v) => listing(v.toUpperCase())));
    const calls: ScraperStatus[] = [];
    await refreshVins(edmundsReq(...vins), undefined, (name, s) => { if (name === "edmunds") calls.push(s); }, { scrapers: noScrapers, edmundsVdp: vdp });
    const log = getScraperLogs(5).find((l) => l.source === "edmunds")!;
    return { progress: calls[calls.length - 1]!, log };
  }

  test("a timeout: log and progress say timeout, with the configured time", async () => {
    const r = await run(fakeVdp(result(A), { hang: true, timeoutMs: 1500 }));
    expect(r.log.status).toBe("timeout");
    expect(r.log.errorMessage).toStartWith("Timed out after 1.5s");
    expect(r.progress.status).toBe("timeout");
    expect(r.progress.message).toBe("Timed out after 1.5s");
  }, 15_000);

  test("a non-zero exit with stderr: error naming the last stderr line", async () => {
    const r = await run(fakeVdp(result(A), { code: 3, stderr: "[Edmunds VDP] Launching...\n[Edmunds VDP] Chrome crashed\n\n" }));
    expect(r.log.status).toBe("error");
    expect(r.log.errorMessage).toStartWith("[Edmunds VDP] Chrome crashed");
    expect(r.progress.status).toBe("error");
    expect(r.progress.message).toBe("[Edmunds VDP] Chrome crashed");
  });

  test("a non-zero exit without stderr: error naming the exit code", async () => {
    const r = await run(fakeVdp(result(A) + result(B), { code: 2 }));
    expect(r.log.status).toBe("error");
    expect(r.log.errorMessage).toStartWith("fetcher exited with code 2");
    expect(r.progress.status).toBe("error");
    expect(r.progress.message).toBe("fetcher exited with code 2");
  });

  test("the fetcher cannot start: error", async () => {
    const vdp: EdmundsVdpRunner = (vins, p) => scrapeEdmundsVdp(vins, p, { cmd: [join(TMP, "no-such-program.exe")] });
    const r = await run(vdp);
    expect(r.log.status).toBe("error");
    expect(r.log.errorMessage).toMatch(/^Could not start fetcher/);
    expect(r.progress.status).toBe("error");
    expect(r.progress.message).toMatch(/^Could not start fetcher/);
  });

  test("one VIN blocked: incomplete, 1 of 2 VINs not checked", async () => {
    const r = await run(fakeVdp(result(A) + blocked(B)));
    expect(r.log.status).toBe("incomplete");
    expect(r.log.errorMessage).toStartWith("1 of 2 VINs not checked");
    expect(r.progress.status).toBe("incomplete");
    expect(r.progress.message).toBe("1 of 2 VINs not checked");
  });

  test("one VIN never answered (unchecked): incomplete", async () => {
    const r = await run(fakeVdp(notFound(A)));
    expect(r.log.status).toBe("incomplete");
    expect(r.log.errorMessage).toStartWith("1 of 2 VINs not checked");
    expect(r.progress.status).toBe("incomplete");
    expect(r.progress.message).toBe("1 of 2 VINs not checked");
  });

  test("control: all found -> log success, progress done", async () => {
    const r = await run(fakeVdp(result(A) + result(B)));
    expect(r.log.status).toBe("success");
    expect(r.log.errorMessage).toBeNull();
    expect(r.progress.status).toBe("done");
  });

  test("control: all not_found -> log empty, progress done", async () => {
    const r = await run(fakeVdp(notFound(A) + notFound(B)));
    expect(r.log.status).toBe("empty");
    expect(r.progress.status).toBe("done");
  });

  test("control: the same VIN asked twice in different case counts once", async () => {
    const r = await run(fakeVdp(result(A)), [A, A.toLowerCase()]);
    expect(r.log.status).toBe("success");
    expect(r.progress.status).toBe("done");
  });

  test("control: a runner reporting lower-case VIN keys still counts them as answered", async () => {
    const lower: EdmundsVdpRunner = async () => ({ listings: [raw(A), raw(B)], outcomes: new Map([[A.toLowerCase(), "found" as const], [B.toLowerCase(), "found" as const]]) });
    const r = await run(lower);
    expect(r.log.status).toBe("success");
    expect(r.progress.status).toBe("done");
  });

  test("a non-Edmunds re-check that stops incomplete shows progress incomplete", async () => {
    upsertListings([listing(A, { source: "tesla" })]);
    const calls: ScraperStatus[] = [];
    const scrapers: ScraperDef[] = [{ name: "Stub Tesla", key: "tesla", timeout: 5000, fn: async () => { throw new ScraperIncompleteError("[Stub] stopped at the cap"); } }];
    await refreshVins([{ vin: A, year: 2024, source: "tesla" }], undefined, (_n, s) => calls.push(s), { scrapers, edmundsVdp: vdpStub("") });
    expect(calls[calls.length - 1]!.status).toBe("incomplete");
    expect(calls[calls.length - 1]!.message).toContain("stopped at the cap");
  });
});
