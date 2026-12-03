import { ScraperTimeoutError, type RawListing } from "./types.ts";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { killProcessTree, endProcessGroup, SPAWN_GROUP } from "./process-util.ts";
import { MODEL_YEAR_RANGE } from "./model-years.ts";

const __dir =
  typeof (import.meta as any).dir === "string"
    ? (import.meta as any).dir
    : dirname(fileURLToPath(import.meta.url));

const PROJECT_ROOT = resolve(__dir, "../..");
const FETCH_SCRIPT = resolve(PROJECT_ROOT, "scripts/edmunds-fetch.py");

function parseItem(item: any): RawListing | null {
  const vin = (item.vin ?? "").toUpperCase();
  if (!vin || vin.length !== 17) return null;

  const price = item.price ?? 0;
  const mileage = item.mileage ?? 0;
  const year = item.year ?? 0;
  const trim = item.trim ?? "";

  const extColor = item.exteriorColor ?? item.exteriorGenericColor ?? "";
  const intColor = item.interiorColor ?? item.interiorGenericColor ?? "";

  const dealerCity = item.dealerCity ?? "";
  const dealerState = item.dealerState ?? "";
  const dealerLocation = dealerCity && dealerState
    ? `${dealerCity}, ${dealerState}`
    : dealerCity || dealerState;

  // Build Edmunds VDP URL (canonical format: /tesla/model-x/{year}/vin/{VIN}/)
  const listingUrl = year
    ? `https://www.edmunds.com/tesla/model-x/${year}/vin/${vin}/`
    : `https://www.edmunds.com/tesla/model-x/inventory/?vin=${vin}`;

  // Map history fields. Edmunds dropped salvageHistory/lemonHistory/noAccidents
  // (late 2026); the fallbacks read titleDescription and accidentText only when
  // the old fields are absent.
  let titleStatus: string | null = null;
  if (item.cleanTitle === true) titleStatus = "clean";
  else if (item.salvageHistory === true) titleStatus = "salvage";
  else if (item.lemonHistory === true) titleStatus = "lemon";
  else if (item.cleanTitle === false && /lemon/i.test(String(item.titleDescription ?? ""))) titleStatus = "lemon";
  else if (item.cleanTitle === false) titleStatus = "branded";

  let accidentHistory: "clean" | "accident" | "unknown" = "unknown";
  if (item.noAccidents === true) accidentHistory = "clean";
  else if (item.noAccidents === false) accidentHistory = "accident";
  else if (item.accidentText !== null && item.accidentText !== undefined && /^\d+$/.test(String(item.accidentText))) {
    accidentHistory = Number(item.accidentText) === 0 ? "clean" : "accident";
  }

  // Listed date from epoch ms
  const listedEpoch = item.listedSince ?? item.firstPublishedDate ?? null;
  const listedDate = listedEpoch
    ? new Date(listedEpoch).toISOString()
    : null;

  return {
    vin,
    source: "edmunds",
    url: listingUrl,
    price,
    mileage,
    year,
    trim,
    exteriorColor: extColor,
    interiorColor: intColor,
    seatCount: item.numberOfSeats ?? null,
    dealerName: item.dealerName ?? "",
    dealerLocation,
    imageUrl: item.imageUrl ?? null,
    listedDate,
    titleStatus,
    accidentHistory,
  };
}

/**
 * Scrapes Edmunds used Model X inventory using a Python subprocess
 * (nodriver / undetected Chrome) to bypass Akamai Bot Manager.
 * Extracts rich data from the page state (__PRELOADED_STATE__, now
 * window.EDM.preloadedState) across paginated results.
 */
/**
 * Edmunds' internal timeout. The fetcher reads every page the site reports
 * (no page cap), so only this time bounds it. Measured 2026-12-03: 329 cars
 * over 16 pages at about 17 s a page, about 20 + 15 x 17 = 275 s, plus room
 * for block backoffs. About 24 pages fit at that pace (an estimate, not a cap).
 */
export const EDMUNDS_TIMEOUT_MS = 420_000;

/** Injectable for tests: the command to run and the internal timeout. */
export interface EdmundsDeps {
  cmd: string[];
  timeoutMs: number;
}

/**
 * Exit codes from edmunds-fetch.py: 0 complete, 1 crashed, 2 blocked, 4 pages
 * lost (no Next link, a no-new-items stall or a short count), 5 a page had no
 * state. The fetcher's last "[Edmunds]" stderr line ("FAILED: <reason>") goes
 * into the error. Any non-zero exit throws here after the streamed pages were
 * already handed on.
 */
