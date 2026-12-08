import { scrapeMarketCheck } from "../src/scraper/marketcheck.ts";
import { scrapeCarsCom } from "../src/scraper/cars-com.ts";
import { scrapeCarGurus } from "../src/scraper/cargurus.ts";
import { scrapeTesla } from "../src/scraper/tesla.ts";
import { scrapeTrueCar, TRUECAR_RUNNER_TIMEOUT_MS } from "../src/scraper/truecar.ts";
import { scrapeAutotrader } from "../src/scraper/autotrader.ts";
import { scrapeEbayMotors } from "../src/scraper/ebay-motors.ts";
import { scrapeEdmunds, scrapeEdmundsVdp, EDMUNDS_TIMEOUT_MS, type VdpResult } from "../src/scraper/edmunds.ts";
import { scrapeAutoDev } from "../src/scraper/auto-dev.ts";
import { normalize } from "../src/normalize.ts";
import {
  upsertListings,
  getFilteredListings,
  getExistingListingsMap,
  insertScraperLog,
  applyEnrichmentCache,
  applyListingOverrides,
  markPossiblySold,
  clearPossiblySold,
} from "../src/db.ts";
import { ScraperIncompleteError, ScraperTimeoutError, type RawListing } from "../src/scraper/types.ts";

export type ProgressCallback = (msg: string) => void;
export type ScraperStatusCallback = (name: string, status: ScraperStatus) => void;

export interface ScraperStatus {
  status: "pending" | "running" | "done" | "timeout" | "error" | "incomplete" | "disabled";
  count: number;
  startedAt: number;
  finishedAt?: number;
  message?: string;
}

export interface RefreshStats {
  marketcheck: number;
  autoDev: number;
  tesla: number;
  autotrader: number;
  truecar: number;
  edmunds: number;
  ebay: number;
  carsCom: number;
  carGurus: number;
  total: number;
  filtered: number;
}

export interface ScraperDef {
  name: string;
  key: keyof Omit<RefreshStats, "total" | "filtered">;
  fn: (onProgress?: ProgressCallback, onPartialResults?: (batch: RawListing[]) => void) => Promise<RawListing[]>;
  timeout: number; // ms — per-scraper timeout ceiling
  /** false turns the source off: it is never run and is logged "disabled". Absent means enabled. */
  enabled?: boolean;
  /** Why the source is off, shown in the dashboard and stored in its log rows. */
  disabledReason?: string;
  /** The source drives a Chrome browser (nodriver); it counts against the browser limit. */
  browser?: true;
}

/** The reason a scraper is disabled ("Disabled" if none is given), or null when it is enabled. */
export function disabledReason(s: ScraperDef): string | null {
  return s.enabled === false ? s.disabledReason || "Disabled" : null;
}

/** Scraper key → API/UI source name (the names `/api/sources` and the dashboard use). */
export const SOURCE_NAME_MAP: Record<string, string> = {
  tesla: "tesla", marketcheck: "marketcheck", autoDev: "auto.dev",
  autotrader: "autotrader", truecar: "truecar", edmunds: "edmunds",
  ebay: "ebay", carsCom: "cars.com", carGurus: "cargurus",
};

export const SCRAPERS: ScraperDef[] = [
  { name: "Tesla Inventory", key: "tesla", fn: scrapeTesla, timeout: 180_000, browser: true },
  { name: "MarketCheck", key: "marketcheck", fn: scrapeMarketCheck, timeout: 120_000 },
  { name: "Auto.dev", key: "autoDev", fn: scrapeAutoDev, timeout: 180_000 },
  { name: "Autotrader", key: "autotrader", fn: scrapeAutotrader, timeout: 530_000, browser: true },
  // The runner's own kill (and its group cleanup) ends before this ceiling
  { name: "TrueCar", key: "truecar", fn: scrapeTrueCar, timeout: TRUECAR_RUNNER_TIMEOUT_MS + 15_000 },
  // 30 s above the fetcher's own timeout, for process tree cleanup (as Cars.com)
  { name: "Edmunds", key: "edmunds", fn: scrapeEdmunds, timeout: EDMUNDS_TIMEOUT_MS + 30_000, browser: true },
  { name: "eBay Motors", key: "ebay", fn: scrapeEbayMotors, timeout: 30_000 },
  { name: "Cars.com", key: "carsCom", fn: scrapeCarsCom, timeout: 325_000, browser: true },
  {
    name: "CarGurus", key: "carGurus", fn: scrapeCarGurus, timeout: 30_000,
    enabled: false,
    disabledReason: "Blocked by a DataDome captcha (search page 403 in a nodriver browser; scraper request 406; checked 2026-12-02)",
  },
];

