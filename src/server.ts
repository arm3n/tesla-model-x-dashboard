import { resolve, sep } from "path";
import { createHash, timingSafeEqual } from "crypto";
import { getFilteredListings, getAllListings, excludeVin, unexcludeVin, getExcludedVins, setHw4Override, setUrlOverride, removeUrlOverride, getUrlOverrides, favoriteVin, unfavoriteVin, getFavorites, getScraperLogs, insertScraperLog, updateListingFields, removeListingOverrides, getListingOverrides, getLatestRefreshLogBySource, getStaleCount } from "./db.ts";
import { refresh, refreshVins, SCRAPERS, SOURCE_NAME_MAP, disabledReason } from "../scripts/refresh.ts";
import type { ScraperStatus, ScraperDef, RecheckOutcome } from "../scripts/refresh.ts";
import { runEnrichment, runEnrichmentForVins } from "./scraper/enrich.ts";

const PUBLIC_DIR = resolve(import.meta.dir, "../public");

/** Enrichment result as the server reads it. A no-key run returns `skipped: true` (older runners: no `details`). */
export interface EnrichOutcome {
  candidates: number;
  searched: number;
  enriched: number;
  details?: { vin: string; fields: string[]; dealerUrl: string | null }[];
  skipped?: boolean;
}

/** Work runners the handler calls. Required: tests inject stubs, `import.meta.main` passes the real ones. */
export interface FetchHandlerDeps {
  refresh: typeof refresh;
  /** `disabledVins` is optional here so existing stubs stay valid. */
  refreshVins: (...args: Parameters<typeof refreshVins>) => Promise<{
    updated: number; outcomes: Map<string, RecheckOutcome>; disabledVins?: string[];
  }>;
  /** Scraper table `/api/sources` reads the disabled sources from. Defaults to SCRAPERS. */
  scrapers?: ScraperDef[];
  runEnrichment: (onProgress?: (msg: string) => void) => Promise<EnrichOutcome>;
  runEnrichmentForVins: (vins: string[], onProgress?: (msg: string) => void) => Promise<EnrichOutcome>;
  /** Interval of the progress stream's keepalive comment (tests). Defaults to SSE_KEEPALIVE_MS. */
  sseKeepaliveMs?: number;
}

/** The progress stream sends a comment this often, so neither Bun nor a proxy closes a quiet stream. */
export const SSE_KEEPALIVE_MS = 15_000;

/** The part of Bun's server the handler uses: a per-request idle timeout. */
export interface ServerLike {
  timeout?: (req: Request, seconds: number) => void;
}

