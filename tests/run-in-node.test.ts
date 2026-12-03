// Phase 4e Bun-to-Node runner tests. Each fake runner is a real subprocess
// (a temp .js file run by bun) speaking the pw-scraper-runner protocol.
import { describe, test, expect, beforeEach, afterAll, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { getDb, closeDb, getScraperLogs } from "../src/db.ts";
import { refresh, type ScraperDef, type ScraperStatus } from "../scripts/refresh.ts";
import { runScraperInNode, nodeRunnerCmd, type NodeRunnerOpts } from "../src/scraper/run-in-node.ts";
import { ScraperIncompleteError, ScraperTimeoutError } from "../src/scraper/types.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-runinnode-"));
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
const listing = (i: number) => ({
  vin: vinAt(i), source: "truecar", url: `https://www.truecar.com/x/${i}`, price: 70000, mileage: 1000, year: 2023,
  trim: "Plaid", exteriorColor: "", interiorColor: "", seatCount: null, dealerName: "", dealerLocation: "", imageUrl: null, listedDate: null,
});

/**
 * A fake runner: prints a log line and one page marker per entry of `pages`
 * (each split across two writes, 50 ms apart), then the final block when
 * `final`, then exits with `code` or hangs. Each start appends to a counter file.
 */
function fake(pages: number[], code: number, opts: { final?: boolean; hang?: boolean; stderr?: string } = {}) {
  const n = ++fakeCounter;
  const counter = join(TMP, `count${n}.txt`);
  let from = 0;
  const batches = pages.map((p) => { const b = Array.from({ length: p }, (_, k) => listing(from + k)); from += p; return b; });
  const all = batches.flat();
  const script = `
const fs = require("fs");
fs.appendFileSync(${JSON.stringify(counter)}, "x");
const NL = String.fromCharCode(10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  for (const b of ${JSON.stringify(batches)}) {
    process.stdout.write("[TrueCar] page log line" + NL);
    const m = NL + "__PW_PAGE__" + JSON.stringify(b) + "__PW_PAGE_END__" + NL;
    const cut = Math.floor(m.length / 2);
    process.stdout.write(m.slice(0, cut));
    await sleep(50);
    process.stdout.write(m.slice(cut));
  }
  ${opts.final ? `process.stdout.write(NL + "__PW_RESULTS_START__" + NL + ${JSON.stringify(JSON.stringify(all))} + NL + "__PW_RESULTS_END__" + NL);` : ""}
  process.stderr.write(${JSON.stringify(opts.stderr ?? "[pw-runner] fake")} + NL);
  ${opts.hang ? "setInterval(() => {}, 1000);" : `process.stdout.write("", () => process.exit(${code}));`}
})();
`;
  const file = join(TMP, `fake${n}.js`);
  writeFileSync(file, script);
  const runs = () => (existsSync(counter) ? readFileSync(counter, "utf8").length : 0);
  const opts2: Partial<NodeRunnerOpts> = { cmd: [process.execPath, file], timeoutMs: opts.hang ? 2000 : 30_000 };
  return { opts: opts2, runs };
}

describe("the command that starts the runner", () => {
  const RUNNER = resolve(import.meta.dir, "..", "scripts", "pw-scraper-runner.ts");

  test("the default command is node with the runner script (not npx or tsx); nothing is started", async () => {
    const seen: string[][] = [];
    const spy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[]) => {
      seen.push([...cmd]);
      throw new Error("spawn blocked in this test");
    }) as any);
    try {
      await runScraperInNode("truecar").then(() => null, (e) => e);
    } finally {
      spy.mockRestore();
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toEqual(["node", RUNNER, "truecar"]);
    expect(nodeRunnerCmd("truecar")).toEqual(["node", RUNNER, "truecar"]);
  });

  test("node runs the TypeScript runner itself: an unknown name fails inside the runner", async () => {
    const err = await runScraperInNode("no-such-scraper", undefined, { cmd: nodeRunnerCmd("no-such-scraper"), timeoutMs: 30_000 })
      .then(() => null, (e) => e);
    expect(String(err)).toContain("Unknown scraper: no-such-scraper");
  });
});