/** Map from source key/name to the scraper key used in SCRAPERS */
const SOURCE_KEY_MAP: Record<string, string> = {
  marketcheck: "marketcheck",
  "auto.dev": "autoDev",
  autodev: "autoDev",
  "cars.com": "carsCom",
  carscom: "carsCom",
  cargurus: "carGurus",
  tesla: "tesla",
  truecar: "truecar",
  autotrader: "autotrader",
  ebay: "ebay",
  edmunds: "edmunds",
};

/** Outcome of one scraper run, used for logs and display only. */
export type ScraperOutcome = "success" | "empty" | "error" | "timeout" | "incomplete" | "disabled";

/**
 * Run one scraper with a timeout. Each scraper pushes results into a shared
 * array as they arrive, so a timeout still returns the partial results.
 * A rejection is "error", zero results is "empty", a timeout is "timeout".
 * A ScraperIncompleteError (page cap reached with pages left) is "incomplete".
 */
export function withTimeout(
  /** `isSettled()` turns true once a final status was sent; later progress must not overwrite it. */
  runScraper: (partialResults: RawListing[], isSettled: () => boolean) => Promise<RawListing[]>,
  name: string,
  ms: number,
  log: (msg: string) => void,
  onScraperStatus?: ScraperStatusCallback,
): Promise<{ results: RawListing[]; outcome: ScraperOutcome; error?: string; endMs: number; work: Promise<void> }> {
  const partialResults: RawListing[] = [];
  // The scraper's own run. A timeout returns before it ends; callers wait on
  // `work` (never rejects) so the job is not freed while it still runs.
  let work: Promise<void> = Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        const endMs = Date.now();
        log(`[${name}] Timed out after ${ms / 1000}s — returning ${partialResults.length} partial results`);
        onScraperStatus?.(name, { status: "timeout", count: partialResults.length, startedAt: 0, finishedAt: endMs, message: `Timed out after ${ms / 1000}s` });
        resolve({ results: [...partialResults], outcome: "timeout", error: `Timed out after ${ms / 1000}s`, endMs, work });
      }
    }, ms);
    const running = runScraper(partialResults, () => settled);
    work = running.then(() => undefined, () => undefined);
    running.then(
      (val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const endMs = Date.now();
          onScraperStatus?.(name, { status: "done", count: val.length, startedAt: 0, finishedAt: endMs });
          resolve({ results: val, outcome: val.length > 0 ? "success" : "empty", endMs, work });
        }
      },
      (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const endMs = Date.now();
          const msg = String(err).slice(0, 500);
          if (err instanceof ScraperIncompleteError) {
            log(`[${name}] Incomplete: ${msg.slice(0, 200)}`);
            onScraperStatus?.(name, { status: "incomplete", count: partialResults.length, startedAt: 0, finishedAt: endMs, message: msg.slice(0, 200) });
            resolve({ results: [...partialResults], outcome: "incomplete", error: msg, endMs, work });
            return;
          }
          if (err instanceof ScraperTimeoutError) {
            log(`[${name}] Timed out: ${msg.slice(0, 200)}`);
            onScraperStatus?.(name, { status: "timeout", count: partialResults.length, startedAt: 0, finishedAt: endMs, message: msg.slice(0, 200) });
            resolve({ results: [...partialResults], outcome: "timeout", error: msg, endMs, work });
            return;
          }
          log(`[${name}] Error: ${msg.slice(0, 200)}`);
          onScraperStatus?.(name, { status: "error", count: partialResults.length, startedAt: 0, finishedAt: endMs, message: msg.slice(0, 200) });
          resolve({ results: [...partialResults], outcome: "error", error: msg, endMs, work });
        }
      },
    );
  });
}

