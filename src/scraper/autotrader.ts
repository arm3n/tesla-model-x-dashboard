import { ScraperIncompleteError, ScraperTimeoutError, type RawListing } from "./types.ts";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { killProcessTree, endProcessGroup, SPAWN_GROUP } from "./process-util.ts";
import { MODEL_YEAR_RANGE } from "./model-years.ts";

const __dir =
  typeof (import.meta as any).dir === "string"
    ? (import.meta as any).dir
    : dirname(fileURLToPath(import.meta.url));

const PROJECT_ROOT = resolve(__dir, "../..");
const FETCH_SCRIPT = resolve(PROJECT_ROOT, "scripts/autotrader-fetch.py");
const REMOTE_SCRIPT = resolve(PROJECT_ROOT, "scripts/remote-run.py");

/**
 * The default fetcher command. AUTOTRADER_REMOTE=nas (hosted server) runs the
 * fetch on the home NAS runner through scripts/remote-run.py, which relays the
 * fetcher's own stdout, stderr and exit code; any other non-empty value is
 * reported and ignored.
 */
export function defaultAutotraderCmd(env: Record<string, string | undefined> = process.env): string[] {
  const mode = env.AUTOTRADER_REMOTE ?? "";
  if (mode === "nas") return ["python", REMOTE_SCRIPT];
  if (mode !== "") console.warn(`[Autotrader] AUTOTRADER_REMOTE=${JSON.stringify(mode.slice(0, 40))} not recognised; running locally`);
  return ["python", FETCH_SCRIPT];
}

const VIN_RE = /^(7SAX|5YJX)[A-HJ-NPR-Z0-9]{13}$/;
const ACCIDENT = new Set(["clean", "accident", "unknown"]);

/** One record of autotrader-fetch.py (see its record()) as a RawListing, or null. */
export function parseItem(item: any): RawListing | null {
  const vin = (typeof item?.vin === "string" ? item.vin : "").toUpperCase();
  if (!VIN_RE.test(vin)) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    vin,
    source: "autotrader",
    url: str(item.url),
    price: num(item.price),
    mileage: num(item.mileage),
    year: num(item.year),
    trim: str(item.trim),
    exteriorColor: str(item.exteriorColor),
    interiorColor: str(item.interiorColor),
    seatCount: null,
    dealerName: str(item.dealer),
    dealerLocation: str(item.location),
    imageUrl: typeof item.imageUrl === "string" && item.imageUrl ? item.imageUrl : null,
    listedDate: null,
    titleStatus: typeof item.titleStatus === "string" ? item.titleStatus : null,
    accidentHistory: ACCIDENT.has(item.accidentHistory) ? item.accidentHistory : "unknown",
  };
}

/** Injectable for tests: the command to run and the internal timeout. */
export interface AutotraderDeps {
  cmd: string[];
  timeoutMs: number;
}

/** autotrader-fetch.py exit codes the wrapper maps to their own errors. */
const EXIT_INCOMPLETE = 6;
const EXIT_TIMEOUT = 7;

/**
 * Scrapes Autotrader through autotrader-fetch.py (nodriver), which reads the
 * search page's own data. Exit codes: 0 complete, 1 crashed, 2 blocked, 4
 * pagination not honoured or a page without results, 5 page data missing, 6
 * stopped at the page cap with more left (ScraperIncompleteError), 7 the
 * fetcher's own timeout (ScraperTimeoutError). Any other non-zero exit throws
 * with the fetcher's last "[Autotrader]" stderr line, after the streamed pages
 * were handed on.
 */
