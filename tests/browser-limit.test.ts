// Browser sources one at a time on the server (BROWSER_CONCURRENCY): a queued
// browser source starts only after the previous one's run has really ended,
// API sources are not held, and with no limit everything starts together as
// before. In-process, stub sources, temp DBs; no network, no Chrome.
import { describe, test, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb } from "../src/db.ts";
import { refresh, refreshVins, browserLimit, SCRAPERS, type ScraperDef } from "../scripts/refresh.ts";
import type { RawListing } from "../src/scraper/types.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-browser-"));
let n = 0;
const savedEnv = process.env.BROWSER_CONCURRENCY;
beforeEach(() => {
  closeDb();
  process.env.DASHBOARD_DB = join(TMP, `b${++n}.db`);
  delete process.env.BROWSER_CONCURRENCY;
  getDb();
});
afterEach(() => {
  if (savedEnv === undefined) delete process.env.BROWSER_CONCURRENCY;
  else process.env.BROWSER_CONCURRENCY = savedEnv;
});
afterAll(() => {
  closeDb();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let vinN = 0;
function raw(source: string): RawListing {
  const vin = `7SAXCBE6XRF${String(++vinN).padStart(6, "0")}`;
  return {
    vin, source: source as any, url: `https://example.test/${vin}`, price: 70000, mileage: 10000, year: 2024,
    trim: "Plaid", exteriorColor: "", interiorColor: "", seatCount: null, dealerName: "", dealerLocation: "",
    imageUrl: null, listedDate: null,
  };
}

/** A stub source that records its start and end, and ends when `gate` settles (or at once). */
function stub(events: string[], name: string, key: ScraperDef["key"], opts: { browser?: boolean; timeout?: number; gate?: Promise<void> } = {}): ScraperDef {
  return {
    name, key, timeout: opts.timeout ?? 5_000, ...(opts.browser ? { browser: true as const } : {}),
    fn: async () => {
      events.push(`start ${name}`);
      try {
        if (opts.gate) await opts.gate;
      } finally {
        events.push(`end ${name}`);
      }
      return [raw(key)];
    },
  };
}

/** Last status per source name. */
function statusRecorder() {
  const last = new Map<string, { status: string; startedAt: number }>();
  const cb = (name: string, s: any) => { last.set(name, { status: s.status, startedAt: s.startedAt }); };
  return { last, cb };
}

const tick = (ms = 20) => Bun.sleep(ms);

describe("browserLimit (BROWSER_CONCURRENCY)", () => {
  test("unset or empty: no limit; a whole number >= 1: that many; anything else: 1 with a log line", () => {
    const logs: string[] = [];
    const log = (m: string) => logs.push(m);
    expect(browserLimit(undefined, log)).toBeNull();
    expect(browserLimit("", log)).toBeNull();
    expect(browserLimit("  ", log)).toBeNull();
    expect(logs.length).toBe(0);
    expect(browserLimit("1", log)).toBe(1);
    expect(browserLimit("2", log)).toBe(2);
    expect(browserLimit(" 3 ", log)).toBe(3);
    expect(logs.length).toBe(0);
    for (const bad of ["0", "-1", "abc", "1.5", "2x"]) expect(browserLimit(bad, log)).toBe(1);
    expect(logs.length).toBe(5);
  });

  test("the browser sources in the real table are Tesla, Autotrader, Edmunds and Cars.com", () => {
    expect(SCRAPERS.filter((s) => s.browser).map((s) => s.key).sort()).toEqual(["autotrader", "carsCom", "edmunds", "tesla"]);
  });
});

describe("refresh() with a browser limit", () => {
  test("limit 1: the second browser source waits (pending, not called) until the first has ended; both are saved", async () => {
    const events: string[] = [];
    const a = deferred();
    const st = statusRecorder();
    const p = refresh(() => {}, undefined, st.cb, {
      scrapers: [stub(events, "A", "tesla", { browser: true, gate: a.promise }), stub(events, "B", "autotrader", { browser: true })],
      browserConcurrency: 1,
    });
    await tick();
    expect(events).toEqual(["start A"]);
    expect(st.last.get("B")?.status).toBe("pending");
    a.resolve();
    const stats = await p;
    expect(events).toEqual(["start A", "end A", "start B", "end B"]);
    expect(stats.tesla).toBe(1);
    expect(stats.autotrader).toBe(1);
  });

  test("BROWSER_CONCURRENCY=1 in the environment has the same effect", async () => {
    process.env.BROWSER_CONCURRENCY = "1";
    const events: string[] = [];
    const a = deferred();
    const p = refresh(() => {}, undefined, undefined, {
      scrapers: [stub(events, "A", "tesla", { browser: true, gate: a.promise }), stub(events, "B", "autotrader", { browser: true })],
    });
    await tick();
    expect(events).toEqual(["start A"]);
    a.resolve();
    await p;
    expect(events).toEqual(["start A", "end A", "start B", "end B"]);
  });

  test("a timed-out browser source keeps its slot until its run really ends; the job waits for both", async () => {
    const events: string[] = [];
    const a = deferred();
    const st = statusRecorder();
    let returned = false;
    const p = refresh(() => {}, undefined, st.cb, {
      scrapers: [stub(events, "A", "tesla", { browser: true, timeout: 30, gate: a.promise }), stub(events, "B", "autotrader", { browser: true })],
      browserConcurrency: 1,
    }).then((s) => { returned = true; return s; });
    await tick(120); // well past A's 30 ms ceiling
    expect(st.last.get("A")?.status).toBe("timeout");
    expect(events).toEqual(["start A"]);
    expect(st.last.get("B")?.status).toBe("pending");
    expect(returned).toBe(false);
    a.resolve();
    await p;
    expect(events).toEqual(["start A", "end A", "start B", "end B"]);
  });

  test("API sources are not held by the browser limit", async () => {
    const events: string[] = [];
    const a = deferred();
    const p = refresh(() => {}, undefined, undefined, {
      scrapers: [stub(events, "A", "tesla", { browser: true, gate: a.promise }), stub(events, "M", "marketcheck")],
      browserConcurrency: 1,
    });
    await tick();
    // M ran to its end while A (holding the only browser slot) is still running
    expect([...events].sort()).toEqual(["end M", "start A", "start M"]);
    a.resolve();
    const stats = await p;
    expect(stats.marketcheck).toBe(1);
  });

  test("no limit (variable unset): browser sources start together, as before", async () => {
    const events: string[] = [];
    const a = deferred();
    const b = deferred();
    const p = refresh(() => {}, undefined, undefined, {
      scrapers: [stub(events, "A", "tesla", { browser: true, gate: a.promise }), stub(events, "B", "autotrader", { browser: true, gate: b.promise })],
    });
    await tick();
    expect(events).toEqual(["start A", "start B"]);
    a.resolve();
    b.resolve();
    await p;
  });

  test("a queued source's timeout and start time count from its own start, not the job's", async () => {
    const events: string[] = [];
    const st = statusRecorder();
    const slowA: ScraperDef = {
      name: "A", key: "tesla", timeout: 5_000, browser: true,
      fn: async () => { events.push("start A"); await Bun.sleep(120); events.push("end A"); return [raw("tesla")]; },
    };
    const quickB: ScraperDef = {
      name: "B", key: "autotrader", timeout: 80, browser: true,
      fn: async () => { events.push("start B"); await Bun.sleep(30); events.push("end B"); return [raw("autotrader")]; },
    };
    const runningAt = new Map<string, number>();
    const t0 = Date.now();
    const stats = await refresh(() => {}, undefined, (name, s: any) => {
      st.cb(name, s);
      if (s.status === "running" && s.startedAt > 0 && !runningAt.has(name)) runningAt.set(name, s.startedAt);
    }, { scrapers: [slowA, quickB], browserConcurrency: 1 });
    // B waited ~120 ms, longer than its 80 ms ceiling, and still finished
    expect(st.last.get("B")?.status).toBe("done");
    expect(stats.autotrader).toBe(1);
    expect(runningAt.get("B")! - t0).toBeGreaterThanOrEqual(100);
  });

  test("a browser source that fails frees its slot; the queued ones then run one after the other", async () => {
    const events: string[] = [];
    const a = deferred();
    const b = deferred();
    const p = refresh(() => {}, undefined, undefined, {
      scrapers: [
        stub(events, "A", "tesla", { browser: true, gate: a.promise }),
        stub(events, "B", "autotrader", { browser: true, gate: b.promise }),
        stub(events, "C", "edmunds", { browser: true }),
      ],
      browserConcurrency: 1,
    });
    await tick();
    a.reject(new Error("blocked"));
    await tick();
    expect(events).toEqual(["start A", "end A", "start B"]);
    b.resolve();
    const stats = await p;
    expect(events).toEqual(["start A", "end A", "start B", "end B", "start C", "end C"]);
    expect(stats.tesla).toBe(0);
    expect(stats.edmunds).toBe(1);
  });

  test("limit 2 with three browser sources: two run, the third starts when one ends", async () => {
    const events: string[] = [];
    const a = deferred();
    const b = deferred();
    const p = refresh(() => {}, undefined, undefined, {
      scrapers: [
        stub(events, "A", "tesla", { browser: true, gate: a.promise }),
        stub(events, "B", "autotrader", { browser: true, gate: b.promise }),
        stub(events, "C", "edmunds", { browser: true }),
      ],
      browserConcurrency: 2,
    });
    await tick();
    expect(events).toEqual(["start A", "start B"]);
    a.resolve();
    await tick();
    expect(events).toEqual(["start A", "start B", "end A", "start C", "end C"]);
    b.resolve();
    await p;
  });
});

describe("refreshVins() with a browser limit", () => {
  const vins = [
    { vin: "7SAXCBE60RF000001", year: 2024, source: "tesla" },
    { vin: "7SAXCBE60RF000002", year: 2024, source: "autotrader" },
  ];

  test("limit 1: after a browser source times out, the next starts only when its run has ended", async () => {
    const events: string[] = [];
    const a = deferred();
    const p = refreshVins(vins, () => {}, undefined, {
      scrapers: [stub(events, "A", "tesla", { browser: true, timeout: 30, gate: a.promise }), stub(events, "B", "autotrader", { browser: true })],
      browserConcurrency: 1,
    });
    await tick(120);
    expect(events).toEqual(["start A"]);
    a.resolve();
    await p;
    expect(events).toEqual(["start A", "end A", "start B", "end B"]);
  });

  test("no limit: the next source starts right after the timeout, as before", async () => {
    const events: string[] = [];
    const a = deferred();
    const p = refreshVins(vins, () => {}, undefined, {
      scrapers: [stub(events, "A", "tesla", { browser: true, timeout: 30, gate: a.promise }), stub(events, "B", "autotrader", { browser: true })],
    });
    await tick(120);
    expect(events).toEqual(["start A", "start B", "end B"]);
    a.resolve();
    await p;
  });
});