/**
 * How many browser sources may run at once. `BROWSER_CONCURRENCY` unset or
 * empty: no limit (returns null). A whole number >= 1: that many. Anything
 * else: 1, with a log line (the safe value for a small server).
 */
export function browserLimit(raw: string | undefined, log: (msg: string) => void): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const t = raw.trim();
  if (/^[0-9]+$/.test(t) && Number(t) >= 1) return Number(t);
  log(`BROWSER_CONCURRENCY="${t.slice(0, 20)}" is not a whole number of at least 1; running one browser source at a time`);
  return 1;
}

/** A counting gate: at most `limit` holders at once, served in the order they asked. */
export function slotGate(limit: number | null): { acquire: () => Promise<() => void> } {
  if (limit === null) return { acquire: async () => () => {} };
  let free = limit;
  const waiting: (() => void)[] = [];
  return {
    acquire: () => new Promise<() => void>((resolve) => {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        const next = waiting.shift();
        if (next) next();
        else free++;
      };
      const grant = () => resolve(release);
      if (free > 0) { free--; grant(); }
      else waiting.push(grant);
    }),
  };
}

/** How long a refresh waits for timed-out sources before it logs a warning. */
export const DRAIN_WARN_MS = 600_000;

/**
 * Wait until every source's own run has ended (no time limit). A source that
 * timed out may still be sending requests; the job stays open until it stops,
 * so the next refresh cannot overlap it. After `warnAfterMs` a warning names
 * the sources still running; the wait goes on.
 */
export async function waitForSources(
  runs: { name: string; work: Promise<void> }[],
  log: (msg: string) => void,
  warnAfterMs: number = DRAIN_WARN_MS,
): Promise<void> {
  const running = new Set<string>();
  const all = runs.map(({ name, work }) => {
    running.add(name);
    return work.then(() => { running.delete(name); });
  });
  // Let runs that have already ended clear themselves first
  await Promise.resolve();
  await Promise.resolve();
  if (running.size === 0) return;
  log(`Waiting for ${running.size} source(s) to stop: ${[...running].join(", ")}`);
  const warn = setTimeout(() => {
    log(`Warning: still waiting after ${Math.round(warnAfterMs / 60000)} min for: ${[...running].join(", ")}. New refreshes stay blocked until they stop.`);
  }, warnAfterMs);
  try {
    await Promise.all(all);
  } finally {
    clearTimeout(warn);
  }
  log("All sources stopped");
}

/** "N listings (P Plaid, L Long Range, U trim unknown)"; other trim labels count as unknown. */
export function trimSummary(listings: { trim: string }[]): string {
  const plaid = listings.filter((l) => l.trim === "Plaid").length;
  const lr = listings.filter((l) => l.trim === "Long Range").length;
  return `${listings.length} listings (${plaid} Plaid, ${lr} Long Range, ${listings.length - plaid - lr} trim unknown)`;
}

export interface RefreshOptions {
  /** Scraper table to run (tests inject stubs). Defaults to SCRAPERS. */
  scrapers?: ScraperDef[];
  /** When to warn while waiting for timed-out sources (tests). Defaults to DRAIN_WARN_MS. */
  drainWarnMs?: number;
  /** Browser limit (tests). Absent: from BROWSER_CONCURRENCY; null: no limit. */
  browserConcurrency?: number | null;
}

