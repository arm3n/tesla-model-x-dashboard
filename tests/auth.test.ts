// Login (DASHBOARD_PASSWORD) and cross-site checks. In-process with stub runners and temp DBs.
import { describe, test, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDb, closeDb } from "../src/db.ts";
import { createFetchHandler, checkAccess } from "../src/server.ts";

const TMP = mkdtempSync(join(tmpdir(), "tmxd-auth-"));
let n = 0;
let refreshCalls = 0;
const savedPass = process.env.DASHBOARD_PASSWORD;
const savedUser = process.env.DASHBOARD_USER;
beforeEach(() => {
  closeDb();
  process.env.DASHBOARD_DB = join(TMP, `a${++n}.db`);
  getDb();
  refreshCalls = 0;
  delete process.env.DASHBOARD_PASSWORD;
  delete process.env.DASHBOARD_USER;
});
afterEach(() => {
  if (savedPass === undefined) delete process.env.DASHBOARD_PASSWORD; else process.env.DASHBOARD_PASSWORD = savedPass;
  if (savedUser === undefined) delete process.env.DASHBOARD_USER; else process.env.DASHBOARD_USER = savedUser;
});
afterAll(() => {
  closeDb();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

const notCalled = async (): Promise<never> => { throw new Error("runner should not be called"); };
const handler = () => createFetchHandler({
  refresh: (async () => { refreshCalls++; return { total: 0, filtered: 0 } as any; }) as any,
  refreshVins: notCalled as any, runEnrichment: notCalled as any, runEnrichmentForVins: notCalled as any,
});
const basic = (user: string, pass: string) => "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
function req(method: string, path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://dash.example${path}`, { method, headers: { host: "dash.example", ...headers } });
}

describe("login", () => {
  const PATHS: [string, string][] = [["GET", "/"], ["GET", "/api/listings"], ["POST", "/api/refresh"], ["GET", "/api/refresh/stream"]];

  test("with DASHBOARD_PASSWORD set, no credentials or wrong ones get 401 on pages, API and the stream", async () => {
    process.env.DASHBOARD_PASSWORD = "s3cret-pass";
    const h = handler();
    for (const [m, p] of PATHS) {
      const none = await h(req(m, p));
      expect(none.status).toBe(401);
      expect(none.headers.get("WWW-Authenticate")).toContain("Basic");
      expect((await h(req(m, p, { authorization: basic("tesla", "wrong") }))).status).toBe(401);
      expect((await h(req(m, p, { authorization: basic("other", "s3cret-pass") }))).status).toBe(401);
      expect((await h(req(m, p, { authorization: "Bearer s3cret-pass" }))).status).toBe(401);
    }
    expect(refreshCalls).toBe(0);
  });

  test("correct credentials pass", async () => {
    process.env.DASHBOARD_PASSWORD = "s3cret-pass";
    const h = handler();
    const ok = { authorization: basic("tesla", "s3cret-pass") };
    expect((await h(req("GET", "/api/listings", ok))).status).toBe(200);
    expect((await h(req("POST", "/api/refresh", ok))).status).toBe(200);
    expect(refreshCalls).toBe(1);
    const stream = await h(req("GET", "/api/refresh/stream", ok));
    expect(stream.status).toBe(200);
    await stream.body?.cancel();
  });

  test("DASHBOARD_USER changes the user name", async () => {
    process.env.DASHBOARD_PASSWORD = "pw";
    process.env.DASHBOARD_USER = "friend";
    const h = handler();
    expect((await h(req("GET", "/api/listings", { authorization: basic("tesla", "pw") }))).status).toBe(401);
    expect((await h(req("GET", "/api/listings", { authorization: basic("friend", "pw") }))).status).toBe(200);
  });

  test("a password containing a colon works", async () => {
    process.env.DASHBOARD_PASSWORD = "a:b:c";
    expect(checkAccess(req("GET", "/", { authorization: basic("tesla", "a:b:c") }))).toBeNull();
  });

  test("with DASHBOARD_PASSWORD unset (or empty) there is no login", async () => {
    const h = handler();
    expect((await h(req("GET", "/api/listings"))).status).toBe(200);
    process.env.DASHBOARD_PASSWORD = "";
    expect((await h(req("GET", "/api/listings"))).status).toBe(200);
  });
});

describe("cross-site requests", () => {
  test("a cross-site POST with valid credentials is refused before any work starts", async () => {
    process.env.DASHBOARD_PASSWORD = "pw";
    const h = handler();
    const ok = { authorization: basic("tesla", "pw") };
    const viaFetchSite = await h(req("POST", "/api/refresh", { ...ok, "sec-fetch-site": "cross-site", origin: "https://evil.example" }));
    expect(viaFetchSite.status).toBe(403);
    const viaOrigin = await h(req("POST", "/api/refresh", { ...ok, origin: "https://evil.example" }));
    expect(viaOrigin.status).toBe(403);
    const sameSite = await h(req("POST", "/api/refresh", { ...ok, "sec-fetch-site": "same-site" }));
    expect(sameSite.status).toBe(403);
    expect(refreshCalls).toBe(0);
  });

  test("the rule covers every method that changes data, with or without a password", async () => {
    const h = handler();
    for (const [m, p] of [["POST", "/api/exclude"], ["DELETE", "/api/exclude"], ["PATCH", "/api/listing"], ["POST", "/api/favorite"], ["POST", "/api/enrich"]]) {
      expect((await h(req(m!, p!, { "sec-fetch-site": "cross-site" }))).status).toBe(403);
    }
    expect(refreshCalls).toBe(0);
  });

  test("the page's own same-origin POST passes, and GETs are not checked", async () => {
    const h = handler();
    expect((await h(req("POST", "/api/refresh", { "sec-fetch-site": "same-origin", origin: "http://dash.example" }))).status).toBe(200);
    expect(refreshCalls).toBe(1);
    expect((await h(req("GET", "/api/listings", { "sec-fetch-site": "cross-site" }))).status).toBe(200);
  });

  test("a malformed Origin is refused", () => {
    expect(checkAccess(req("POST", "/api/refresh", { origin: "null" }))?.status).toBe(403);
  });
});
