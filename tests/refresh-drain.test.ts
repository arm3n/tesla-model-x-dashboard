// One job at a time: a second request racing the first gets 409, and a timed-out
// source keeps the job open until it really stops. In-process, stub sources, temp DBs.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb } from "../src/db.ts";
import { refresh, refreshVins, withTimeout, waitForSources, type ScraperDef } from "../scripts/refresh.ts";
import { createFetchHandler, type FetchHandlerDeps } from "../src/server.ts";
import type { RawListing } from "../src/scraper/types.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-drain-"));
let n = 0;
beforeEach(() => {
  closeDb();
  process.env.DASHBOARD_DB = join(TMP, `d${++n}.db`);
  getDb();
});
afterAll(() => {
  closeDb();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

const notCalled = async (): Promise<never> => { throw new Error("runner should not be called"); };
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
/** A POST whose body arrives only when `release()` is called. */
function slowPost(path: string, body: object) {
  const gate = deferred();
  const stream = new ReadableStream({
    async pull(ctrl) {
      await gate.promise;
      ctrl.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      ctrl.close();
    },
  });
  const req = new Request(`http://localhost${path}`, {
    method: "POST", body: stream, headers: { "Content-Type": "application/json" }, duplex: "half",
  } as any);
  return { req, release: () => gate.resolve() };
}
const progress = async (h: (r: Request) => Promise<Response>) =>
  (await (await h(new Request("http://localhost/api/refresh/progress"))).json()) as any;

describe("one job at a time", () => {
  test("two refresh POSTs whose bodies arrive late: exactly one job starts, the other gets 409", async () => {
    let calls = 0;
    const hold = deferred();
    const h = createFetchHandler({
      refresh: (async () => { calls++; await hold.promise; return { total: 0, filtered: 0 } as any; }) as any,
      refreshVins: notCalled as any, runEnrichment: notCalled as any, runEnrichmentForVins: notCalled as any,
    });
    const a = slowPost("/api/refresh", { sources: ["tesla"] });
    const b = slowPost("/api/refresh", { sources: ["tesla"] });
    const pa = h(a.req);
    const pb = h(b.req);
    await Bun.sleep(10); // both are now waiting for their bodies, past the first check
    a.release();
    b.release();
    const statuses = [(await pa).status, (await pb).status].sort();
    expect(statuses).toEqual([200, 409]);
    expect(calls).toBe(1);
    hold.resolve();
  });

  test("two enrich-vins POSTs whose bodies arrive late: exactly one job starts, the other gets 409", async () => {
    let calls = 0;
    const hold = deferred();
    const h = createFetchHandler({
      refresh: notCalled as any, refreshVins: notCalled as any, runEnrichment: notCalled as any,
      runEnrichmentForVins: (async () => { calls++; await hold.promise; return { candidates: 0, searched: 0, enriched: 0 }; }) as any,
    } as FetchHandlerDeps);
    const a = slowPost("/api/enrich-vins", { vins: ["7SAXCBE60RF000001"] });
    const b = slowPost("/api/enrich-vins", { vins: ["7SAXCBE60RF000001"] });
    const pa = h(a.req);
    const pb = h(b.req);
    await Bun.sleep(10);
    a.release();
    b.release();
    const statuses = [(await pa).status, (await pb).status].sort();
    expect(statuses).toEqual([200, 409]);
    expect(calls).toBe(1);
    hold.resolve();
  });
});

describe("a timed-out source keeps the job open until it stops", () => {
  test("withTimeout returns at the deadline; its work ends only when the source ends", async () => {
    const gate = deferred();
    let workDone = false;
    const r = await withTimeout(async (partial) => { partial.push({ vin: "X" } as RawListing); await gate.promise; return []; }, "Slow", 20, () => {});
    expect(r.outcome).toBe("timeout");
    expect(r.results.length).toBe(1);
    r.work.then(() => { workDone = true; });
    await Bun.sleep(20);
    expect(workDone).toBe(false);
    gate.resolve();
    await r.work;
    expect(workDone).toBe(true);
  });

  test("a failing source's work settles (never rejects)", async () => {
    const r = await withTimeout(async () => { throw new Error("boom"); }, "Bad", 1000, () => {});
    expect(r.outcome).toBe("error");
    await expect(r.work).resolves.toBeUndefined();
  });

  test("refresh() reports the timeout at the deadline but returns only after the source stops", async () => {
    const gate = deferred();
    const logs: string[] = [];
    let returned = false;
    const scraper: ScraperDef = { name: "Slow", key: "tesla", timeout: 30, fn: async () => { await gate.promise; return []; } };
    const p = refresh((m) => logs.push(m), undefined, undefined, { scrapers: [scraper] }).then((s) => { returned = true; return s; });
    await Bun.sleep(150);
    expect(logs.some((l) => l.includes("[Slow] Timed out"))).toBe(true);
    expect(logs.some((l) => l.includes("Waiting for 1 source(s) to stop: Slow"))).toBe(true);
    expect(returned).toBe(false);
    gate.resolve();
    await p;
    expect(returned).toBe(true);
    expect(logs).toContain("All sources stopped");
  });

  test("refreshVins() waits the same way", async () => {
    const gate = deferred();
    let returned = false;
    const scraper: ScraperDef = { name: "Slow", key: "tesla", timeout: 30, fn: async () => { await gate.promise; return []; } };
    const p = refreshVins([{ vin: "7SAXCBE60RF000001", year: 2024, source: "tesla" }], () => {}, undefined, { scrapers: [scraper] })
      .then(() => { returned = true; });
    await Bun.sleep(150);
    expect(returned).toBe(false);
    gate.resolve();
    await p;
    expect(returned).toBe(true);
  });

  test("through the server: a second refresh gets 409 until the timed-out source stops, and the source makes no call after the job is freed", async () => {
    const gate = deferred();
    let sourceCalls = 0;
    let freedAt = -1;
    // Each step finishes quickly (inside any per-request timeout), but the loop runs past the 30 ms ceiling
    const scraper: ScraperDef = {
      name: "Loop", key: "tesla", timeout: 30,
      fn: async () => {
        for (let i = 0; i < 1000; i++) {
          sourceCalls++;
          if (freedAt >= 0) throw new Error("call after the job was freed");
          await Promise.race([Bun.sleep(5), gate.promise]);
          if (i > 20) { await gate.promise; break; }
        }
        return [];
      },
    };
    const h = createFetchHandler({
      refresh: ((onP: any, src: any, onS: any) => refresh(onP, src, onS, { scrapers: [scraper] })) as any,
      refreshVins: notCalled as any, runEnrichment: notCalled as any, runEnrichmentForVins: notCalled as any,
    });
    expect((await h(new Request("http://localhost/api/refresh", { method: "POST" }))).status).toBe(200);
    await Bun.sleep(200); // well past the 30 ms ceiling
    expect((await progress(h)).inProgress).toBe(true);
    expect((await h(new Request("http://localhost/api/refresh", { method: "POST" }))).status).toBe(409);
    gate.resolve();
    for (let i = 0; i < 200 && (await progress(h)).inProgress; i++) await Bun.sleep(5);
    freedAt = sourceCalls;
    expect((await progress(h)).inProgress).toBe(false);
    await Bun.sleep(50);
    expect(sourceCalls).toBe(freedAt);
  });

  test("the warning comes after warnAfterMs, and the wait goes on (no time limit)", async () => {
    const gate = deferred();
    const logs: string[] = [];
    let done = false;
    const p = waitForSources([{ name: "Hung", work: gate.promise }], (m) => logs.push(m), 30).then(() => { done = true; });
    await Bun.sleep(100);
    expect(logs.some((l) => l.startsWith("Warning: still waiting") && l.includes("Hung"))).toBe(true);
    expect(done).toBe(false);
    gate.resolve();
    await p;
    expect(done).toBe(true);
  });

  test("a database error after the sources ran: refresh() still waits for the timed-out source before it throws", async () => {
    const gate = deferred();
    let settled = false;
    const scraper: ScraperDef = { name: "Slow", key: "tesla", timeout: 30, fn: async () => { await gate.promise; return []; } };
    const p = refresh(() => {}, undefined, undefined, { scrapers: [scraper] });
    p.then(() => { settled = true; }, () => { settled = true; });
    getDb().exec("PRAGMA query_only = ON"); // every later write throws
    try {
      await Bun.sleep(150);
      expect(settled).toBe(false);
      gate.resolve();
      await expect(p).rejects.toThrow();
    } finally {
      getDb().exec("PRAGMA query_only = OFF");
    }
  });

  test("a database error after the sources ran: refreshVins() still waits for the timed-out source before it throws", async () => {
    const gate = deferred();
    let settled = false;
    const scraper: ScraperDef = { name: "Slow", key: "tesla", timeout: 30, fn: async () => { await gate.promise; return []; } };
    const p = refreshVins([{ vin: "7SAXCBE60RF000001", year: 2024, source: "tesla" }], () => {}, undefined, { scrapers: [scraper] });
    p.then(() => { settled = true; }, () => { settled = true; });
    getDb().exec("PRAGMA query_only = ON");
    try {
      await Bun.sleep(150);
      expect(settled).toBe(false);
      gate.resolve();
      await expect(p).rejects.toThrow();
    } finally {
      getDb().exec("PRAGMA query_only = OFF");
    }
  });

  test("through the server: after a database error the job stays taken (409) until the timed-out source stops", async () => {
    const gate = deferred();
    const scraper: ScraperDef = { name: "Slow", key: "tesla", timeout: 30, fn: async () => { await gate.promise; return []; } };
    const h = createFetchHandler({
      refresh: ((onP: any, src: any, onS: any) => refresh(onP, src, onS, { scrapers: [scraper] })) as any,
      refreshVins: notCalled as any, runEnrichment: notCalled as any, runEnrichmentForVins: notCalled as any,
    });
    expect((await h(new Request("http://localhost/api/refresh", { method: "POST" }))).status).toBe(200);
    getDb().exec("PRAGMA query_only = ON");
    try {
      await Bun.sleep(200); // past the 30 ms ceiling; saving has failed by now
      expect((await progress(h)).inProgress).toBe(true);
      expect((await h(new Request("http://localhost/api/refresh", { method: "POST" }))).status).toBe(409);
      gate.resolve();
      for (let i = 0; i < 200 && (await progress(h)).inProgress; i++) await Bun.sleep(5);
      expect((await progress(h)).inProgress).toBe(false);
    } finally {
      getDb().exec("PRAGMA query_only = OFF");
    }
  });

  test("nothing is logged when every source has already stopped", async () => {
    const logs: string[] = [];
    await waitForSources([{ name: "A", work: Promise.resolve() }], (m) => logs.push(m), 30);
    expect(logs).toEqual([]);
  });
});
