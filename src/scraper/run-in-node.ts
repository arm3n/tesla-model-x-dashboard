import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { ScraperIncompleteError, ScraperTimeoutError, type RawListing } from "./types.ts";
import { killProcessTree, endProcessGroup, SPAWN_GROUP } from "./process-util.ts";

// Compatible with both Bun (import.meta.dir) and Node.js (import.meta.url)
const __dir =
  typeof (import.meta as any).dir === "string"
    ? (import.meta as any).dir
    : dirname(fileURLToPath(import.meta.url));

const PROJECT_ROOT = resolve(__dir, "../..");
const RUNNER_SCRIPT = resolve(PROJECT_ROOT, "scripts/pw-scraper-runner.ts");

const MAX_RETRIES = 1;
const SUSPECT_DURATION_MS = 2000; // 0 results in under 2s is suspicious

/** Protocol shared with scripts/pw-scraper-runner.ts. */
export const PW_PAGE_START = "__PW_PAGE__";
export const PW_PAGE_END = "__PW_PAGE_END__";
export const PW_RESULTS_START = "__PW_RESULTS_START__";
export const PW_RESULTS_END = "__PW_RESULTS_END__";
/** Runner exit code for ScraperIncompleteError (a cap or a page rule left cars unread). */
export const PW_EXIT_INCOMPLETE = 6;

/**
 * The command that starts the runner: `node` runs the TypeScript file itself
 * (type stripping, Node 22.18+), so nothing is downloaded. Not `npx`: Bun.spawn
 * cannot start the `npx.cmd` shim in a server started outside a shell (ENOENT,
 * reproduced 2026-12-03).
 */
export function nodeRunnerCmd(scraperName: string): string[] {
  return ["node", RUNNER_SCRIPT, scraperName];
}

/** Injectable for tests: the command to run and the timeout. */
export interface NodeRunnerOpts {
  cmd: string[];
  timeoutMs: number;
  /** Retries after an error exit with no pages (default MAX_RETRIES). TrueCar passes 0. */
  retries?: number;
}

/**
 * Runs a scraper in a Node.js subprocess (node runs the TypeScript runner natively).
 * This is necessary because Bun cannot launch Playwright browsers and Bun's
 * TLS fingerprint is blocked by some sites. Only called from Bun.
 *
 * - stdout is read as it arrives; each per-page marker is forwarded through
 *   onPartialResults straight away, and every other stdout line goes to
 *   onProgress as it arrives (stderr stays console-only).
 * - A non-zero exit throws (exit 6 as ScraperIncompleteError). It is retried
 *   once only if no pages arrived, so pages are never forwarded twice.
 * - On timeout the whole process tree is killed and ScraperTimeoutError is
 *   thrown after the pages already forwarded.
 */