export async function scrapeAutotrader(
  onProgress?: (msg: string) => void,
  onPartialResults?: (batch: RawListing[]) => void,
  deps: Partial<AutotraderDeps> = {},
): Promise<RawListing[]> {
  const d: AutotraderDeps = { cmd: deps.cmd ?? defaultAutotraderCmd(), timeoutMs: 500_000, ...deps };
  const msg = "[Autotrader] Launching Python scraper (nodriver)...";
  console.log(msg);
  onProgress?.(msg);

  const proc = Bun.spawn([...d.cmd, "--years", MODEL_YEAR_RANGE], {
    cwd: PROJECT_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
    ...SPAWN_GROUP,
  });

  // Internal timeout (500 s) kills the process tree (Python + Chrome). The
  // fetcher's own --timeout (480 s) fires first; refresh.ts allows 530 s.
  let timedOut = false;
  // Settles once the whole process group is gone (Linux) or taskkill returned (Windows)
  let cleanup: Promise<void> = Promise.resolve();
  const timer = setTimeout(() => {
    timedOut = true;
    cleanup = killProcessTree(proc.pid);
    const tmsg = `[Autotrader] Timed out after ${d.timeoutMs / 1000}s — killed subprocess tree`;
    console.error(tmsg);
    onProgress?.(tmsg);
  }, d.timeoutMs);

  const results: RawListing[] = [];

  const stderrReader = proc.stderr.getReader();
  const stderrDecoder = new TextDecoder();
  let stderrBuf = "";
  let lastStderr = "";
  const takeLine = (line: string) => {
    if (!line) return;
    console.log(line);
    onProgress?.(line);
    if (line.startsWith("[Autotrader]")) lastStderr = line; // skip Python shutdown noise
  };
  const stderrDone = (async () => {
    try {
      while (true) {
        const { done, value } = await stderrReader.read();
        if (done) break;
        stderrBuf += stderrDecoder.decode(value, { stream: true });
        let nl;
        while ((nl = stderrBuf.indexOf("\n")) !== -1) {
          takeLine(stderrBuf.slice(0, nl).trim());
          stderrBuf = stderrBuf.slice(nl + 1);
        }
      }
      takeLine(stderrBuf.trim());
    } catch {}
  })();

  const stdoutReader = proc.stdout.getReader();
  const stdoutDecoder = new TextDecoder();
  let stdoutBuf = "";
  const PAGE_START = "__AUTOTRADER_PAGE__";
  const PAGE_END = "__END_PAGE__";
  const stdoutDone = (async () => {
    try {
      while (true) {
        const { done, value } = await stdoutReader.read();
        if (done) break;
        stdoutBuf += stdoutDecoder.decode(value, { stream: true });
        let startIdx: number;
        while ((startIdx = stdoutBuf.indexOf(PAGE_START)) !== -1) {
          const endIdx = stdoutBuf.indexOf(PAGE_END, startIdx);
          if (endIdx === -1) break;
          const jsonStr = stdoutBuf.slice(startIdx + PAGE_START.length, endIdx);
          stdoutBuf = stdoutBuf.slice(endIdx + PAGE_END.length);
          try {
            const items: any[] = JSON.parse(jsonStr);
            const batch: RawListing[] = [];
            for (const item of items) {
              const parsed = parseItem(item);
              if (parsed) {
                results.push(parsed);
                batch.push(parsed);
              }
            }
            if (batch.length > 0) onPartialResults?.(batch);
            onProgress?.(`[Autotrader] Streaming: ${results.length} listings so far`);
          } catch (err) {
            console.error("[Autotrader] Failed to parse page results:", (err as Error).message);
          }
        }
      }
    } catch {}
  })();

  await Promise.all([stderrDone, stdoutDone]);
  const exitCode = await proc.exited;
  clearTimeout(timer);
  // Whatever the exit, the source has not stopped until its whole process group is gone
  await cleanup;
  await endProcessGroup(proc.pid);

  if (timedOut) {
    // Report the timeout only after every child (Chrome included) has stopped
    await cleanup;
    throw new ScraperTimeoutError(
      `[Autotrader] Timed out after ${d.timeoutMs / 1000}s with ${results.length} partial listings`,
    );
  }
  if (exitCode === EXIT_TIMEOUT) {
    throw new ScraperTimeoutError(
      `[Autotrader] Fetcher timed out after ${results.length} listings: ${lastStderr.slice(0, 200)}`,
    );
  }
  if (exitCode === EXIT_INCOMPLETE) {
    throw new ScraperIncompleteError(
      `[Autotrader] Stopped at the page cap with more left after ${results.length} listings: ${lastStderr.slice(0, 200)}`,
    );
  }
  if (exitCode !== 0) {
    throw new Error(
      `[Autotrader] Fetcher exited with code ${exitCode} after ${results.length} listings: ${lastStderr.slice(0, 200)}`,
    );
  }

  console.log(results.length === 0 ? "[Autotrader] 0 listings" : `[Autotrader] Done — ${results.length} listings`);
  return results;
}
