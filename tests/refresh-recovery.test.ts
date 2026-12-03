// Page recovery after the progress stream drops: read-only polling until the job ends.
import { describe, test, expect } from "bun:test";
const { startRecovery } = require("../public/refresh-recovery.js");

/** Manual clock and timer queue. */
function fakeTimers() {
  let t = 0;
  let next: (() => void) | null = null;
  return {
    now: () => t,
    setTimeout: (fn: () => void, ms: number) => { next = () => { t += ms; fn(); }; return 1; },
    clearTimeout: () => { next = null; },
    async step() {
      const f = next;
      next = null;
      f?.();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    },
    pending: () => next !== null,
  };
}
const json = (body: unknown) => ({ ok: true, json: async () => body });

describe("refresh recovery", () => {
  test("polls GET /api/refresh/progress until the job ends, then calls onDone once; never POSTs", async () => {
    const clock = fakeTimers();
    const calls: [string, any][] = [];
    const answers = [{ inProgress: true }, { inProgress: true }, { inProgress: false, entries: [{ msg: "Done!", type: "done" }] }];
    let done: any = null;
    let gaveUp = false;
    startRecovery({
      fetchFn: async (u: string, init: any) => { calls.push([u, init]); return json(answers.shift()); },
      onDone: (d: any) => { done = d; }, onGiveUp: () => { gaveUp = true; },
      ...clock,
    });
    for (let i = 0; i < 5 && clock.pending(); i++) await clock.step();
    expect(done?.entries?.[0]?.msg).toBe("Done!");
    expect(gaveUp).toBe(false);
    expect(calls.length).toBe(3);
    expect(calls.every(([u, init]) => u.startsWith("/api/refresh/progress") && init.method === "GET")).toBe(true);
    expect(clock.pending()).toBe(false);
    expect(clock.now()).toBe(15_000);
  });

  test("a failed poll (network error or non-OK) is retried", async () => {
    const clock = fakeTimers();
    let n = 0;
    let done = false;
    startRecovery({
      fetchFn: async () => { n++; if (n === 1) throw new Error("offline"); if (n === 2) return { ok: false }; return json({ inProgress: false }); },
      onDone: () => { done = true; }, onGiveUp: () => {},
      ...clock,
    });
    for (let i = 0; i < 5 && clock.pending(); i++) await clock.step();
    expect(n).toBe(3);
    expect(done).toBe(true);
  });

  test("gives up after 20 minutes and stops polling", async () => {
    const clock = fakeTimers();
    let n = 0;
    let gaveUp = false;
    let done = false;
    startRecovery({
      fetchFn: async () => { n++; return json({ inProgress: true }); },
      onDone: () => { done = true; }, onGiveUp: () => { gaveUp = true; },
      ...clock,
    });
    for (let i = 0; i < 1000 && clock.pending(); i++) await clock.step();
    expect(gaveUp).toBe(true);
    expect(done).toBe(false);
    expect(clock.now()).toBe(20 * 60 * 1000);
    expect(n).toBe(239); // polls at 5 s .. 19 min 55 s; the 20-minute tick gives up without polling
    expect(clock.pending()).toBe(false);
  });

  test("stop() ends polling", async () => {
    const clock = fakeTimers();
    let n = 0;
    const r = startRecovery({ fetchFn: async () => { n++; return json({ inProgress: true }); }, onDone: () => {}, onGiveUp: () => {}, ...clock });
    await clock.step();
    r.stop();
    expect(clock.pending()).toBe(false);
    expect(n).toBe(1);
  });
});
