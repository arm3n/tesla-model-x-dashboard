// Car-site proxy (hosted server only): scripts/proxy_args.py gives Chrome the
// proxy flags only for an http://127.0.0.1:<port> SCRAPER_PROXY, and every
// browser launch in scripts/*.py uses it. No network, no Chrome.
import { describe, test, expect } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";

const SCRIPTS = resolve(import.meta.dir, "../scripts");
const HELPER = join(SCRIPTS, "proxy_args.py");

function run(value: string | undefined, bypass?: string) {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  delete env.SCRAPER_PROXY;
  delete env.AT_RUNNER_BYPASS_LOOPBACK;
  if (value !== undefined) env.SCRAPER_PROXY = value;
  if (bypass !== undefined) env.AT_RUNNER_BYPASS_LOOPBACK = bypass;
  const p = Bun.spawnSync(["python", "-I", HELPER], { env, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, args: JSON.parse(p.stdout.toString()) as string[], err: p.stderr.toString() };
}

describe("proxy_args.py", () => {
  test("unset or empty: no arguments, no message", () => {
    for (const v of [undefined, ""]) {
      const r = run(v);
      expect(r.code).toBe(0);
      expect(r.args).toEqual([]);
      expect(r.err).toBe("");
    }
  });

  test("a local relay address: proxy flag plus the WebRTC UDP rule", () => {
    const r = run("http://127.0.0.1:3128");
    expect(r.args).toEqual([
      "--proxy-server=http://127.0.0.1:3128",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    ]);
    expect(r.err).toBe("");
  });

  test("NAS runner (AT_RUNNER_BYPASS_LOOPBACK=1): adds <-loopback> so loopback and link-local go through the proxy too", () => {
    expect(run("http://127.0.0.1:3128", "1").args).toEqual([
      "--proxy-server=http://127.0.0.1:3128",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--proxy-bypass-list=<-loopback>",
    ]);
    for (const b of ["0", "true", ""]) expect(run("http://127.0.0.1:3128", b).args).toHaveLength(2);
    // no valid proxy: still no arguments at all
    for (const v of [undefined, "", "http://10.0.0.5:3128"]) expect(run(v, "1").args).toEqual([]);
  });

  test("anything else is ignored with one line", () => {
    for (const v of [
      "http://10.0.0.5:3128", "http://localhost:3128", "https://127.0.0.1:3128", "socks5://127.0.0.1:1080",
      "http://127.0.0.1", "http://127.0.0.1:0", "http://127.0.0.1:99999", "http://127.0.0.1:3128/",
      "http://user:pw@127.0.0.1:3128", " http://127.0.0.1:3128",
      "http://127.0.0.1:3128\n", "http://127.0.0.1:03128",
    ]) {
      const r = run(v);
      expect(r.code).toBe(0);
      expect(r.args).toEqual([]);
      expect(r.err.trim().split("\n").length).toBe(1);
      expect(r.err).toContain("SCRAPER_PROXY ignored");
    }
  });
});

describe("every browser launch uses the proxy arguments", () => {
  test("each uc.start( call in scripts/*.py passes proxy_args()", () => {
    const calls: string[] = [];
    for (const f of readdirSync(SCRIPTS).filter((n) => n.endsWith(".py"))) {
      const src = readFileSync(join(SCRIPTS, f), "utf8");
      for (const line of src.split(/\r?\n/)) if (line.includes("uc.start(")) calls.push(`${f}: ${line.trim()}`);
    }
    expect(calls.length).toBe(6);
    for (const c of calls) expect(c).toContain("browser_args=");
    for (const c of calls) expect(c).toMatch(/proxy_args\(\)\)\)?$/);
    // the minimized Autotrader launch keeps its own arguments
    expect(calls.some((c) => c.includes("MINIMIZED_ARGS + proxy_args()"))).toBe(true);
  });

  test("the five fetch scripts import the helper from their own folder", () => {
    const fetchers = readdirSync(SCRIPTS).filter((n) => n.endsWith("-fetch.py"));
    expect(fetchers.sort()).toEqual(["autotrader-fetch.py", "cars-com-fetch.py", "edmunds-fetch.py", "edmunds-vdp-fetch.py", "tesla-fetch.py"]);
    for (const f of fetchers) {
      const src = readFileSync(join(SCRIPTS, f), "utf8");
      expect(src).toContain("sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))");
      expect(src).toContain("from proxy_args import proxy_args");
    }
  });
});

// docker/start.sh's proxy branch is tested by tests/start-sh-proxy.stub.sh, which needs Linux,
// python3 and root (fixed /tmp and /data paths): run it in a disposable container with
// RUN_START_SH_STUB=1, e.g. docker run --rm --network none -v "$PWD":/repo:ro python:3 sh /repo/tests/start-sh-proxy.stub.sh
describe.skipIf(process.env.RUN_START_SH_STUB !== "1")("docker/start.sh proxy branch (stub programs)", () => {
  test("all cases pass", () => {
    const p = Bun.spawnSync(["sh", resolve(import.meta.dir, "start-sh-proxy.stub.sh")], { stdout: "pipe", stderr: "pipe" });
    expect(p.stdout.toString()).toContain("RESULT: 0 failed");
    expect(p.exitCode).toBe(0);
  }, 120_000);
});
