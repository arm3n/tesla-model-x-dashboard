// Phase 4h tests: disabled sources. In-process, stub scraper tables, temp DBs; no network.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  getDb, closeDb, upsertListings, markPossiblySold, getScraperLogs, getAllListings, saveEnrichment,
} from "../src/db.ts";
import {
  refresh, refreshVins, disabledReason, SCRAPERS, SOURCE_NAME_MAP,
  type ScraperDef, type ScraperStatus, type EdmundsVdpRunner,
} from "../scripts/refresh.ts";
import type { Listing, RawListing } from "../src/scraper/types.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-disabled-"));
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

const CG = "7SAXCBE60PF000001"; // owned by the disabled source
const T1 = "7SAXCBE61PF000002"; // returned by the enabled source
const T2 = "7SAXCBE62PF000003"; // asked of the enabled source, not returned
const OLD = "2026-11-01T00:00:00.000Z";
const REASON = "Blocked by DataDome bot check (plain request and browser, checked 2026-12-02)";

function listing(vin: string, source: Listing["source"], over: Partial<Listing> = {}): Listing {
  return {
    vin, source, url: `https://example.test/${vin}`, price: 80000, mileage: 10000, year: 2024, trim: "Plaid",
    exteriorColor: "Red", interiorColor: "Black", seatCount: 6, hw4Status: "confirmed", dealerName: "Dealer",
    dealerLocation: "Fremont, CA", imageUrl: null, listedDate: null, firstSeen: OLD, lastSeen: OLD, isActive: true,
    titleStatus: "clean", accidentHistory: "clean", completenessScore: 10, urlVerified: true, ...over,
  };
}
function raw(vin: string, source: RawListing["source"]): RawListing {
  return {
    vin, source, url: `https://example.test/${vin}`, price: 79000, mileage: 10500, year: 2024, trim: "Plaid",
    exteriorColor: "Red", interiorColor: "Black", seatCount: 6, dealerName: "Dealer", dealerLocation: "CA",
    imageUrl: null, listedDate: null, titleStatus: "clean", accidentHistory: "clean",
  };
}
const row = (vin: string): any => getDb().prepare("SELECT * FROM listings WHERE vin = ?").get(vin);

/** A stub table: CarGurus disabled (spied), Tesla enabled. */
function table(opts: { reason?: string | null; teslaReturns?: RawListing[] } = {}) {
  const calls = { carGurus: 0, tesla: 0 };
  const scrapers: ScraperDef[] = [
    {
      name: "Stub CarGurus", key: "carGurus", timeout: 5000, enabled: false,
      ...(opts.reason === null ? {} : { disabledReason: opts.reason ?? REASON }),
      fn: async () => { calls.carGurus++; return [raw(CG, "cargurus")]; },
    },
    { name: "Stub Tesla", key: "tesla", timeout: 5000, fn: async () => { calls.tesla++; return opts.teslaReturns ?? [raw(T1, "tesla")]; } },
  ];
  return { scrapers, calls };
}
function recorder() {
  const statuses: [string, ScraperStatus][] = [];
  const lines: string[] = [];
  return { statuses, lines, onStatus: (n: string, s: ScraperStatus) => statuses.push([n, { ...s }]), onProgress: (m: string) => lines.push(m) };
}
const notCalled: EdmundsVdpRunner = async () => { throw new Error("edmundsVdp should not be called"); };

