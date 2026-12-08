// Page recovery after the progress stream drops: read-only polling until the job
// ends, with a 60-minute deadline that holds even while a request is stuck.
import { describe, test, expect } from "bun:test";
const { startRecovery } = require("../public/refresh-recovery.js");

/** Manual clock with a timer queue (earliest first; ties in creation order). */
function fakeTimers() {
  let t = 0;
  let nextId = 1;
  let queue: { id: number; due: number; fn: () => void }[] = [];
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return {
    now: () => t,
    setTimeout: (fn: () => void, ms: number) => { const id = nextId++; queue.push({ id, due: t + ms, fn }); return id; },
    clearTimeout: (id: number) => { queue = queue.filter((q) => q.id !== id); },
    async step() {
      if (queue.length === 0) return;
      let k = 0;
      for (let i = 1; i < queue.length; i++) if (queue[i]!.due < queue[k]!.due) k = i;
      const [q] = queue.splice(k, 1);
      t = q!.due;
      q!.fn();
      await flush();
    },
    flush,
    pending: () => queue.length,
  };
}
const json = (body: unknown) => ({ ok: true, json: async () => body });
const never = () => new Promise<never>(() => {});
const LIMIT = 60 * 60 * 1000;

describe("refresh recovery", () => {
  test("polls GET /api/refresh/progress until the job ends, then calls onDone once; never POSTs", async () => {
    const clock = fakeTimers();
    const calls: [string, any][] = [];
    const answers = [{ inProgress: true }, { inProgress: true }, { inProgress: false, entries: [{ msg: "Done!", type: "done" }] }];
    let done: any = null;
    let doneCount = 0;
    let gaveUp = false;
    startRecovery({
      fetchFn: async (u: string, init: any) => { calls.push([u, init]); return json(answers.shift()); },
      onDone: (d: any) => { done = d; doneCount++; }, onGiveUp: () => { gaveUp = true; },
      ...clock,
    });
    for (let i = 0; i < 10 && clock.pending(); i++) await clock.step();
    expect(done?.entries?.[0]?.msg).toBe("Done!");
    expect(doneCount).toBe(1);
    expect(gaveUp).toBe(false);
    expect(calls.length).toBe(3);
    expect(calls.every(([u, init]) => u.startsWith("/api/refresh/progress") && init.method === "GET")).toBe(true);
    expect(clock.pending()).toBe(0); // the deadline timer is cleared too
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
    for (let i = 0; i < 10 && clock.pending(); i++) await clock.step();
    expect(n).toBe(3);
    expect(done).toBe(true);
  });

  test("gives up after 60 minutes and stops polling", async () => {
    const clock = fakeTimers();
    let n = 0;
    let gaveUp = 0;
    let done = false;
    startRecovery({
      fetchFn: async () => { n++; return json({ inProgress: true }); },
      onDone: () => { done = true; }, onGiveUp: () => { gaveUp++; },
      ...clock,
    });
    for (let i = 0; i < 2000 && clock.pending(); i++) await clock.step();
    expect(gaveUp).toBe(1);
    expect(done).toBe(false);
    expect(clock.now()).toBe(LIMIT);
    expect(n).toBe(719); // polls at 5 s .. 59 min 55 s; the deadline fires before the 60-minute poll
    expect(clock.pending()).toBe(0);
  });

  test("a job that ends 25 minutes after the stream was lost is still followed to its end", async () => {
    // Browser sources one at a time on the server: worst case about 25 minutes,
    // and the stream may drop right at the start.
    const clock = fakeTimers();
    let done = 0;
    let gaveUp = 0;
    startRecovery({
      fetchFn: async () => json({ inProgress: clock.now() < 25 * 60 * 1000 }),
      onDone: () => { done++; }, onGiveUp: () => { gaveUp++; },
      ...clock,
    });
    for (let i = 0; i < 2000 && clock.pending(); i++) await clock.step();
    expect(done).toBe(1);
    expect(gaveUp).toBe(0);
    expect(clock.now()).toBe(25 * 60 * 1000);
    expect(clock.pending()).toBe(0);
  });

  test("a request that never answers: the deadline still fires, aborts it, and calls onGiveUp once", async () => {
    const clock = fakeTimers();
    let signal: AbortSignal | undefined;
    let gaveUp = 0;
    startRecovery({
      fetchFn: (_u: string, init: any) => { signal = init.signal; return never(); },
      onDone: () => { throw new Error("onDone must not be called"); }, onGiveUp: () => { gaveUp++; },
      ...clock,
    });
    for (let i = 0; i < 10 && clock.pending(); i++) await clock.step();
    expect(gaveUp).toBe(1);
    expect(clock.now()).toBe(LIMIT);
    expect(signal?.aborted).toBe(true);
    expect(clock.pending()).toBe(0);
  });

  test("a response body that never arrives: the deadline still fires", async () => {
    const clock = fakeTimers();
    let gaveUp = 0;
    startRecovery({
      fetchFn: async () => ({ ok: true, json: never }),
      onDone: () => { throw new Error("onDone must not be called"); }, onGiveUp: () => { gaveUp++; },
      ...clock,
    });
    for (let i = 0; i < 10 && clock.pending(); i++) await clock.step();
    expect(gaveUp).toBe(1);
    expect(clock.now()).toBe(LIMIT);
  });

  test("an answer that arrives after the deadline is ignored", async () => {
    const clock = fakeTimers();
    let release!: (v: unknown) => void;
    let gaveUp = 0;
    let done = 0;
    startRecovery({
      fetchFn: () => new Promise((r) => { release = r; }),
      onDone: () => { done++; }, onGiveUp: () => { gaveUp++; },
      ...clock,
    });
    for (let i = 0; i < 10 && clock.pending(); i++) await clock.step();
    expect(gaveUp).toBe(1);
    release(json({ inProgress: false }));
    await clock.flush();
    expect(done).toBe(0);
    expect(clock.pending()).toBe(0);
  });

  test("stop() ends polling and the deadline", async () => {
    const clock = fakeTimers();
    let n = 0;
    let gaveUp = 0;
    const r = startRecovery({ fetchFn: async () => { n++; return json({ inProgress: true }); }, onDone: () => {}, onGiveUp: () => { gaveUp++; }, ...clock });
    await clock.step();
    r.stop();
    expect(clock.pending()).toBe(0);
    expect(n).toBe(1);
    expect(gaveUp).toBe(0);
  });
});