describe("runScraperInNode", () => {
  test("pages are forwarded as they arrive and returned once (final block not doubled)", async () => {
    const f = fake([30, 20], 0, { final: true });
    const streamed: string[] = [];
    const r = await runScraperInNode("truecar", (b) => streamed.push(...b.map((x) => x.vin)), f.opts);
    expect(streamed.length).toBe(50);
    expect(r.length).toBe(50);
    expect(f.runs()).toBe(1);
  });

  test("an error exit after page 1: page 1 is forwarded, no retry, and it throws", async () => {
    const f = fake([30], 1, { stderr: "[pw-runner] Error running truecar: [TrueCar] Page 2 returned 403" });
    const streamed: string[] = [];
    const err = await runScraperInNode("truecar", (b) => streamed.push(...b.map((x) => x.vin)), f.opts).catch((e) => e);
    expect(String(err)).toContain("exited with code 1 after 30 listings");
    expect(String(err)).toContain("Page 2 returned 403");
    expect(streamed.length).toBe(30);
    expect(f.runs()).toBe(1);
  });

  test("with retries: 0 (TrueCar), a first-page failure makes exactly one attempt and is reported", async () => {
    const f = fake([], 1, { stderr: "[pw-runner] Error running truecar: [TrueCar] Page 1 returned 403" });
    const err = await runScraperInNode("truecar", undefined, { ...f.opts, retries: 0 }).catch((e) => e);
    expect(String(err)).toMatch(/exited with code 1|Page 1 returned 403/);
    expect(f.runs()).toBe(1);
  });

  test("an error exit with no pages is retried once, then throws", async () => {
    const f = fake([], 1);
    await expect(runScraperInNode("truecar", undefined, f.opts)).rejects.toThrow(/exited with code 1/);
    expect(f.runs()).toBe(2);
  });

  test("exit 6 throws ScraperIncompleteError after forwarding", async () => {
    const f = fake([10], 6);
    const streamed: string[] = [];
    const err = await runScraperInNode("truecar", (b) => streamed.push(...b.map((x) => x.vin)), f.opts).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(streamed.length).toBe(10);
  });

  test("timeout kills the subprocess and throws ScraperTimeoutError after forwarding", async () => {
    const f = fake([25], 0, { hang: true });
    const streamed: string[] = [];
    const err = await runScraperInNode("truecar", (b) => streamed.push(...b.map((x) => x.vin)), f.opts).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperTimeoutError);
    expect(streamed.length).toBe(25);
    expect(f.runs()).toBe(1);
  }, 15_000);

  test("an empty final block in under 2 s is still treated as a silent failure and retried", async () => {
    const f = fake([], 0, { final: true });
    await expect(runScraperInNode("truecar", undefined, f.opts)).rejects.toThrow(/likely failed silently/);
    expect(f.runs()).toBe(2);
  });

  test("onProgress gets each stdout log line as it arrives, never a marker or a stderr line", async () => {
    const f = fake([3, 2], 0, { final: true, stderr: "[pw-runner] stderr only" });
    const events: string[] = [];
    const r = await runScraperInNode("truecar", (b) => events.push(`page ${b.length}`), f.opts, (m) => events.push(m));
    expect(r.length).toBe(5);
    // Page 1's log line arrives before page 1's batch, page 2's before page 2's: not buffered to exit.
    expect(events).toEqual(["[TrueCar] page log line", "page 3", "[TrueCar] page log line", "page 2"]);
    expect(events.some((m) => m.includes("__PW_") || m.includes("stderr only"))).toBe(false);
  });

  test("a log line reaches onProgress while the child is still waiting, and a line after the last marker is kept", async () => {
    const n = ++fakeCounter;
    const release = join(TMP, `release${n}`);
    const result = join(TMP, `result${n}.txt`);
    const page = JSON.stringify([listing(0)]);
    const script = `
const fs = require("fs");
const NL = String.fromCharCode(10);
process.stdout.write("[TrueCar] waiting line" + NL);
const t0 = Date.now();
const tick = () => {
  const ok = fs.existsSync(${JSON.stringify(release)});
  if (!ok && Date.now() - t0 < 5000) return setTimeout(tick, 20);
  fs.writeFileSync(${JSON.stringify(result)}, ok ? "released" : "timeout");
  process.stdout.write(NL + "__PW_PAGE__" + ${JSON.stringify(page)} + "__PW_PAGE_END__" + NL);
  process.stdout.write("[TrueCar] trailing line");
  process.stderr.write("[pw-runner] stderr only" + NL);
  process.stdout.write("", () => process.exit(0));
};
tick();
`;
    const file = join(TMP, `handshake${n}.js`);
    writeFileSync(file, script);
    const progress: string[] = [];
    const r = await runScraperInNode("truecar", undefined, { cmd: [process.execPath, file], timeoutMs: 30_000 }, (m) => {
      progress.push(m);
      if (m === "[TrueCar] waiting line") writeFileSync(release, "go");
    });
    expect(readFileSync(result, "utf8")).toBe("released");
    expect(r.length).toBe(1);
    expect(progress).toEqual(["[TrueCar] waiting line", "[TrueCar] trailing line"]);
  }, 15_000);

  test("exit 6 for the no-new-cars rule: 'Incomplete after N listings' plus the child's reason, cars kept", async () => {
    const reason = "TrueCar page 2 brought no new cars after page 1 said more were left: 30 of 45 listings";
    const f = fake([30], 6, { stderr: `[pw-runner] Error running truecar: ${reason}` });
    const streamed: string[] = [];
    const err = await runScraperInNode("truecar", (b) => streamed.push(...b.map((x) => x.vin)), f.opts).catch((e) => e);
    expect(err).toBeInstanceOf(ScraperIncompleteError);
    expect(err.message.startsWith("Incomplete after 30 listings")).toBe(true);
    expect(err.message).toContain(reason);
    expect(err.message).not.toContain("cap");
    expect(streamed.length).toBe(30);
  });
});

