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
const FETCH_SCRIPT = resolve(PROJECT_ROOT, "scripts/cars-com-fetch.py");

function parseItem(item: any): RawListing | null {
  const vin = (item.vin ?? "").toUpperCase();
  if (!vin || vin.length !== 17) return null;

  return {
    vin,
    source: "cars.com",
    url: item.url ?? "",
    price: item.price ?? 0,
    mileage: item.mileage ?? 0,
    year: item.year ?? 0,
    trim: item.trim ?? "",
    exteriorColor: item.exteriorColor ?? "",
    interiorColor: item.interiorColor ?? "",
    seatCount: null,
    dealerName: item.dealer ?? "",
    dealerLocation: item.location ?? "",
    imageUrl: item.imageUrl ?? null,
    listedDate: null,
  };
}

/**
 * Scrapes Cars.com used Tesla Model X inventory (every trim) using a Python subprocess
 * (nodriver / undetected Chrome) to bypass Cars.com's bot detection.
 */
/** Injectable for tests: the command to run and the internal timeout. */
export interface CarsComDeps {
  cmd: string[];
  timeoutMs: number;
}

/** cars-com-fetch.py exit code for "stopped at a page or detail cap with more left". */
const EXIT_INCOMPLETE = 6;

/**
 * Exit codes from cars-com-fetch.py: 0 complete, 1 crashed, 2 blocked (search
 * or detail page), 3 a detail page failed, 5 search data missing, 6 stopped at
 * a cap with more left and nothing else failed (thrown as
 * ScraperIncompleteError). The fetcher's last "[Cars.com]" stderr line
 * ("FAILED: <reason>") goes into the error. Any non-zero exit throws here
 * after the streamed results were already handed on.
 */
export async function scrapeCarsCom(
  onProgress?: (msg: string) => void,
  onPartialResults?: (batch: RawListing[]) => void,
  deps: Partial<CarsComDeps> = {},
): Promise<RawListing[]> {
  const d: CarsComDeps = { cmd: ["python", FETCH_SCRIPT], timeoutMs: 295_000, ...deps };
  const msg = "[Cars.com] Launching Python scraper (nodriver)...";
  console.log(msg);
  onProgress?.(msg);

  const proc = Bun.spawn([...d.cmd, "--years", MODEL_YEAR_RANGE], {
    cwd: PROJECT_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
    ...SPAWN_GROUP,
  });

  // Internal timeout (295s) — kill subprocess tree (Python + Chrome children)
  // Outer timeout in refresh.ts is 325s (30s gap for process tree cleanup)
  let timedOut = false;
  // Settles once the whole process group is gone (Linux) or taskkill returned (Windows)
  let cleanup: Promise<void> = Promise.resolve();
  const timer = setTimeout(() => {
    timedOut = true;
    cleanup = killProcessTree(proc.pid);
    const tmsg = `[Cars.com] Timed out after ${d.timeoutMs / 1000}s — killed subprocess tree`;
    console.error(tmsg);
    onProgress?.(tmsg);
  }, d.timeoutMs);

  const results: RawListing[] = [];

  // Stream stderr line-by-line for real-time progress
  const stderrReader = proc.stderr.getReader();
  const stderrDecoder = new TextDecoder();
  let stderrBuf = "";
  let lastStderr = "";
  const stderrDone = (async () => {
    try {
      while (true) {
        const { done, value } = await stderrReader.read();
        if (done) break;
        stderrBuf += stderrDecoder.decode(value, { stream: true });
        let nlIdx;
        while ((nlIdx = stderrBuf.indexOf("\n")) !== -1) {
          const line = stderrBuf.slice(0, nlIdx).trim();
          stderrBuf = stderrBuf.slice(nlIdx + 1);
          if (line) {
            console.log(line);
            onProgress?.(line);
            if (line.startsWith("[Cars.com]")) lastStderr = line; // skip Python shutdown noise
          }
        }
      }
      if (stderrBuf.trim()) {
        console.log(stderrBuf.trim());
        onProgress?.(stderrBuf.trim());
        if (stderrBuf.trim().startsWith("[Cars.com]")) lastStderr = stderrBuf.trim();
      }
    } catch {}
  })();

  // Stream stdout and parse per-page results incrementally
  const stdoutReader = proc.stdout.getReader();
  const stdoutDecoder = new TextDecoder();
  const stdoutChunks: string[] = [];
  let stdoutBuf = "";
  const PAGE_START = "__CARSCOM_PAGE_RESULTS__";
  const PAGE_END = "__END_PAGE__";

  const stdoutDone = (async () => {
    try {
      while (true) {
        const { done, value } = await stdoutReader.read();
        if (done) break;
        stdoutChunks.push(stdoutDecoder.decode(value, { stream: true }));
        stdoutBuf = stdoutChunks.join("");

        let startIdx: number;
        while ((startIdx = stdoutBuf.indexOf(PAGE_START)) !== -1) {
          const endIdx = stdoutBuf.indexOf(PAGE_END, startIdx);
          if (endIdx === -1) break;

          const jsonStr = stdoutBuf.slice(startIdx + PAGE_START.length, endIdx);
          stdoutBuf = stdoutBuf.slice(endIdx + PAGE_END.length);
          stdoutChunks.length = 0;
          stdoutChunks.push(stdoutBuf);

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
            onProgress?.(`[Cars.com] Streaming: ${results.length} listings so far`);
          } catch (err) {
            console.error("[Cars.com] Failed to parse page results:", (err as Error).message);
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
      `[Cars.com] Timed out after ${d.timeoutMs / 1000}s with ${results.length} partial listings`,
    );
  }
  if (exitCode === EXIT_INCOMPLETE) {
    throw new ScraperIncompleteError(
      `[Cars.com] Stopped at a cap with more left after ${results.length} listings: ${lastStderr.slice(0, 200)}`,
    );
  }
  if (exitCode !== 0) {
    throw new Error(
      `[Cars.com] Fetcher exited with code ${exitCode} after ${results.length} listings: ${lastStderr.slice(0, 200)}`,
    );
  }

  // Check for final bulk marker (fallback if streaming yielded nothing)
  const FINAL_START = "__CARSCOM_RESULTS_START__";
  const FINAL_END = "__CARSCOM_RESULTS_END__";
  const finalStartIdx = stdoutBuf.indexOf(FINAL_START);
  const finalEndIdx = stdoutBuf.indexOf(FINAL_END);
  if (finalStartIdx !== -1 && finalEndIdx !== -1 && results.length === 0) {
    try {
      const jsonStr = stdoutBuf.slice(finalStartIdx + FINAL_START.length, finalEndIdx).trim();
      const items: any[] = JSON.parse(jsonStr);
      for (const item of items) {
        const parsed = parseItem(item);
        if (parsed) results.push(parsed);
      }
    } catch {}
  }

  if (results.length === 0) {
    console.log("[Cars.com] 0 listings");
  } else {
    console.log(`[Cars.com] Done — ${results.length} listings`);
  }

  return results;
}