// ---------------------------------------------------------------------------
describe("refresh() skips a disabled source", () => {
  test("full refresh: no call, one disabled row and status, the enabled source runs", async () => {
    const { scrapers, calls } = table();
    const r = recorder();
    const stats = await refresh(r.onProgress, undefined, r.onStatus, { scrapers });
    expect(calls.carGurus).toBe(0);
    expect(calls.tesla).toBe(1);
    expect(stats.carGurus).toBe(0);
    expect(row(T1)).toBeTruthy();

    const logs = getScraperLogs(10);
    const cg = logs.filter(l => l.source === "Stub CarGurus");
    expect(cg.length).toBe(1);
    expect(cg[0]).toMatchObject({ status: "disabled", rawCount: 0, dedupedCount: 0, errorMessage: REASON, type: "refresh" });
    expect(logs.find(l => l.source === "Stub Tesla")!.status).toBe("success");

    const cgStatuses = r.statuses.filter(([n]) => n === "Stub CarGurus").map(([, s]) => s);
    expect(cgStatuses.length).toBe(1);
    expect(cgStatuses[0]).toMatchObject({ status: "disabled", count: 0, message: REASON });
    expect(cgStatuses[0]!.finishedAt).toBeUndefined();
    expect(r.lines.some(l => l.includes("Fetching from Stub CarGurus"))).toBe(false);
    expect(r.lines).toContain(`[Stub CarGurus] Disabled: ${REASON}. Skipped.`);
  });

  test("onlySources naming an enabled and a disabled source: Running line counts only the enabled one", async () => {
    const { scrapers, calls } = table();
    const r = recorder();
    await refresh(r.onProgress, ["cargurus", "tesla"], r.onStatus, { scrapers });
    expect(calls.carGurus).toBe(0);
    expect(r.lines).toContain("Running 1 of 1 scrapers: Stub Tesla");
    expect(getScraperLogs(10).filter(l => l.source === "Stub CarGurus").map(l => l.status)).toEqual(["disabled"]);
  });

  test("onlySources naming only the disabled source: no call, one disabled row, no dangling Running list", async () => {
    const { scrapers, calls } = table();
    const r = recorder();
    await refresh(r.onProgress, ["cargurus"], r.onStatus, { scrapers });
    expect(calls).toEqual({ carGurus: 0, tesla: 0 });
    expect(r.lines).toContain("Running 0 of 1 scrapers");
    expect(getScraperLogs(10).map(l => [l.source, l.status])).toEqual([["Stub CarGurus", "disabled"]]);
  });

  test("onlySources naming only an enabled source: the unselected disabled one gets no row and no status", async () => {
    const { scrapers, calls } = table();
    const r = recorder();
    await refresh(r.onProgress, ["tesla"], r.onStatus, { scrapers });
    expect(calls).toEqual({ carGurus: 0, tesla: 1 });
    expect(getScraperLogs(10).some(l => l.source === "Stub CarGurus")).toBe(false);
    expect(r.statuses.some(([n]) => n === "Stub CarGurus")).toBe(false);
    expect(r.lines.some(l => l.includes("Stub CarGurus"))).toBe(false);
  });

  test("a disabled source without a reason stores and shows Disabled; absent enabled means enabled", async () => {
    const { scrapers } = table({ reason: null });
    expect(disabledReason(scrapers[0]!)).toBe("Disabled");
    expect(disabledReason(scrapers[1]!)).toBeNull();
    expect(disabledReason({ ...scrapers[1]!, enabled: true })).toBeNull();
    const r = recorder();
    await refresh(r.onProgress, undefined, r.onStatus, { scrapers });
    expect(getScraperLogs(10).find(l => l.source === "Stub CarGurus")!.errorMessage).toBe("Disabled");
    expect(r.statuses.find(([n]) => n === "Stub CarGurus")![1].message).toBe("Disabled");
  });
});