export async function runScraperInNode(
  scraperName: string,
  onPartialResults?: (batch: RawListing[]) => void,
  opts: Partial<NodeRunnerOpts> = {},
  onProgress?: (msg: string) => void,
): Promise<RawListing[]> {
  const out = (text: string) => logLines(text, onProgress);
  const o: NodeRunnerOpts = { cmd: nodeRunnerCmd(scraperName), timeoutMs: 55_000, ...opts };

  const maxRetries = o.retries ?? MAX_RETRIES;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const label = attempt > 0 ? `[${scraperName}] (retry ${attempt})` : `[${scraperName}]`;
    console.log(`${label} Delegating to Node.js subprocess...`);

    const startMs = Date.now();
    const proc = Bun.spawn(o.cmd, {
      cwd: PROJECT_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
      ...SPAWN_GROUP,
    });

    // Kill the whole tree (node -> browser) before the refresh-level timeout
    let timedOut = false;
    // Settles once the whole process group is gone (Linux) or taskkill returned (Windows)
    let cleanup: Promise<void> = Promise.resolve();
    const timer = setTimeout(() => {
      timedOut = true;
      cleanup = killProcessTree(proc.pid);
    }, o.timeoutMs);

    const streamed: RawListing[] = [];
    let stdoutBuf = "";
    let finalJson: string | null = null;

    // Pull complete page markers out of the buffer; log the other lines.
    const drain = (final: boolean) => {
      while (true) {
        const start = stdoutBuf.indexOf(PW_PAGE_START);
        const resStart = stdoutBuf.indexOf(PW_RESULTS_START);
        if (start !== -1 && (resStart === -1 || start < resStart)) {
          const end = stdoutBuf.indexOf(PW_PAGE_END, start);
          if (end === -1) break; // wait for the rest of this page
          out(stdoutBuf.slice(0, start));
          const json = stdoutBuf.slice(start + PW_PAGE_START.length, end);
          stdoutBuf = stdoutBuf.slice(end + PW_PAGE_END.length);
          try {
            const batch = JSON.parse(json) as RawListing[];
            if (batch.length > 0) {
              streamed.push(...batch);
              onPartialResults?.(batch);
            }
          } catch (err) {
            console.error(`${label} Failed to parse page marker: ${(err as Error).message}`);
          }
          continue;
        }
        if (resStart !== -1) {
          const resEnd = stdoutBuf.indexOf(PW_RESULTS_END, resStart);
          if (resEnd === -1) break;
          out(stdoutBuf.slice(0, resStart));
          finalJson = stdoutBuf.slice(resStart + PW_RESULTS_START.length, resEnd).trim();
          stdoutBuf = stdoutBuf.slice(resEnd + PW_RESULTS_END.length);
          continue;
        }
        // No marker in progress: log complete lines and keep the last partial
        // line (the runner starts every marker on a new line, so a marker
        // that is still arriving is always in that partial line).
        const nl = stdoutBuf.lastIndexOf("\n");
        if (final) { out(stdoutBuf); stdoutBuf = ""; }
        else if (nl !== -1) {
          out(stdoutBuf.slice(0, nl));
          stdoutBuf = stdoutBuf.slice(nl + 1);
        }
        break;
      }
    };

    const stdoutDone = (async () => {
      const reader = proc.stdout.getReader();
      const dec = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          stdoutBuf += dec.decode(value, { stream: true });
          drain(false);
        }
      } catch {}
      drain(true);
    })();
    const stderrDone = new Response(proc.stderr).text().catch(() => "");

    const [, stderr] = await Promise.all([stdoutDone, stderrDone]);
    const exitCode = await proc.exited;
    clearTimeout(timer);
    // Whatever the exit, the source has not stopped until its whole process group is gone
    await cleanup;
    await endProcessGroup(proc.pid);
    const durationMs = Date.now() - startMs;

    logLines(stderr);
    const errTail = stderr.trim().slice(-300);

    if (timedOut) {
      // Report the timeout only after every child (Chrome included) has stopped
      await cleanup;
      throw new ScraperTimeoutError(
        `Subprocess timed out after ${o.timeoutMs / 1000}s with ${streamed.length} partial listings`,
      );
    }

    if (exitCode !== 0) {
      if (exitCode === PW_EXIT_INCOMPLETE) {
        throw new ScraperIncompleteError(`Incomplete after ${streamed.length} listings: ${errTail}`);
      }
      if (attempt < maxRetries && streamed.length === 0) {
        console.log(`${label} Subprocess exited with code ${exitCode}, retrying...`);
        continue;
      }
      throw new Error(`Subprocess exited with code ${exitCode} after ${streamed.length} listings: ${errTail}`);
    }

    // Pages were streamed: they are the result (the final block repeats them).
    if (streamed.length > 0) return streamed;

    if (finalJson === null) {
      if (attempt < maxRetries) {
        console.log(`${label} No result markers in output, retrying...`);
        continue;
      }
      throw new Error(`No result markers in subprocess output. stderr tail: ${errTail}`);
    }

    let results: RawListing[];
    try {
      results = JSON.parse(finalJson) as RawListing[];
    } catch (err) {
      if (attempt < maxRetries) {
        console.log(`${label} Failed to parse JSON, retrying...`);
        continue;
      }
      throw new Error(`Failed to parse subprocess JSON: ${(err as Error).message}`);
    }

    // 0 results in under 2s is suspicious — likely a silent failure
    if (results.length === 0 && durationMs < SUSPECT_DURATION_MS) {
      if (attempt < maxRetries) {
        console.log(`${label} 0 results in ${durationMs}ms (suspicious), retrying...`);
        continue;
      }
      throw new Error(`0 results in ${durationMs}ms — likely failed silently`);
    }

    return results;
  }

  // Unreachable, but satisfy TypeScript
  return [];
}

function logLines(text: string, onProgress?: (msg: string) => void) {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const msg = line.trimEnd();
    console.log(msg);
    onProgress?.(msg);
  }
}
