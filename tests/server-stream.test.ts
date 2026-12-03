// Progress stream: keepalive comments, per-request timeout, cleanup on cancel.
import { describe, test, expect, beforeEach, afterAll, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb } from "../src/db.ts";
import { createFetchHandler, SSE_KEEPALIVE_MS } from "../src/server.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-sse-"));
let n = 0;
beforeEach(() => {
  closeDb();
  process.env.DASHBOARD_DB = join(TMP, `s${++n}.db`);
  getDb();
});
afterAll(() => {
  closeDb();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

const notCalled = async (): Promise<never> => { throw new Error("runner should not be called"); };
const handler = (ms?: number) => createFetchHandler({
  refresh: notCalled as any, refreshVins: notCalled as any, runEnrichment: notCalled as any, runEnrichmentForVins: notCalled as any,
  sseKeepaliveMs: ms,
});
const dec = new TextDecoder();

describe("progress stream", () => {
  test("the default keepalive is 15 s", () => {
    expect(SSE_KEEPALIVE_MS).toBe(15_000);
  });

  test("turns off the idle timeout for this request only", async () => {
    const calls: [Request, number][] = [];
    const server = { timeout: (r: Request, s: number) => { calls.push([r, s]); } };
    const h = handler(20);
    const streamReq = new Request("http://localhost/api/refresh/stream");
    const res = await h(streamReq, server);
    expect(calls.length).toBe(1);
    expect(calls[0]![0]).toBe(streamReq);
    expect(calls[0]![1]).toBe(0);
    await res.body!.cancel();
    await h(new Request("http://localhost/api/refresh/progress"), server);
    expect(calls.length).toBe(1);
  });

  test("sends init, then a keepalive comment on each interval", async () => {
    const res = await handler(20)(new Request("http://localhost/api/refresh/stream"));
    const reader = res.body!.getReader();
    let text = "";
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && (text.match(/: keepalive/g) ?? []).length < 2) {
      const { value } = await reader.read();
      text += typeof value === "string" ? value : dec.decode(value);
    }
    expect(text.startsWith("event: init")).toBe(true);
    expect((text.match(/: keepalive\n\n/g) ?? []).length).toBeGreaterThanOrEqual(2);
    await reader.cancel();
  });

  test("cancel clears the keepalive timer", async () => {
    const setSpy = spyOn(globalThis, "setInterval");
    const clearSpy = spyOn(globalThis, "clearInterval");
    try {
      const res = await handler(20)(new Request("http://localhost/api/refresh/stream"));
      const reader = res.body!.getReader();
      await reader.read();
      const id = setSpy.mock.results.at(-1)?.value;
      await reader.cancel();
      expect(clearSpy.mock.calls.some((c) => c[0] === id)).toBe(true);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});