export async function refresh(
  onProgress?: ProgressCallback,
  onlySources?: string[],
  onScraperStatus?: ScraperStatusCallback,
  options: RefreshOptions = {},
): Promise<RefreshStats> {
  const log = (msg: string) => {
    console.log(msg);
    onProgress?.(msg);
  };

  log("Starting data refresh...");
  const start = Date.now();
  const allScrapers = options.scrapers ?? SCRAPERS;

  // Filter scrapers if specific sources requested, then set the disabled ones aside
  let selected = allScrapers;
  if (onlySources && onlySources.length > 0) {
    const allowedKeys = new Set(
      onlySources.map((s) => SOURCE_KEY_MAP[s.toLowerCase()] ?? s.toLowerCase())
    );
    selected = allScrapers.filter((s) => allowedKeys.has(s.key));
  }
  const activescrapers = selected.filter((s) => disabledReason(s) === null);
  const disabledSelected = selected.filter((s) => disabledReason(s) !== null);
  if (onlySources && onlySources.length > 0) {
    const enabledCount = allScrapers.filter((s) => disabledReason(s) === null).length;
    const names = activescrapers.map(s => s.name).join(", ");
    log(`Running ${activescrapers.length} of ${enabledCount} scrapers${names ? `: ${names}` : ""}`);
  }

  const refreshId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // A disabled source is never run: one log line, one "disabled" status and (below) one log row
  for (const s of disabledSelected) {
    const reason = disabledReason(s)!;
    log(`[${s.name}] Disabled: ${reason}. Skipped.`);
    onScraperStatus?.(s.name, { status: "disabled", count: 0, startedAt: Date.now(), message: reason });
  }

  // Initialize scraper status
  for (const s of activescrapers) {
    log(`Fetching from ${s.name}...`);
    onScraperStatus?.(s.name, { status: "pending", count: 0, startedAt: Date.now() });
  }

  // Browser sources wait for a free browser slot (server only, see BROWSER_CONCURRENCY);
  // the others start at once. A slot is freed only when the source's own run has ended.
  const limit = options.browserConcurrency !== undefined
    ? options.browserConcurrency
    : browserLimit(process.env.BROWSER_CONCURRENCY, log);
  const gate = slotGate(limit);
  if (limit !== null && activescrapers.some((s) => s.browser)) log(`Browser sources run at most ${limit} at a time`);

  // Run scrapers with per-source timing and per-scraper timeout. startMs is set
  // when the source really starts (after any wait for a browser slot).
  const scraperTimings: { scraper: ScraperDef; startMs: number }[] =
    activescrapers.map((s) => ({ scraper: s, startMs: Date.now() }));

  // Every started source's own run. The job ends only when all of them have
  // really stopped, also when saving fails: the server frees the job slot as
  // soon as this function returns or throws.
  const runs: { name: string; work: Promise<void> }[] = [];
  try {
    const results = await Promise.allSettled(
      scraperTimings.map(async (timing) => {
        const { scraper } = timing;
        const release = scraper.browser ? await gate.acquire() : () => {};
        timing.startMs = Date.now();
        onScraperStatus?.(scraper.name, { status: "running", count: 0, startedAt: Date.now() });
        let p: ReturnType<typeof withTimeout>;
        try {
          p = withTimeout(
          async (partialResults, isSettled) => {
            // After a timeout the scraper may keep running; its late progress
            // must not turn the final status back into "running".
            const r = await scraper.fn(
              (msg) => {
                log(msg);
                if (!isSettled()) onScraperStatus?.(scraper.name, { status: "running", count: partialResults.length, startedAt: 0, message: msg });
              },
              (batch) => {
                // Push streaming results into shared array as they arrive (timeout safety)
                partialResults.push(...batch);
                if (!isSettled()) onScraperStatus?.(scraper.name, { status: "running", count: partialResults.length, startedAt: 0 });
              },
            );
            // Push remaining results that weren't streamed (fetch-based scrapers)
            if (partialResults.length === 0) {
              partialResults.push(...r);
            }
            log(`${scraper.name}: ${r.length} listings found`);
            return r;
          },
          scraper.name,
          scraper.timeout,
          log,
          onScraperStatus,
        );
        } catch (err) {
          release();
          throw err;
        }
        const work = p.then((r) => r.work, () => undefined);
        work.then(release, release);
        runs.push({ name: scraper.name, work });
        return p;
      })
    );

    const stats: RefreshStats = {
      marketcheck: 0,
      autoDev: 0,
      tesla: 0,
      autotrader: 0,
      truecar: 0,
      edmunds: 0,
      ebay: 0,
      carsCom: 0,
      carGurus: 0,
      total: 0,
      filtered: 0,
    };

    const allRaw: RawListing[] = [];
    const rawByScraper: { scraper: ScraperDef; raw: RawListing[]; durationMs: number; status: ScraperOutcome; error?: string }[] = [];

    for (let i = 0; i < scraperTimings.length; i++) {
      const result = results[i]!;
      const { scraper, startMs } = scraperTimings[i]!;

      if (result.status === "fulfilled") {
        const { results: scraperResults, outcome, error, endMs } = result.value;
        const durationMs = endMs - startMs;
        stats[scraper.key] = scraperResults.length;
        allRaw.push(...scraperResults);
        rawByScraper.push({ scraper, raw: scraperResults, durationMs, status: outcome, error });
      } else {
        const durationMs = Date.now() - startMs;
        const errMsg = String(result.reason).slice(0, 500);
        log(`${scraper.name} failed: ${errMsg.slice(0, 100)}`);
        rawByScraper.push({ scraper, raw: [], durationMs, status: "error", error: errMsg });
      }
    }
    for (const scraper of disabledSelected) {
      rawByScraper.push({ scraper, raw: [], durationMs: 0, status: "disabled", error: disabledReason(scraper)! });
    }

    log(`Normalizing ${allRaw.length} raw listings...`);

    const existing = getExistingListingsMap();
    const normalized = await normalize(allRaw, existing);
    stats.total = normalized.length;
    log(`${normalized.length} unique listings after deduplication`);

    // Every Model X trim is stored; trim comes from the VIN (Plaid / Long Range)
    log(trimSummary(normalized));

    // Nothing is deactivated: cars not seen in this run simply keep their old
    // lastSeen and drop out of the default view after SEEN_WINDOW_DAYS.
    if (normalized.length > 0) {
      log("Saving to database...");
      upsertListings(normalized);

      // Fill blanks from cached enrichment data (dealer site data)
      applyEnrichmentCache();

      // Re-apply manual field overrides (user edits persist across refreshes)
      applyListingOverrides();
    } else {
      log("No listings returned; database left unchanged.");
    }

    // Filtered count comes from the final rows, using the dashboard's own filter
    const filteredVins = new Set(getFilteredListings().map(l => l.vin.toUpperCase()));
    stats.filtered = filteredVins.size;
    log(`${stats.filtered} listings match the dashboard filter`);

    // Per-source dedup count: VINs whose winning record came from that source
    const dedupBySource: Record<string, number> = {};
    for (const l of normalized) dedupBySource[l.source] = (dedupBySource[l.source] || 0) + 1;

    // Write scraper logs
    const ts = new Date().toISOString();
    for (const entry of rawByScraper) {
      const sourceName = SOURCE_NAME_MAP[entry.scraper.key] || entry.scraper.key;
      // Filtered count: only VINs this source returned in this run
      const returned = new Set(entry.raw.map(r => String(r.vin).toUpperCase()));
      let filteredCount = 0;
      for (const v of returned) if (filteredVins.has(v)) filteredCount++;
      insertScraperLog({
        refreshId,
        source: entry.scraper.name,
        status: entry.status,
        rawCount: entry.raw.length,
        dedupedCount: entry.status === "disabled" ? 0 : dedupBySource[sourceName] || 0,
        filteredCount,
        errorMessage: entry.error ?? null,
        durationMs: entry.durationMs,
        timestamp: ts,
        type: "refresh",
      });
    }

    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    log(`Refresh complete in ${elapsed}s`);

    return stats;
  } finally {
    await waitForSources(runs, log, options.drainWarnMs);
  }
}