/** True only for absolute http(s) URLs. */
export function isHttpUrl(v: unknown): boolean {
  if (typeof v !== "string" || v.trim() === "") return false;
  try {
    const u = new URL(v.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** Parse a JSON request body that must be an object. Returns null for malformed or non-object bodies. */
async function readObject(req: Request): Promise<Record<string, any> | null> {
  try {
    const v = JSON.parse(await req.text());
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest();

/**
 * Login and cross-site checks, run before every route. Returns the refusal, or
 * null to go on.
 * - POST, PATCH, PUT and DELETE are refused (403) when the browser says the
 *   request came from another site (`Sec-Fetch-Site`), or its `Origin` host
 *   differs from `Host`. The page's own requests are same-origin; a client that
 *   sends neither header carries no stored browser login.
 * - When DASHBOARD_PASSWORD is set, every request needs HTTP Basic auth with
 *   DASHBOARD_USER (default "tesla") and that password (401 otherwise). Unset,
 *   there is no login, as on the owner's PC.
 */
export function checkAccess(req: Request, env: Record<string, string | undefined> = process.env): Response | null {
  const password = env.DASHBOARD_PASSWORD;
  if (password) {
    const user = env.DASHBOARD_USER || "tesla";
    const auth = req.headers.get("authorization") ?? "";
    let ok = false;
    if (/^basic /i.test(auth)) {
      const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
      const i = decoded.indexOf(":");
      if (i >= 0) {
        // Compare fixed-length digests in constant time; both checks always run
        const userOk = timingSafeEqual(sha256(decoded.slice(0, i)), sha256(user));
        const passOk = timingSafeEqual(sha256(decoded.slice(i + 1)), sha256(password));
        ok = userOk && passOk;
      }
    }
    if (!ok) {
      return new Response("Login required", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="Tesla dashboard", charset="UTF-8"' },
      });
    }
  }

  const method = req.method.toUpperCase();
  if (method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE") {
    const forbidden = () => Response.json({ error: "cross-site request refused" }, { status: 403 });
    const site = req.headers.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") return forbidden();
    const origin = req.headers.get("origin");
    if (origin) {
      let originHost: string | null = null;
      try { originHost = new URL(origin).host; } catch { originHost = null; }
      const host = req.headers.get("host") ?? new URL(req.url).host;
      if (!originHost || originHost.toLowerCase() !== host.toLowerCase()) return forbidden();
    }
  }
  return null;
}

const badJson = () => Response.json({ error: "request body must be a JSON object" }, { status: 400 });
const isVin = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

const DEFAULT_LOG_LIMIT = 100;
const MAX_LOG_LIMIT = 1000;
/** ?limit: a positive integer (capped), otherwise the default. */
export function parseLimit(raw: string | null): number {
  if (raw == null || !/^\d+$/.test(raw)) return DEFAULT_LOG_LIMIT;
  const n = parseInt(raw, 10);
  return n > 0 ? Math.min(n, MAX_LOG_LIMIT) : DEFAULT_LOG_LIMIT;
}

const NUMERIC_FIELDS = new Set(["price", "mileage", "year"]);
const NULLABLE_NUMERIC = new Set(["seatCount"]);

/** Check one edited listing field. Returns an error message, or null when the value is acceptable. */
function checkField(k: string, v: unknown): string | null {
  if (NUMERIC_FIELDS.has(k)) {
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? null : `${k} must be a number >= 0`;
  }
  if (NULLABLE_NUMERIC.has(k)) {
    return v === null || (typeof v === "number" && Number.isInteger(v) && v > 0) ? null : `${k} must be a positive integer or null`;
  }
  if (k === "imageUrl") {
    return v === null || v === "" || isHttpUrl(v) ? null : "imageUrl must be an http(s) URL, or empty to clear";
  }
  // Text fields: null or "" clears (titleStatus to NULL, the rest to "")
  return v === null || typeof v === "string" ? null : `${k} must be text or null`;
}

function isSkipped(result: EnrichOutcome): boolean {
  return !Array.isArray(result.details) || ("skipped" in result && result.skipped === true);
}

export function createFetchHandler(deps: FetchHandlerDeps): (req: Request, server?: ServerLike) => Promise<Response> {
  let refreshInProgress = false;
  let refreshLog: { time: number; msg: string; type: string }[] = [];
  let refreshSeq = 0;
  let scraperStatuses: Record<string, ScraperStatus> = {};

  // SSE: connected clients
  const sseClients = new Set<ReadableStreamDefaultController>();

  function sseEmit(event: string, data: any) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const ctrl of sseClients) {
      try { ctrl.enqueue(payload); } catch { sseClients.delete(ctrl); }
    }
  }

  function logProgress(msg: string, type: string = "info") {
    const entry = { time: Date.now(), msg, type };
    refreshLog.push(entry);
    sseEmit("progress", entry);
  }

  function updateScraperStatus(name: string, status: ScraperStatus) {
    // Preserve startedAt from initial "running" update
    const existing = scraperStatuses[name];
    if (existing && status.startedAt === 0) {
      status.startedAt = existing.startedAt;
    }
    scraperStatuses[name] = status;
    sseEmit("scraper", { name, status });
  }

  function beginJob() {
    refreshInProgress = true;
    refreshLog = [];
    refreshSeq++;
    scraperStatuses = {};
  }

  function endJob() {
    refreshInProgress = false;
    sseEmit("done", { inProgress: false });
  }

  /** Run an enrichment job in the background and log its outcome (success, skipped or error). */
  function startEnrichment(label: string, run: (onProgress: (msg: string) => void) => Promise<EnrichOutcome>) {
    const enrichId = `enrich-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const startMs = Date.now();
    updateScraperStatus("Enrichment", { status: "running", count: 0, startedAt: startMs });

    run((msg) => {
      logProgress(msg);
      // Parse enrichment progress from messages like "[enrich] VIN: enriched ..."
      const enrichedMatch = msg.match(/enriched \(([^)]+)\)/);
      if (enrichedMatch) {
        const current = (scraperStatuses["Enrichment"]?.count || 0) + 1;
        updateScraperStatus("Enrichment", { status: "running", count: current, startedAt: startMs, message: msg });
      }
    })
      .then((result) => {
        const skipped = isSkipped(result);
        const details = result.details ?? [];
        updateScraperStatus("Enrichment", { status: "done", count: result.enriched ?? 0, startedAt: startMs, finishedAt: Date.now(), message: skipped ? "skipped" : undefined });
        logProgress(
          skipped
            ? `${label} skipped (no search key or nothing to do)`
            : `${label} done: ${result.enriched} enriched of ${result.candidates} candidates`,
          "done",
        );
        // Build per-VIN detail summary for the log
        const detailStr = details.length > 0
          ? details.map(d => `${d.vin}: ${d.fields.join(', ')}${d.dealerUrl ? ' (' + d.dealerUrl + ')' : ''}`).join('; ')
          : null;
        insertScraperLog({
          refreshId: enrichId,
          source: "Enrichment",
          status: skipped ? "skipped" : "success",
          rawCount: result.candidates ?? 0,
          dedupedCount: result.searched ?? 0,
          filteredCount: result.enriched ?? 0,
          errorMessage: detailStr,
          durationMs: Date.now() - startMs,
          timestamp: new Date().toISOString(),
          type: "enrich",
        });
      })
      .catch((err) => {
        updateScraperStatus("Enrichment", { status: "error", count: 0, startedAt: startMs, finishedAt: Date.now(), message: String(err).slice(0, 200) });
        logProgress("Enrichment error: " + String(err), "error");
        insertScraperLog({
          refreshId: enrichId,
          source: "Enrichment",
          status: "error",
          rawCount: 0,
          dedupedCount: 0,
          filteredCount: 0,
          errorMessage: String(err).slice(0, 500),
          durationMs: Date.now() - startMs,
          timestamp: new Date().toISOString(),
          type: "enrich",
        });
      })
      .finally(endJob);
  }

  return async function fetch(req: Request, server?: ServerLike): Promise<Response> {
    const denied = checkAccess(req);
    if (denied) return denied;
    const url = new URL(req.url);

    if (url.pathname === "/api/listings") {
      const showAll = url.searchParams.get("all") === "true";
      const listings = showAll ? getAllListings() : getFilteredListings();
      const enrichedListings = listings.map(l => {
        // Build _enriched from JOIN columns (no separate getEnrichmentMap call)
        const fields: string[] = [];
        const values: Record<string, any> = {};
        if (l.e_price != null && l.e_price > 0) { fields.push('price'); values.price = l.e_price; }
        if (l.e_mileage != null && l.e_mileage > 0) { fields.push('mileage'); values.mileage = l.e_mileage; }
        if (l.e_interiorColor != null && l.e_interiorColor !== '') { fields.push('interiorColor'); values.interiorColor = l.e_interiorColor; }
        if (l.e_exteriorColor != null && l.e_exteriorColor !== '') { fields.push('exteriorColor'); values.exteriorColor = l.e_exteriorColor; }
        if (l.e_imageUrl != null && l.e_imageUrl !== '') { fields.push('imageUrl'); values.imageUrl = l.e_imageUrl; }

        // Strip enrichment columns from the listing payload
        const { e_price, e_mileage, e_interiorColor, e_exteriorColor, e_imageUrl, e_dealerUrl, e_searchedAt, ...clean } = l;

        return {
          ...clean,
          _enriched: fields.length > 0
            ? { fields, values, dealerUrl: e_dealerUrl || null, searchedAt: e_searchedAt || null }
            : null,
        };
      });
      return Response.json({
        listings: enrichedListings,
        count: enrichedListings.length,
        staleCount: showAll ? undefined : getStaleCount(),
        timestamp: new Date().toISOString(),
      });
    }

    // Poll-based progress endpoint (legacy)
    if (url.pathname === "/api/refresh/progress") {
      const since = parseInt(url.searchParams.get("since") ?? "0", 10);
      const newEntries = refreshLog.filter((e) => e.time > since);
      return Response.json({
        inProgress: refreshInProgress,
        seq: refreshSeq,
        entries: newEntries,
        scrapers: scraperStatuses,
      });
    }

    // SSE stream for live refresh progress
    if (url.pathname === "/api/refresh/stream") {
      // No idle timeout for this request only (Bun's default is 10 s); the keepalive covers proxies
      server?.timeout?.(req, 0);
      let client: ReadableStreamDefaultController | null = null;
      let keepalive: ReturnType<typeof setInterval> | null = null;
      const stop = () => {
        if (keepalive) clearInterval(keepalive);
        keepalive = null;
        if (client) sseClients.delete(client);
      };
      const stream = new ReadableStream({
        start(controller) {
          client = controller;
          sseClients.add(controller);
          // Send current state on connect
          controller.enqueue(`event: init\ndata: ${JSON.stringify({
            inProgress: refreshInProgress,
            scrapers: scraperStatuses,
          })}\n\n`);
          keepalive = setInterval(() => {
            try { controller.enqueue(": keepalive\n\n"); } catch { stop(); }
          }, deps.sseKeepaliveMs ?? SSE_KEEPALIVE_MS);
        },
        cancel() {
          stop();
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        },
      });
    }

    // Exclude a VIN
    if (url.pathname === "/api/exclude" && req.method === "POST") {
      const body = await readObject(req) as { vin?: string; reason?: string } | null;
      if (!body) return badJson();
      if (!isVin(body.vin)) {
        return Response.json({ error: "vin required" }, { status: 400 });
      }
      excludeVin(body.vin, body.reason ?? "");
      return Response.json({ success: true, vin: body.vin });
    }

    // Unexclude a VIN
    if (url.pathname === "/api/exclude" && req.method === "DELETE") {
      const body = await readObject(req) as { vin?: string } | null;
      if (!body) return badJson();
      if (!isVin(body.vin)) {
        return Response.json({ error: "vin required" }, { status: 400 });
      }
      unexcludeVin(body.vin);
      return Response.json({ success: true, vin: body.vin });
    }

    // List excluded VINs
    if (url.pathname === "/api/excluded") {
      return Response.json({ excluded: getExcludedVins() });
    }

    // Toggle HW4 status
    if (url.pathname === "/api/hw4" && req.method === "POST") {
      const body = await readObject(req) as { vin?: string; hw4Status?: string } | null;
      if (!body) return badJson();
      if (!body.vin || !body.hw4Status) {
        return Response.json({ error: "vin and hw4Status required" }, { status: 400 });
      }
      const valid = ["confirmed", "likely", "uncertain", "ask dealer", "no"];
      if (!valid.includes(body.hw4Status)) {
        return Response.json({ error: "hw4Status must be one of: " + valid.join(", ") }, { status: 400 });
      }
      setHw4Override(body.vin, body.hw4Status);
      return Response.json({ success: true, vin: body.vin, hw4Status: body.hw4Status });
    }

    // Set URL override
    if (url.pathname === "/api/url-override" && req.method === "POST") {
      const body = await readObject(req) as { vin?: string; url?: string } | null;
      if (!body) return badJson();
      if (!isVin(body.vin) || typeof body.url !== "string" || !body.url.trim()) {
        return Response.json({ error: "vin and url required" }, { status: 400 });
      }
      if (!isHttpUrl(body.url)) {
        return Response.json({ error: "url must start with http:// or https://" }, { status: 400 });
      }
      setUrlOverride(body.vin, body.url.trim());
      return Response.json({ success: true, vin: body.vin, url: body.url });
    }

    // Remove URL override
    if (url.pathname === "/api/url-override" && req.method === "DELETE") {
      const body = await readObject(req) as { vin?: string } | null;
      if (!body) return badJson();
      if (!isVin(body.vin)) {
        return Response.json({ error: "vin required" }, { status: 400 });
      }
      const r = removeUrlOverride(body.vin);
      return Response.json({
        success: true, vin: body.vin, ...r,
        message: !r.removed ? "No URL override for this VIN"
          : r.restored ? "Original URL restored"
          : "Override removed. The original URL was not stored; the link updates on the next refresh.",
      });
    }

    // List URL overrides
    if (url.pathname === "/api/url-overrides") {
      return Response.json({ overrides: getUrlOverrides() });
    }

    // Favorite a VIN
    if (url.pathname === "/api/favorite" && req.method === "POST") {
      const body = await readObject(req) as { vin?: string; note?: string } | null;
      if (!body) return badJson();
      if (!isVin(body.vin)) {
        return Response.json({ error: "vin required" }, { status: 400 });
      }
      favoriteVin(body.vin, body.note ?? "");
      return Response.json({ success: true, vin: body.vin });
    }

    // Unfavorite a VIN
    if (url.pathname === "/api/favorite" && req.method === "DELETE") {
      const body = await readObject(req) as { vin?: string } | null;
      if (!body) return badJson();
      if (!isVin(body.vin)) {
        return Response.json({ error: "vin required" }, { status: 400 });
      }
      unfavoriteVin(body.vin);
      return Response.json({ success: true, vin: body.vin });
    }

    // List favorites
    if (url.pathname === "/api/favorites") {
      return Response.json({ favorites: getFavorites() });
    }

    // Source stats — returns per-source raw counts from last full refresh
    if (url.pathname === "/api/sources") {
      const ALL_SOURCES = ["marketcheck", "auto.dev", "cars.com", "cargurus", "tesla", "truecar", "autotrader", "ebay", "edmunds"];
      const all = getAllListings();
      const filtered = getFilteredListings();

      // Map display names (scraper logs) → API source names
      const DISPLAY_TO_KEY: Record<string, string> = {
        "MarketCheck": "marketcheck", "Auto.dev": "auto.dev", "Cars.com": "cars.com",
        "CarGurus": "cargurus", "Tesla Inventory": "tesla", "TrueCar": "truecar",
        "Autotrader": "autotrader", "eBay Motors": "ebay", "Edmunds": "edmunds",
      };

      // Each source's latest full-refresh log
      const rawBySrc: Record<string, number> = {};
      for (const src of ALL_SOURCES) rawBySrc[src] = 0;
      for (const e of getLatestRefreshLogBySource()) {
        const key = DISPLAY_TO_KEY[e.source] ?? e.source.toLowerCase();
        if (ALL_SOURCES.includes(key)) rawBySrc[key] = e.rawCount;
      }

      // DB source attribution (which source "owns" each VIN)
      const allBySrc: Record<string, number> = {};
      const filtBySrc: Record<string, number> = {};
      for (const s of ALL_SOURCES) { allBySrc[s] = 0; filtBySrc[s] = 0; }
      for (const l of all) allBySrc[l.source] = (allBySrc[l.source] || 0) + 1;
      for (const l of filtered) filtBySrc[l.source] = (filtBySrc[l.source] || 0) + 1;

      // Disabled sources by API name, with the reason shown in the dashboard
      const disabled: Record<string, string> = {};
      for (const s of deps.scrapers ?? SCRAPERS) {
        const reason = disabledReason(s);
        if (reason !== null) disabled[SOURCE_NAME_MAP[s.key] ?? s.key] = reason;
      }

      return Response.json({ total: all.length, filtered: filtered.length, allBySrc, filtBySrc, rawBySrc, sources: ALL_SOURCES, disabled });
    }

    // Edit listing fields
    if (url.pathname === "/api/listing" && req.method === "PATCH") {
      const body = await readObject(req) as { vin?: string; fields?: Record<string, any> } | null;
      if (!body) return badJson();
      if (!isVin(body.vin) || !body.fields || typeof body.fields !== "object" || Array.isArray(body.fields) || Object.keys(body.fields).length === 0) {
        return Response.json({ error: "vin and fields required" }, { status: 400 });
      }
      const allowed = new Set(['price', 'mileage', 'year', 'trim', 'exteriorColor', 'interiorColor', 'seatCount', 'dealerName', 'dealerLocation', 'titleStatus', 'accidentHistory', 'imageUrl']);
      const clean: Record<string, any> = {};
      for (const [k, v] of Object.entries(body.fields)) {
        if (!allowed.has(k)) continue;
        const problem = checkField(k, v);
        if (problem) return Response.json({ error: problem }, { status: 400 });
        clean[k] = typeof v === "string" ? v.trim() : v;
      }
      if (Object.keys(clean).length === 0) {
        return Response.json({ error: "no valid fields provided" }, { status: 400 });
      }
      updateListingFields(body.vin, clean);
      return Response.json({ success: true, vin: body.vin, updated: Object.keys(clean) });
    }

    // Remove all listing overrides for a VIN
    if (url.pathname === "/api/listing-overrides" && req.method === "DELETE") {
      const body = await readObject(req) as { vin?: string } | null;
      if (!body) return badJson();
      if (!isVin(body.vin)) {
        return Response.json({ error: "vin required" }, { status: 400 });
      }
      const r = removeListingOverrides(body.vin);
      return Response.json({
        success: true, vin: body.vin, ...r,
        message: !r.removed ? "No edits for this VIN"
          : r.originalStored ? `Restored ${r.restored.length} field(s)`
          : "Edits removed. The original values were not stored; they update on the next refresh.",
      });
    }

    // List all listing overrides
    if (url.pathname === "/api/listing-overrides") {
      return Response.json({ overrides: getListingOverrides() });
    }

    if (url.pathname === "/api/scraper-logs") {
      const limit = parseLimit(url.searchParams.get("limit"));
      return Response.json({ logs: getScraperLogs(limit) });
    }

    // Trigger VIN enrichment (search dealer sites for missing data)
    if (url.pathname === "/api/enrich" && req.method === "POST") {
      if (refreshInProgress) {
        return Response.json({ error: "Refresh in progress, try after it completes" }, { status: 409 });
      }
      beginJob();
      logProgress("Starting VIN enrichment...");
      startEnrichment("Enrichment", (onProgress) => deps.runEnrichment(onProgress));
      return Response.json({ success: true, message: "Enrichment started" });
    }

    // Targeted VIN enrichment (re-enrich specific VINs)
    if (url.pathname === "/api/enrich-vins" && req.method === "POST") {
      if (refreshInProgress) {
        return Response.json({ error: "Refresh in progress, try after it completes" }, { status: 409 });
      }
      const body = await readObject(req) as { vins?: string[] } | null;
      if (!body) return badJson();
      if (!Array.isArray(body.vins) || body.vins.length === 0 || !body.vins.every(isVin)) {
        return Response.json({ error: "vins array required" }, { status: 400 });
      }
      const vinList = body.vins;
      // Checked again after the body await: two requests can both pass the first check
      if (refreshInProgress) {
        return Response.json({ error: "Refresh in progress, try after it completes" }, { status: 409 });
      }
      beginJob();
      logProgress(`Starting targeted enrichment for ${vinList.length} VINs...`);
      startEnrichment("Targeted enrichment", (onProgress) => deps.runEnrichmentForVins(vinList, onProgress));
      return Response.json({ success: true, message: "Enrichment started" });
    }

    if (url.pathname === "/api/refresh" && req.method === "POST") {
      if (refreshInProgress) {
        return Response.json(
          { error: "Refresh already in progress", inProgress: true },
          { status: 409 }
        );
      }

      let sources: string[] | undefined;
      let vins: { vin: string; year: number; source: string }[] | undefined;
      // An empty body means "refresh everything"; anything else must be a JSON object
      const text = await req.text();
      if (text.trim()) {
        let body: any;
        try { body = JSON.parse(text); } catch { return badJson(); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return badJson();
        if (Array.isArray(body.vins) && body.vins.length > 0) {
          const ok = body.vins.every((v: any) => v && isVin(v.vin) && typeof v.source === "string");
          if (!ok) return Response.json({ error: "each vin needs vin and source" }, { status: 400 });
          vins = body.vins;
        } else if (Array.isArray(body.sources) && body.sources.length > 0) {
          if (!body.sources.every((x: unknown) => typeof x === "string")) return Response.json({ error: "sources must be text" }, { status: 400 });
          sources = body.sources;
        }
      }

      // Checked again after the body await: two requests can both pass the first check
      if (refreshInProgress) {
        return Response.json(
          { error: "Refresh already in progress", inProgress: true },
          { status: 409 }
        );
      }
      beginJob();

      if (vins) {
        // Per-VIN re-scrape mode (fast — skips full pagination). Only an Edmunds not_found adds a dated note.
        logProgress(`Re-scraping ${vins.length} VIN(s)...`);

        deps.refreshVins(vins, (msg) => logProgress(msg), updateScraperStatus)
          .then((result) => {
            let msg = `Done! Re-scraped ${result.updated} listing(s)`;
            // Unchecked VINs whose only source is disabled are reported apart from the rest
            const skipped = new Set(result.disabledVins ?? []);
            const counts = { not_found: 0, unchecked: 0, skipped: 0 };
            for (const [vin, o] of result.outcomes) {
              if (o === "found") continue;
              if (o === "unchecked" && skipped.has(vin)) counts.skipped++;
              else counts[o]++;
            }
            if (counts.not_found > 0) msg += ` — ${counts.not_found} with no Edmunds results (noted)`;
            if (counts.skipped > 0) msg += ` — ${counts.skipped} skipped (source disabled)`;
            if (counts.unchecked > 0) msg += ` — ${counts.unchecked} not found (unchecked)`;
            logProgress(msg, "done");
          })
          .catch((err) => {
            logProgress("Error: " + String(err), "error");
          })
          .finally(endJob);
      } else {
        // Full refresh mode
        const label = sources ? sources.join(", ") : "all sources";
        logProgress(`Starting data refresh (${label})...`);

        deps.refresh((msg) => logProgress(msg), sources, updateScraperStatus)
          .then((stats) => {
            logProgress(
              `Done! ${stats.filtered} filtered listings (${stats.total} total)`,
              "done"
            );
          })
          .catch((err) => {
            logProgress("Error: " + String(err), "error");
          })
          .finally(endJob);
      }

      return Response.json({ success: true, message: "Refresh started" });
    }

    // Static files
    let filePath = url.pathname === "/" ? "/index.html" : url.pathname;
    try { filePath = decodeURIComponent(filePath); } catch { return new Response("Not Found", { status: 404 }); }
    const full = resolve(PUBLIC_DIR, `.${filePath}`);
    if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + sep)) {
      return new Response("Not Found", { status: 404 });
    }
    const file = Bun.file(full);

    if (await file.exists()) {
      return new Response(file);
    }

    return new Response("Not Found", { status: 404 });
  };
}

if (import.meta.main) {
  const PORT = parseInt(process.env.PORT || "3000", 10);
  const HOST = process.env.HOST || "127.0.0.1"; // local only unless HOST says otherwise
  Bun.serve({
    hostname: HOST,
    port: PORT,
    fetch: createFetchHandler({ refresh, refreshVins, runEnrichment, runEnrichmentForVins }),
  });
  console.log(`Dashboard running at http://${HOST}:${PORT}`);
}
