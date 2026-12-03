// killProcessTree's promise settles only when the whole process group is gone.
// Fake system calls, so this runs on every platform (the Linux test with real
// processes is tests/process-tree.test.ts).
import { describe, test, expect } from "bun:test";
import { killProcessTree, endProcessGroup, KILL_CONFIRM_MS, type KillSys } from "../src/scraper/process-util.ts";

/** A fake group: `members` alive; SIGTERM ends `termable` of them; SIGKILL ends the rest after `killDelayMs`. */
function fakeGroup(opts: { members: number; termable: number; killDelayMs?: number; neverDies?: boolean }) {
  let t = 0;
  let alive = opts.members;
  let killAt = -1;
  const signals: string[] = [];
  const sys: KillSys = {
    platform: "linux",
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      if (killAt >= 0 && t >= killAt && !opts.neverDies) alive = 0;
    },
    kill: (pid, sig) => {
      if (sig === 0) { if (pid < 0 && alive > 0) return; if (pid < 0) throw new Error("ESRCH"); return; }
      signals.push(`${pid}:${sig}`);
      if (sig === "SIGTERM" && pid < 0) alive -= opts.termable;
      if (sig === "SIGKILL" && pid < 0) killAt = t + (opts.killDelayMs ?? 0);
    },
  };
  return { sys, signals, now: () => t, alive: () => alive };
}

describe("killProcessTree waits for the group", () => {
  test("a group that stops on SIGTERM: settles early, no SIGKILL", async () => {
    const g = fakeGroup({ members: 3, termable: 3 });
    await killProcessTree(500, 5_000, g.sys);
    expect(g.signals).toEqual(["-500:SIGTERM", "500:SIGTERM"]);
    expect(g.now()).toBeLessThan(5_000);
  });

  test("a member that ignores SIGTERM: SIGKILL at the grace time, settles only once the group is gone", async () => {
    const g = fakeGroup({ members: 3, termable: 2, killDelayMs: 300 });
    await killProcessTree(500, 5_000, g.sys);
    expect(g.signals).toEqual(["-500:SIGTERM", "500:SIGTERM", "-500:SIGKILL"]);
    expect(g.alive()).toBe(0);
    expect(g.now()).toBeGreaterThanOrEqual(5_300);
  });

  test("a group that outlives SIGKILL: gives up after KILL_CONFIRM_MS and never rejects", async () => {
    const g = fakeGroup({ members: 2, termable: 0, neverDies: true });
    await expect(killProcessTree(500, 1_000, g.sys)).resolves.toBeUndefined();
    expect(g.now()).toBeGreaterThanOrEqual(1_000 + KILL_CONFIRM_MS);
    expect(g.now()).toBeLessThan(1_000 + KILL_CONFIRM_MS + 500);
  });
});

describe("endProcessGroup after a process has exited", () => {
  test("an empty group: no signal at all", async () => {
    const g = fakeGroup({ members: 0, termable: 0 });
    await endProcessGroup(500, g.sys);
    expect(g.signals).toEqual([]);
  });

  test("an orphan left in the group (a crash): killed, and waited for", async () => {
    const g = fakeGroup({ members: 1, termable: 0, killDelayMs: 200 });
    await endProcessGroup(500, g.sys);
    expect(g.signals).toEqual(["-500:SIGTERM", "500:SIGTERM", "-500:SIGKILL"]);
    expect(g.alive()).toBe(0);
  });

  test("Windows: nothing to do", async () => {
    const g = fakeGroup({ members: 1, termable: 0 });
    await endProcessGroup(500, { ...g.sys, platform: "win32" });
    expect(g.signals).toEqual([]);
  });
});
