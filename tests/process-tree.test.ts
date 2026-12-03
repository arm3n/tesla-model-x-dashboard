// Linux/macOS process-tree kill: a disposable sh tree started with the scrapers'
// spawn options. One child ignores SIGTERM, so only the SIGKILL escalation ends it.
// No car site is involved. Skipped on Windows (taskkill /T is unchanged there).
import { describe, test, expect } from "bun:test";
import { killProcessTree, SPAWN_GROUP } from "../src/scraper/process-util.ts";

const isWin = process.platform === "win32";

/** "gone" if ps no longer lists the pid, "zombie" if it is an unreaped zombie, else "alive". */
function state(pid: number): "gone" | "zombie" | "alive" {
  const r = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const s = r.stdout.toString().trim();
  if (!s) return "gone";
  return s.startsWith("Z") ? "zombie" : "alive";
}

describe.skipIf(isWin)("killProcessTree on Linux", () => {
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
});