export async function scrapeEdmunds(
  onProgress?: (msg: string) => void,
  onPartialResults?: (batch: RawListing[]) => void,
  deps: Partial<EdmundsDeps> = {},
): Promise<RawListing[]> {
  const d: EdmundsDeps = { cmd: ["python", FETCH_SCRIPT], timeoutMs: EDMUNDS_TIMEOUT_MS, ...deps };
  const msg = "[Edmunds] Launching Python scraper (nodriver)...";
  console.log(msg);
  onProgress?.(msg);

  const proc = Bun.spawn([...d.cmd, "--years", MODEL_YEAR_RANGE], {
    cwd: PROJECT_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
    ...SPAWN_GROUP,
  });

  // Internal timeout — kill subprocess tree (Python + Chrome children)
  let timedOut = false;
  // Settles once the whole process group is gone (Linux) or taskkill returned (Windows)
  let cleanup: Promise<void> = Promise.resolve();
  const timer = setTimeout(() => {
    timedOut = true;
    cleanup = killProcessTree(proc.pid);
    const tmsg = `[Edmunds] Timed out after ${d.timeoutMs / 1000}s — killed subprocess tree`;
    console.error(tmsg);
    onProgress?.(tmsg);
  }, d.timeoutMs);

  // Incrementally collect results from per-page streaming markers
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
            if (line.startsWith("[Edmunds]")) lastStderr = line; // skip Python shutdown noise
          }
        }
      }
      if (stderrBuf.trim()) {
        console.log(stderrBuf.trim());
        onProgress?.(stderrBuf.trim());
        if (stderrBuf.trim().startsWith("[Edmunds]")) lastStderr = stderrBuf.trim();
      }
    } catch {}
  })();

  // Stream stdout and parse per-page results incrementally
  const stdoutReader = proc.stdout.getReader();
  const stdoutDecoder = new TextDecoder();
  const stdoutChunks: string[] = [];
  let stdoutBuf = "";
  const PAGE_START = "__EDMUNDS_PAGE_RESULTS__";
  const PAGE_END = "__END_PAGE__";

  const stdoutDone = (async () => {
    try {
      while (true) {
        const { done, value } = await stdoutReader.read();
        if (done) break;
        stdoutChunks.push(stdoutDecoder.decode(value, { stream: true }));
        stdoutBuf = stdoutChunks.join("");

        // Parse all complete page markers in the buffer
        let startIdx: number;
        while ((startIdx = stdoutBuf.indexOf(PAGE_START)) !== -1) {
          const endIdx = stdoutBuf.indexOf(PAGE_END, startIdx);
          if (endIdx === -1) break; // incomplete page, wait for more data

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
            onProgress?.(`[Edmunds] Streaming: ${results.length} listings so far`);
          } catch (err) {
            console.error("[Edmunds] Failed to parse page results:", (err as Error).message);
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
      `[Edmunds] Timed out after ${d.timeoutMs / 1000}s with ${results.length} partial listings`,
    );
  }
  if (exitCode !== 0) {
    throw new Error(
      `[Edmunds] Fetcher exited with code ${exitCode} after ${results.length} listings: ${lastStderr.slice(0, 200)}`,
    );
  }

  // Also check for the final bulk marker (backward compat)
  const FINAL_START = "__EDMUNDS_RESULTS_START__";
  const FINAL_END = "__EDMUNDS_RESULTS_END__";
  const finalStartIdx = stdoutBuf.indexOf(FINAL_START);
  const finalEndIdx = stdoutBuf.indexOf(FINAL_END);
  if (finalStartIdx !== -1 && finalEndIdx !== -1) {
    try {
      const jsonStr = stdoutBuf.slice(finalStartIdx + FINAL_START.length, finalEndIdx).trim();
      const items: any[] = JSON.parse(jsonStr);
      // Only use final results if streaming yielded nothing (fallback)
      if (results.length === 0) {
        for (const item of items) {
          const parsed = parseItem(item);
          if (parsed) results.push(parsed);
        }
      }
    } catch {}
  }

  if (results.length === 0) {
    console.log("[Edmunds] 0 listings");
  } else {
    console.log(`[Edmunds] Done — ${results.length} listings`);
  }

  return results;
}

export type VdpOutcome = "found" | "not_found" | "blocked" | "unchecked";

export interface VdpResult {
  listings: RawListing[];
  outcomes: Map<string, VdpOutcome>;
  /** The fetcher was killed at the timeout (takes precedence over `error`). */
  timedOut?: boolean;
  /** Why the run failed: spawn failure, timeout, or a non-zero exit's last stderr line. */
  error?: string;
}

/** Injectable for tests: the command to run and the timeout. */
export interface VdpDeps {
  cmd: string[];
  timeoutMs: number;
}

const RESULT_START = "__VDP_RESULT__";
const NOTFOUND_START = "__VDP_NOTFOUND__";
const BLOCKED_START = "__VDP_BLOCKED__";
const MARKER_END = "__END_VDP__";

/**
 * Turns the fetcher's stdout into listings plus one outcome per requested VIN.
 * Every requested VIN starts "unchecked" and changes only on a complete marker
 * for that exact VIN, so a timeout, crash or early exit leaves the rest
 * unchecked. Rows for VINs that were not requested are dropped.
 */
export function parseVdpOutput(requestedVins: string[], stdout: string): VdpResult {
  const outcomes = new Map<string, VdpOutcome>();
  for (const v of requestedVins) outcomes.set(v.toUpperCase(), "unchecked");
  const listings: RawListing[] = [];
  const markers = [RESULT_START, NOTFOUND_START, BLOCKED_START];

  let pos = 0;
  while (true) {
    let next = -1;
    let marker = "";
    for (const m of markers) {
      const i = stdout.indexOf(m, pos);
      if (i !== -1 && (next === -1 || i < next)) { next = i; marker = m; }
    }
    if (next === -1) break;
    const endIdx = stdout.indexOf(MARKER_END, next);
    if (endIdx === -1) break; // incomplete trailing marker (killed mid-write)
    const payload = stdout.slice(next + marker.length, endIdx);
    pos = endIdx + MARKER_END.length;

    if (marker === RESULT_START) {
      try {
        const parsed = parseItem(JSON.parse(payload));
        if (parsed && outcomes.has(parsed.vin)) {
          listings.push(parsed);
          outcomes.set(parsed.vin, "found");
        }
      } catch (err) {
        console.error("[Edmunds VDP] Parse error:", (err as Error).message);
      }
    } else {
      const vin = payload.trim().toUpperCase();
      if (outcomes.has(vin) && outcomes.get(vin) !== "found") {
        outcomes.set(vin, marker === NOTFOUND_START ? "not_found" : "blocked");
      }
    }
  }
  return { listings, outcomes };
}

/**
 * Batch-scrape Edmunds per-VIN search pages using nodriver (undetected Chrome).
 * Opens ONE browser session and checks each VIN. Returns the listings found and
 * an outcome per VIN: found, not_found (Edmunds search came back empty),
 * blocked, or unchecked (no marker: timeout, crash or early exit).
 */
export async function scrapeEdmundsVdp(
  vins: { vin: string; year: number }[],
  onProgress?: (msg: string) => void,
  deps: Partial<VdpDeps> = {},
): Promise<VdpResult> {
  const requested = vins.map(v => v.vin.toUpperCase());
  if (vins.length === 0) return { listings: [], outcomes: new Map() };

  const VDP_SCRIPT = resolve(PROJECT_ROOT, "scripts/edmunds-vdp-fetch.py");
  const d: VdpDeps = { cmd: ["python", VDP_SCRIPT], timeoutMs: 120_000, ...deps };
  const args = vins.map(v => `${v.vin}:${v.year}`);
  const msg = `[Edmunds VDP] Launching nodriver for ${vins.length} VIN(s)...`;
  console.log(msg);
  onProgress?.(msg);

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([...d.cmd, ...args], {
      cwd: PROJECT_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
      ...SPAWN_GROUP,
    });
  } catch (err) {
    const error = `Could not start fetcher: ${String(err).slice(0, 200)}`;
    onProgress?.(`[Edmunds VDP] ${error}`);
    return { ...parseVdpOutput(requested, ""), error };
  }

  // Timeout — kill subprocess tree (Python + Chrome children)
  let timedOut = false;
  // Settles once the whole process group is gone (Linux) or taskkill returned (Windows)
  let cleanup: Promise<void> = Promise.resolve();
  const timeoutMsg = `Timed out after ${d.timeoutMs / 1000}s`;
  const timer = setTimeout(() => {
    timedOut = true;
    cleanup = killProcessTree(proc.pid);
    const tmsg = `[Edmunds VDP] ${timeoutMsg} — killed subprocess tree`;
    console.error(tmsg);
    onProgress?.(tmsg);
  }, d.timeoutMs);
  let lastStderr = "";

  // Stream stderr for progress
  const stderrReader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  const stderrDecoder = new TextDecoder();
  let stderrBuf = "";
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
            lastStderr = line;
            console.log(line);
            onProgress?.(line);
          }
        }
      }
      if (stderrBuf.trim()) {
        lastStderr = stderrBuf.trim();
        console.log(stderrBuf.trim());
        onProgress?.(stderrBuf.trim());
      }
    } catch {}
  })();

  // Collect stdout; markers are parsed once the process ends
  const stdoutReader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const stdoutDecoder = new TextDecoder();
  let stdout = "";
  const stdoutDone = (async () => {
    try {
      while (true) {
        const { done, value } = await stdoutReader.read();
        if (done) break;
        stdout += stdoutDecoder.decode(value, { stream: true });
      }
    } catch {}
  })();

  await Promise.all([stderrDone, stdoutDone]);
  const exitCode = await proc.exited;
  clearTimeout(timer);
  // Whatever the exit, the source has not stopped until its whole process group is gone
  await cleanup;
  await endProcessGroup(proc.pid);

  const result: VdpResult = parseVdpOutput(requested, stdout);
  if (timedOut) {
    // Report the timeout only after every child (Chrome included) has stopped
    await cleanup;
    result.timedOut = true;
    result.error = timeoutMsg;
  } else if (exitCode !== 0) {
    result.error = (lastStderr || `fetcher exited with code ${exitCode}`).slice(0, 200);
  }
  const unchecked = [...result.outcomes.values()].filter(o => o === "unchecked").length;
  const summary = timedOut
    ? `[Edmunds VDP] Timed out: ${result.listings.length} found, ${unchecked} unchecked`
    : `[Edmunds VDP] Done — ${result.listings.length}/${vins.length} VINs fetched`;
  console.log(summary);

  return result;
}