export type EdmundsVdpRunner = (
  vins: { vin: string; year: number }[],
  onProgress?: (msg: string) => void,
) => Promise<VdpResult>;

/** Per-VIN re-check outcome. Only the Edmunds per-VIN check can say not_found. */
export type RecheckOutcome = "found" | "not_found" | "unchecked";

export interface RefreshVinsOptions {
  /** Scraper table to run (tests inject stubs). Defaults to SCRAPERS. */
  scrapers?: ScraperDef[];
  /** Edmunds per-VIN runner (tests inject a stub). Defaults to scrapeEdmundsVdp. */
  edmundsVdp?: EdmundsVdpRunner;
  /** When to warn while waiting for timed-out sources (tests). Defaults to DRAIN_WARN_MS. */
  drainWarnMs?: number;
  /** Browser limit (tests). Absent: from BROWSER_CONCURRENCY; null: no limit. */
  browserConcurrency?: number | null;
}

/**
 * Per-VIN re-scrape: fetches fresh data for specific VINs without running
 * the full paginated scrapers. For Edmunds, uses the per-VIN VDP fetcher.
 * For other sources, runs the full scraper and keeps the requested VINs.
 *
 * Each VIN gets one outcome:
 *  - found: some source returned it (clears any re-check note);
 *  - not_found: the Edmunds per-VIN search came back empty. This is the only
 *    path that writes the dated re-check note (possiblySold); it never hides;
 *  - unchecked: anything else. Other sources can swallow page errors or stop
 *    early, so their absence proves nothing and changes nothing.
 */