describe("Node runner through refresh()", () => {
  const def = (opts: Partial<NodeRunnerOpts>): ScraperDef => ({
    name: "TrueCar", key: "truecar", timeout: 10_000,
    fn: (_p, onPartial) => runScraperInNode("truecar", onPartial, opts),
  });
  const count = () => (getDb().prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n;
  const status = () => getScraperLogs(5).find((l) => l.source === "TrueCar")!;

  test("page 1 succeeds, page 2 fails: page-1 cars are saved and the log says error", async () => {
    const f = fake([30], 1, { stderr: "[pw-runner] Error running truecar: [TrueCar] Page 2 returned 403" });
    await refresh(undefined, undefined, undefined, { scrapers: [def(f.opts)] });
    expect(count()).toBe(30);
    expect(status().status).toBe("error");
    expect(status().rawCount).toBe(30);
  });

  test("timeout: forwarded cars are saved and the log says timeout", async () => {
    const f = fake([25], 0, { hang: true });
    await refresh(undefined, undefined, undefined, { scrapers: [def(f.opts)] });
    expect(count()).toBe(25);
    expect(status().status).toBe("timeout");
  }, 15_000);

  test("exit 6: forwarded cars are saved, log and progress say incomplete", async () => {
    const f = fake([10], 6);
    const calls: ScraperStatus[] = [];
    await refresh(undefined, undefined, (name, s) => { if (name === "TrueCar") calls.push(s); }, { scrapers: [def(f.opts)] });
    expect(count()).toBe(10);
    expect(status().status).toBe("incomplete");
    expect(calls[calls.length - 1]!.status).toBe("incomplete");
  });

  test("healthy control: a full run logs success", async () => {
    const f = fake([30, 15], 0, { final: true });
    await refresh(undefined, undefined, undefined, { scrapers: [def(f.opts)] });
    expect(count()).toBe(45);
    expect(status().status).toBe("success");
  });
});
