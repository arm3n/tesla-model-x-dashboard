// Linux/macOS process-tree kill: a disposable sh tree started with the scrapers'
// spawn options. One child ignores SIGTERM, so only the SIGKILL escalation ends it.
// No car site is involved. Skipped on Windows (taskkill /T is unchanged there).
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { killProcessTree, SPAWN_GROUP } from "../src/scraper/process-util.ts";
import { runScraperInNode } from "../src/scraper/run-in-node.ts";
import { refresh, type ScraperDef } from "../scripts/refresh.ts";
import { createFetchHandler } from "../src/server.ts";
import { getDb, closeDb } from "../src/db.ts";

const isWin = process.platform === "win32";

/** "gone" if ps no longer lists the pid, "zombie" if it is an unreaped zombie, else "alive". */
function state(pid: number): "gone" | "zombie" | "alive" {
  const r = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const s = r.stdout.toString().trim();
  if (!s) return "gone";
  return s.startsWith("Z") ? "zombie" : "alive";
}

describe.skipIf(isWin)("killProcessTree on Linux", () => {
  // G3 runs these inside the container, where DASHBOARD_PASSWORD is set; the
  // in-process handler requests carry no login, so clear it for each test.
  const savedPass = process.env.DASHBOARD_PASSWORD;
  const savedUser = process.env.DASHBOARD_USER;
  beforeEach(() => { delete process.env.DASHBOARD_PASSWORD; delete process.env.DASHBOARD_USER; });
  afterEach(() => {
    if (savedPass === undefined) delete process.env.DASHBOARD_PASSWORD; else process.env.DASHBOARD_PASSWORD = savedPass;
    if (savedUser === undefined) delete process.env.DASHBOARD_USER; else process.env.DASHBOARD_USER = savedUser;
  });

  test("SIGTERM ends the parent; SIGKILL to the group ends a child that ignores SIGTERM", async () => {
    // The resistant child prints its ready line only after it has set its trap.
    const script = [
      "trap 'exit 0' TERM",
      "sleep 600 &",
      "p1=$!",
      "( trap '' TERM; echo ready; exec sleep 600 ) &",
      "p2=$!",
      "echo \"pids $p1 $p2\"",
      "wait",
    ].join("\n");
    const proc = Bun.spawn(["sh", "-c", script], { stdout: "pipe", stderr: "ignore", ...SPAWN_GROUP });
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    try {
    let out = "";
    const readyBy = Date.now() + 10_000;
    while (!(out.includes("ready") && /pids \d+ \d+/.test(out)) && Date.now() < readyBy) {
      const { value, done } = await reader.read();
      if (done) break;
      out += dec.decode(value);
    }
    const m = out.match(/pids (\d+) (\d+)/);
    expect(out).toContain("ready");
    expect(m).not.toBeNull();
    const plain = Number(m![1]);
    const resistant = Number(m![2]);

    const t0 = Date.now();
    killProcessTree(proc.pid); // default 5 s grace before SIGKILL

    // The parent exits on SIGTERM first; the resistant child is still alive then
    const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(1_500).then(() => false)]);
    expect(exited).toBe(true);
    expect(state(resistant)).toBe("alive");

    // Every descendant is gone (or a reaped-later zombie) within 10 s
    let allGone = false;
    while (Date.now() - t0 < 10_000) {
      if ([plain, resistant].every((p) => state(p) !== "alive")) { allGone = true; break; }
      await Bun.sleep(100);
    }
    expect(allGone).toBe(true);

    // The pipe closes once the last holder is gone, so a waiting reader returns
    const closed = await Promise.race([
      (async () => { while (!(await reader.read()).done) {} return true; })(),
      Bun.sleep(5_000).then(() => false),
    ]);
    expect(closed).toBe(true);
    } finally {
      // Never leave the disposable tree behind, even when an assertion failed
      try { process.kill(-proc.pid, "SIGKILL"); } catch {}
      try { await reader.cancel(); } catch {}
    }
  }, 30_000);

  test("through a real wrapper and the server: the job stays taken (409) until a resistant child with its own output is gone", async () => {
    const TMP = mkdtempSync(join(tmpdir(), "tmxd-ptree-"));
    closeDb();
    process.env.DASHBOARD_DB = join(TMP, "p.db");
    getDb();
    let resistant = 0;
    // The resistant child does not hold the wrapper's pipes, so the pipes close as soon as sh exits
    const script = [
      "trap 'exit 0' TERM",
      "( trap '' TERM; exec sleep 600 ) </dev/null >/dev/null 2>&1 &",
      "p=$!",
      "sleep 0.1",
      "echo \"resistant $p\"", // stdout: the runner forwards stdout lines to onProgress
      "wait",
    ].join("\n");
    const scraper: ScraperDef = {
      name: "Tree", key: "truecar", timeout: 400,
      fn: (onP, onPart) => runScraperInNode("Tree", onPart, { cmd: ["sh", "-c", script], timeoutMs: 300 }, (m) => {
        const mm = m.match(/resistant (\d+)/);
        if (mm) resistant = Number(mm[1]);
        onP?.(m);
      }),
    };
    const notCalled = async (): Promise<never> => { throw new Error("runner should not be called"); };
    const h = createFetchHandler({
      refresh: ((onP: any, src: any, onS: any) => refresh(onP, src, onS, { scrapers: [scraper] })) as any,
      refreshVins: notCalled as any, runEnrichment: notCalled as any, runEnrichmentForVins: notCalled as any,
    });
    const progress = async () => (await (await h(new Request("http://localhost/api/refresh/progress"))).json()) as any;
    try {
      expect((await h(new Request("http://localhost/api/refresh", { method: "POST" }))).status).toBe(200);
      await Bun.sleep(1_500); // past both the runner's 300 ms and the refresh's 400 ms limits
      expect(resistant).toBeGreaterThan(0);
      expect(state(resistant)).toBe("alive");
      expect((await progress()).inProgress).toBe(true);
      expect((await h(new Request("http://localhost/api/refresh", { method: "POST" }))).status).toBe(409);
      const t0 = Date.now();
      while ((await progress()).inProgress && Date.now() - t0 < 15_000) await Bun.sleep(100);
      expect((await progress()).inProgress).toBe(false);
      expect(state(resistant)).not.toBe("alive"); // the job was freed only after the child was gone
    } finally {
      if (resistant) { try { process.kill(resistant, "SIGKILL"); } catch {} }
      closeDb();
      try { rmSync(TMP, { recursive: true, force: true }); } catch {}
    }
  }, 30_000);

  test("a crash (no timeout) that leaves an orphan with its own output: the job stays taken until the orphan is gone", async () => {
    const TMP = mkdtempSync(join(tmpdir(), "tmxd-ptree-"));
    closeDb();
    process.env.DASHBOARD_DB = join(TMP, "p.db");
    getDb();
    const orphans: number[] = [];
    // The runner exits 1 at once and leaves a SIGTERM-resistant orphan that holds none of its pipes
    const script = [
      "( trap '' TERM; exec sleep 600 ) </dev/null >/dev/null 2>&1 &",
      "echo \"orphan $!\"",
      "sleep 0.1",
      "exit 1",
    ].join("\n");
    const scraper: ScraperDef = {
      name: "Crash", key: "truecar", timeout: 30_000,
      fn: (onP, onPart) => runScraperInNode("Crash", onPart, { cmd: ["sh", "-c", script], timeoutMs: 25_000 }, (m) => {
        for (const mm of m.matchAll(/orphan (\d+)/g)) orphans.push(Number(mm[1]));
        onP?.(m);
      }),
    };
    const notCalled = async (): Promise<never> => { throw new Error("runner should not be called"); };
    const h = createFetchHandler({
      refresh: ((onP: any, src: any, onS: any) => refresh(onP, src, onS, { scrapers: [scraper] })) as any,
      refreshVins: notCalled as any, runEnrichment: notCalled as any, runEnrichmentForVins: notCalled as any,
    });
    const progress = async () => (await (await h(new Request("http://localhost/api/refresh/progress"))).json()) as any;
    try {
      expect((await h(new Request("http://localhost/api/refresh", { method: "POST" }))).status).toBe(200);
      await Bun.sleep(1_000); // the runner has exited; its orphan resists SIGTERM
      expect(orphans.length).toBeGreaterThan(0);
      expect(state(orphans[0]!)).toBe("alive");
      expect((await progress()).inProgress).toBe(true);
      expect((await h(new Request("http://localhost/api/refresh", { method: "POST" }))).status).toBe(409);
      const t0 = Date.now();
      while ((await progress()).inProgress && Date.now() - t0 < 30_000) await Bun.sleep(100);
      expect((await progress()).inProgress).toBe(false);
      for (const p of orphans) expect(state(p)).not.toBe("alive");
    } finally {
      for (const p of orphans) { try { process.kill(p, "SIGKILL"); } catch {} }
      closeDb();
      try { rmSync(TMP, { recursive: true, force: true }); } catch {}
    }
  }, 45_000);
});