export async function refreshVins(
  vins: { vin: string; year: number; source: string }[],
  onProgress?: ProgressCallback,
  onScraperStatus?: ScraperStatusCallback,
  options: RefreshVinsOptions = {},
): Promise<{ updated: number; outcomes: Map<string, RecheckOutcome>; disabledVins: string[] }> {
  const log = (msg: string) => {
    console.log(msg);
    onProgress?.(msg);
  };
  const allScrapers = options.scrapers ?? SCRAPERS;
  const edmundsVdp: EdmundsVdpRunner = options.edmundsVdp ?? scrapeEdmundsVdp;
  // Sources already run one after another here. With a browser limit set, a
  // browser source that timed out must also have really stopped before the next starts.
  const limit = options.browserConcurrency !== undefined
    ? options.browserConcurrency
    : browserLimit(process.env.BROWSER_CONCURRENCY, log);

  // Group VINs by source key
  const bySource = new Map<string, { vin: string; year: number }[]>();
  for (const v of vins) {
    const key = SOURCE_KEY_MAP[v.source.toLowerCase()] ?? v.source.toLowerCase();
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key)!.push({ vin: v.vin, year: v.year });
  }

  const rescrapeId = `rescrape-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const allRaw: RawListing[] = [];
  const edmundsNotFound = new Set<string>();
  const logEntries: { scraper: string; sourceKey: string; requested: string[]; raw: RawListing[]; status: ScraperOutcome; durationMs: number; error?: string }[] = [];
  const sourceRuns: { name: string; work: Promise<void> }[] = [];
  try {

    // VINs asked of a disabled source, and of any source that is not disabled
    const disabledRequested = new Set<string>();
    const enabledRequested = new Set<string>();

    // Initialize scraper statuses (a disabled source gets only its "disabled" status)
    for (const [sourceKey] of bySource) {
      const scraper = allScrapers.find((s) => s.key === sourceKey);
      if (scraper && disabledReason(scraper) !== null) continue;
      const name = scraper?.name ?? sourceKey;
      onScraperStatus?.(name, { status: "pending", count: 0, startedAt: Date.now() });
    }

    for (const [sourceKey, sourceVins] of bySource) {
      const scraper = allScrapers.find((s) => s.key === sourceKey);
      const name = scraper?.name ?? sourceKey;
      const requested = sourceVins.map((v) => v.vin);
      const startMs = Date.now();

      // A disabled source is checked first, before any run and before the Edmunds branch
      const reason = scraper ? disabledReason(scraper) : null;
      if (reason !== null) {
        log(`[${name}] Disabled: ${reason}. Skipped ${requested.length} VIN(s).`);
        onScraperStatus?.(name, { status: "disabled", count: 0, startedAt: startMs, message: reason });
        logEntries.push({ scraper: name, sourceKey, requested, raw: [], status: "disabled", durationMs: 0, error: reason });
        for (const v of requested) disabledRequested.add(v.toUpperCase());
        continue;
      }
      for (const v of requested) enabledRequested.add(v.toUpperCase());
      onScraperStatus?.(name, { status: "running", count: 0, startedAt: startMs });

      if (sourceKey === "edmunds") {
        // Per-VIN Edmunds scrape via nodriver (bypasses Akamai)
        log(`[Edmunds] Re-scraping ${sourceVins.length} VIN(s) via VDP...`);
        let vdpCount = 0;
        const vinSet = new Set(requested.map((v) => v.toUpperCase()));
        try {
          const vdp = await edmundsVdp(sourceVins, (msg) => {
            log(msg);
            if (msg.includes("Got data for")) {
              vdpCount++;
              onScraperStatus?.(name, { status: "running", count: vdpCount, startedAt: startMs });
            }
          });
          // Keep only rows for exactly the VINs that were asked about
          const sourceRaw = vdp.listings.filter((r) => vinSet.has(String(r.vin).toUpperCase()));
          allRaw.push(...sourceRaw);
          for (const [vin, outcome] of vdp.outcomes) {
            if (outcome === "not_found" && vinSet.has(vin.toUpperCase())) edmundsNotFound.add(vin.toUpperCase());
          }
          const durationMs = Date.now() - startMs;
          // A VIN the fetcher never answered (blocked or unchecked) makes the run
          // incomplete; a timeout or failed run says so first.
          const byVin = new Map([...vdp.outcomes].map(([v, o]) => [v.toUpperCase(), o] as const));
          const notChecked = [...vinSet].filter((v) => {
            const o = byVin.get(v);
            return o !== "found" && o !== "not_found";
          }).length;
          let status: ScraperOutcome;
          let reason: string | undefined;
          if (vdp.timedOut) { status = "timeout"; reason = vdp.error ?? "Timed out"; }
          else if (vdp.error) { status = "error"; reason = vdp.error; }
          else if (notChecked > 0) { status = "incomplete"; reason = `${notChecked} of ${vinSet.size} VINs not checked`; }
          else status = sourceRaw.length > 0 ? "success" : "empty";
          const progress = status === "success" || status === "empty" ? "done" : status;
          onScraperStatus?.(name, { status: progress, count: sourceRaw.length, startedAt: startMs, finishedAt: Date.now(), message: reason });
          logEntries.push({ scraper: name, sourceKey, requested, raw: sourceRaw, status, durationMs, error: reason });
          log(`[Edmunds] VDP re-scrape: ${sourceRaw.length}/${sourceVins.length} VIN(s) updated`);
        } catch (err) {
          const durationMs = Date.now() - startMs;
          onScraperStatus?.(name, { status: "error", count: 0, startedAt: startMs, finishedAt: Date.now(), message: String(err).slice(0, 200) });
          logEntries.push({ scraper: name, sourceKey, requested, raw: [], status: "error", durationMs, error: String(err).slice(0, 200) });
          log(`[Edmunds] VDP error: ${err}`);
        }
      } else {
        if (!scraper) {
          log(`Unknown source: ${sourceKey}`);
          onScraperStatus?.(name, { status: "error", count: 0, startedAt: startMs, finishedAt: Date.now(), message: "Unknown source" });
          logEntries.push({ scraper: name, sourceKey, requested, raw: [], status: "error", durationMs: Date.now() - startMs, error: "Unknown source" });
          continue;
        }
        log(`[${scraper.name}] Running scraper for ${sourceVins.length} VIN(s)...`);
        const vinSet = new Set(requested.map((v) => v.toUpperCase()));
        const run = await withTimeout(
          async (partialResults) => {
            const r = await scraper.fn(log, (batch) => { partialResults.push(...batch); });
            if (partialResults.length === 0) partialResults.push(...r);
            return r;
          },
          scraper.name,
          scraper.timeout,
          log,
        );
        sourceRuns.push({ name: scraper.name, work: run.work });
        const matched = run.results.filter((r) => vinSet.has(String(r.vin).toUpperCase()));
        allRaw.push(...matched);
        const durationMs = run.endMs - startMs;
        const status: ScraperOutcome = run.outcome === "success" && matched.length === 0 ? "empty" : run.outcome;
        onScraperStatus?.(name, {
          status: run.outcome === "error" || run.outcome === "timeout" || run.outcome === "incomplete" ? run.outcome : "done",
          count: matched.length, startedAt: startMs, finishedAt: Date.now(), message: run.error,
        });
        logEntries.push({ scraper: name, sourceKey, requested, raw: matched, status, durationMs, error: run.error });
        log(`[${scraper.name}] Found ${matched.length}/${sourceVins.length} requested VIN(s)`);
        if (limit !== null && scraper.browser) await run.work;
      }
    }

    // One outcome per VIN. A sighting from any source wins over an Edmunds not_found.
    const foundVins = new Set(allRaw.map(r => String(r.vin).toUpperCase()));
    const outcomes = new Map<string, RecheckOutcome>();
    for (const v of vins) {
      const key = v.vin.toUpperCase();
      outcomes.set(v.vin, foundVins.has(key) ? "found" : edmundsNotFound.has(key) ? "not_found" : "unchecked");
    }
    // Unchecked only because the one source asked about it is disabled
    const isSkipped = (vin: string) => {
      const key = vin.toUpperCase();
      return outcomes.get(vin) === "unchecked" && disabledRequested.has(key) && !enabledRequested.has(key);
    };
    const disabledVins = [...new Set([...outcomes.keys()].filter(isSkipped))];
    for (const [vin, outcome] of outcomes) {
      const label = outcome === "found" ? "found"
        : outcome === "not_found" ? "no Edmunds results (re-check note added)"
        : isSkipped(vin) ? "skipped (source disabled, unchecked)"
        : "not found (unchecked)";
      log(`[rescrape] ${vin}: ${label}`);
    }

    let updated = 0;
    if (allRaw.length > 0) {
      // Normalize and upsert (every trim)
      const existing = getExistingListingsMap();
      const normalized = await normalize(allRaw, existing);
      log(`Upserting ${normalized.length} listing(s)...`);
      if (normalized.length > 0) {
        upsertListings(normalized);
        applyEnrichmentCache();
        applyListingOverrides();
      }
      updated = normalized.length;
    } else {
      log("No results to update.");
    }

    // Dated re-check note: set only on an Edmunds not_found, cleared on any sighting.
    const noted = [...outcomes].filter(([, o]) => o === "not_found").map(([v]) => v);
    const seen = [...outcomes].filter(([, o]) => o === "found").map(([v]) => v);
    markPossiblySold(noted);
    clearPossiblySold(seen);

    // Write scraper logs (one per source); unchecked VINs are listed in the message
    const ts = new Date().toISOString();
    for (const entry of logEntries) {
      const found = new Set(entry.raw.map(r => String(r.vin).toUpperCase()));
      const notFound = entry.requested.filter(v => !found.has(v.toUpperCase()) && outcomes.get(v) === "not_found");
      const unchecked = entry.requested.filter(v => !found.has(v.toUpperCase()) && outcomes.get(v) !== "not_found");
      const parts: string[] = [];
      if (entry.error) parts.push(entry.error);
      if (entry.status === "disabled") {
        // Nothing was asked of this source; list the VINs it would have checked that are still unchecked
        const skipped = entry.requested.filter(v => outcomes.get(v) === "unchecked");
        if (skipped.length > 0) parts.push(`skipped (source disabled, unchecked): ${skipped.join(", ")}`);
      } else {
        if (notFound.length > 0) parts.push(`no Edmunds results (re-check note): ${notFound.join(", ")}`);
        if (unchecked.length > 0) parts.push(`not found (unchecked): ${unchecked.join(", ")}`);
      }
      insertScraperLog({
        refreshId: rescrapeId,
        source: entry.scraper,
        status: entry.status,
        rawCount: entry.raw.length,
        dedupedCount: entry.raw.length, // rescrape targets specific VINs, no dedup
        filteredCount: entry.raw.length,
        errorMessage: parts.length > 0 ? parts.join("; ") : null,
        durationMs: entry.durationMs,
        timestamp: ts,
        type: "rescrape",
      });
    }

    return { updated, outcomes, disabledVins };
  } finally {
    // As in refresh(): the job ends only when every started source has really
    // stopped, also when saving fails.
    await waitForSources(sourceRuns, log, options.drainWarnMs);
  }
}

// Run directly
if (import.meta.main) {
  refresh((msg) => {}).then((stats) => {
    console.log("\nSummary:", stats);
  });
}