// ---------------------------------------------------------------------------
describe("refreshVins() skips a disabled source", () => {
  test("disabled VINs are unchecked and reported as skipped; enabled ones run as before", async () => {
    upsertListings([listing(CG, "cargurus"), listing(T1, "tesla"), listing(T2, "tesla")]);
    const { scrapers, calls } = table();
    const r = recorder();
    const res = await refreshVins(
      [{ vin: CG, year: 2024, source: "cargurus" }, { vin: T1, year: 2024, source: "tesla" }, { vin: T2, year: 2024, source: "tesla" }],
      r.onProgress, r.onStatus, { scrapers, edmundsVdp: notCalled },
    );
    expect(calls.carGurus).toBe(0);
    expect(res.outcomes.get(CG)).toBe("unchecked");
    expect(res.outcomes.get(T1)).toBe("found");
    expect(res.outcomes.get(T2)).toBe("unchecked");
    expect(res.disabledVins).toEqual([CG]);
    expect(r.lines).toContain(`[rescrape] ${CG}: skipped (source disabled, unchecked)`);
    expect(r.lines).toContain(`[rescrape] ${T2}: not found (unchecked)`);

    const logs = getScraperLogs(10).filter(l => l.type === "rescrape");
    const cg = logs.filter(l => l.source === "Stub CarGurus");
    expect(cg.length).toBe(1);
    expect(cg[0]!.status).toBe("disabled");
    expect(cg[0]!.errorMessage).toBe(`${REASON}; skipped (source disabled, unchecked): ${CG}`);
    expect(cg[0]!.errorMessage).not.toContain("not found (unchecked)");
    expect(logs.find(l => l.source === "Stub Tesla")!.errorMessage).toBe(`not found (unchecked): ${T2}`);

    const cgStatuses = r.statuses.filter(([n]) => n === "Stub CarGurus").map(([, s]) => s);
    expect(cgStatuses.length).toBe(1);
    expect(cgStatuses[0]).toMatchObject({ status: "disabled", count: 0, message: REASON });
    expect(cgStatuses[0]!.finishedAt).toBeUndefined();
  });

  test("a disabled Edmunds source never calls the per-VIN runner and changes no note", async () => {
    upsertListings([listing(CG, "edmunds")]);
    markPossiblySold([CG]);
    const before = row(CG);
    let vdpCalls = 0;
    const spy: EdmundsVdpRunner = async () => { vdpCalls++; return { listings: [], outcomes: new Map() } as any; };
    const scrapers: ScraperDef[] = [{ name: "Stub Edmunds", key: "edmunds", timeout: 5000, enabled: false, disabledReason: REASON, fn: async () => { throw new Error("no"); } }];
    const res = await refreshVins([{ vin: CG, year: 2024, source: "edmunds" }], undefined, undefined, { scrapers, edmundsVdp: spy });
    expect(vdpCalls).toBe(0);
    expect(res.outcomes.get(CG)).toBe("unchecked");
    expect(res.disabledVins).toEqual([CG]);
    expect(row(CG)).toEqual(before);
    expect(row(CG).possiblySold).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("a disabled source's cars are left as they are", () => {
  test("after a full refresh and a re-check, its listing is unchanged and still listed", async () => {
    upsertListings([listing(CG, "cargurus")]);
    markPossiblySold([CG]);
    const before = row(CG);
    const { scrapers } = table();
    await refresh(undefined, undefined, undefined, { scrapers });
    expect(row(CG)).toEqual(before);
    await refreshVins([{ vin: CG, year: 2024, source: "cargurus" }], undefined, undefined, { scrapers, edmundsVdp: notCalled });
    expect(row(CG)).toEqual(before);
    expect(before.isActive).toBe(1);
    expect(before.lastSeen).toBe(OLD);
    expect(getAllListings().some(l => l.vin === CG)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("re-check rows and the enrichment cache", () => {
  test("a VIN asked of a disabled source and of Edmunds that comes back not_found is not listed as skipped", async () => {
    upsertListings([listing(CG, "edmunds")]);
    const { scrapers } = table();
    scrapers.push({ name: "Stub Edmunds", key: "edmunds", timeout: 5000, fn: async () => [] });
    const vdp: EdmundsVdpRunner = async () => ({ listings: [], outcomes: new Map([[CG, "not_found"]]) }) as any;
    const res = await refreshVins(
      [{ vin: CG, year: 2024, source: "cargurus" }, { vin: CG, year: 2024, source: "edmunds" }],
      undefined, undefined, { scrapers, edmundsVdp: vdp },
    );
    expect(res.outcomes.get(CG)).toBe("not_found");
    expect(res.disabledVins).toEqual([]);
    const cg = getScraperLogs(10).find(l => l.source === "Stub CarGurus")!;
    expect(cg.status).toBe("disabled");
    expect(cg.errorMessage).toBe(REASON);
  });

  // Scope (4h review r1): the flag stops the source's scraper. Filling blank fields from the
  // enrichment cache is not a scraper result; it runs for every car, whatever its source, in
  // refresh, refreshVins and the enrichment run itself, and never overwrites a value.
  test("the enrichment cache fills a disabled source's blanks exactly as for any other car", async () => {
    upsertListings([listing(CG, "cargurus", { interiorColor: "", imageUrl: null }), listing(T2, "tesla", { interiorColor: "", imageUrl: null })]);
    for (const vin of [CG, T2]) {
      saveEnrichment(vin, { price: null, mileage: null, interiorColor: "Black", exteriorColor: null, imageUrl: "https://img.example/x.jpg", dealerUrl: null, searchedAt: OLD } as any);
    }
    const { scrapers } = table();
    await refresh(undefined, undefined, undefined, { scrapers });
    for (const vin of [CG, T2]) {
      expect(row(vin).interiorColor).toBe("Black");
      expect(row(vin).imageUrl).toBe("https://img.example/x.jpg");
      expect(row(vin).lastSeen).toBe(OLD);
    }
  });
});

// ---------------------------------------------------------------------------
describe("the scraper table", () => {
  test("only CarGurus is disabled, with the probe reason (scraper repair plan v6, 2026-12-02)", () => {
    expect(SCRAPERS.filter(s => disabledReason(s) !== null).map(s => [s.key, disabledReason(s)])).toEqual([
      ["carGurus", "Blocked by a DataDome captcha (search page 403 in a nodriver browser; scraper request 406; checked 2026-12-02)"],
    ]);
  });
  test("every scraper key has an API name", () => {
    for (const s of SCRAPERS) expect(SOURCE_NAME_MAP[s.key]).toBeTruthy();
  });
});
