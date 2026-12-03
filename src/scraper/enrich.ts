import { getEnrichmentCandidates, saveEnrichment, applyEnrichmentCache, applyListingOverrides, clearEnrichmentCache, getListingsByVins, getEnrichmentByVin, clearPossiblySold, type EnrichmentData } from "../db.ts";
import { isEmptyValue } from "../rules.ts";
import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * Brave Search API key. BRAVE_API_KEY in the environment wins (an explicitly
 * empty value means "no key"); otherwise the Claude Code MCP config is read.
 */
export function getBraveApiKey(): string {
  if (process.env.BRAVE_API_KEY !== undefined) return process.env.BRAVE_API_KEY.trim();
  try {
    const configPath = resolve(process.env.USERPROFILE || process.env.HOME || "", ".claude.json");
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    return String(config?.mcpServers?.["brave-search"]?.env?.BRAVE_API_KEY || "").trim();
  } catch {
    return "";
  }
}

const SKIP_DOMAINS = new Set([
  "autotrader.com", "cars.com", "cargurus.com", "truecar.com", "edmunds.com",
  "ebay.com", "carfax.com", "kbb.com", "marketcheck.com", "auto.dev", "tesla.com",
  "autonation.com", "carvana.com", "vroom.com", "google.com", "bing.com",
  "duckduckgo.com", "yahoo.com", "facebook.com", "youtube.com", "twitter.com",
  "wikipedia.org", "reddit.com", "instagram.com", "tiktok.com", "vindecoderz.com",
  "vehiclehistory.com", "iseecars.com", "carsdirect.com", "nadaguides.com",
  "autoblog.com", "caranddriver.com", "motortrend.com", "jdpower.com",
  "yelp.com", "bbb.org", "mapquest.com", "yellowpages.com", "dealerrater.com",
  "consumeraffairs.com", "trustpilot.com", "glassdoor.com",
]);

const MAX_VINS_PER_RUN = 25;
const BRAVE_DELAY_MS = 1100; // Brave free tier: 1 req/sec
const FETCH_DELAY_MS = 500;
const ENRICH_CONCURRENCY = 3; // Concurrent VIN enrichments

// --- Transport (injectable for tests) ---

/** A page fetch: ok only for curl exit 0 and HTTP 2xx. `url` is the effective URL after redirects. */
export type PageFetch = { ok: true; html: string; url: string } | { ok: false; reason: string };
/** A Brave web search: ok only for HTTP 2xx with a parseable body. */
export type BraveSearch = { ok: true; urls: string[] } | { ok: false; reason: string };

export interface EnrichDeps {
  fetchPage: (url: string) => Promise<PageFetch>;
  braveSearch: (query: string, apiKey: string) => Promise<BraveSearch>;
  sleep: (ms: number) => Promise<void>;
  /** Overrides getBraveApiKey() (tests). */
  apiKey?: string;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const CURL_META = "\n__CURL_META__";

/** Fetch a URL using curl subprocess (avoids Bun's TLS fingerprint triggering WAFs) */
async function curlFetch(url: string): Promise<PageFetch> {
  try {
    const proc = Bun.spawn(["curl", "-s", "-L", "--max-time", "15",
      "-H", "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "-H", "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "-w", `${CURL_META}%{http_code} %{url_effective}`,
      url,
    ], { stdout: "pipe", stderr: "pipe" });

    const output = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    const metaIdx = output.lastIndexOf(CURL_META);
    if (exitCode !== 0) return { ok: false, reason: `curl exit ${exitCode}` };
    if (metaIdx === -1) return { ok: false, reason: "no curl status" };
    const meta = output.slice(metaIdx + CURL_META.length).trim();
    const space = meta.indexOf(" ");
    const status = parseInt(space === -1 ? meta : meta.slice(0, space), 10);
    const effective = space === -1 ? url : meta.slice(space + 1).trim() || url;
    if (!(status >= 200 && status < 300)) return { ok: false, reason: `HTTP ${status}` };
    return { ok: true, html: output.slice(0, metaIdx), url: effective };
  } catch (err) {
    return { ok: false, reason: String(err) };
  }
}

async function braveWebSearch(query: string, apiKey: string): Promise<BraveSearch> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`;
  try {
    const resp = await fetch(url, {
      headers: { "Accept": "application/json", "X-Subscription-Token": apiKey },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) return { ok: false, reason: `HTTP ${resp.status}` };
    const data = await resp.json() as any;
    const results = Array.isArray(data?.web?.results) ? data.web.results : [];
    return { ok: true, urls: results.map((r: any) => r?.url).filter((u: unknown) => typeof u === "string") };
  } catch (err) {
    return { ok: false, reason: String(err) };
  }
}

const defaultDeps: EnrichDeps = { fetchPage: curlFetch, braveSearch: braveWebSearch, sleep: realSleep };

/** Per-run context: transport, key, logger and a shared Brave rate limiter. */
interface Ctx {
  deps: EnrichDeps;
  apiKey: string;
  log: (msg: string) => void;
  lastBraveCall: number;
}

async function brave(ctx: Ctx, query: string): Promise<BraveSearch> {
  // Reserve the next slot before waiting, so concurrent callers queue in order
  const now = Date.now();
  const slot = ctx.lastBraveCall === 0 ? now : Math.max(now, ctx.lastBraveCall + BRAVE_DELAY_MS);
  ctx.lastBraveCall = slot;
  if (slot > now) await ctx.deps.sleep(slot - now);
  return ctx.deps.braveSearch(query, ctx.apiKey);
}

// Simple concurrency limiter (no dependency needed)
function pLimit(concurrency: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: (() => void)[] = [];
  return <T>(fn: () => Promise<T>): Promise<T> => {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        fn().then(resolve, reject).finally(() => {
          active--;
          if (queue.length > 0) queue.shift()!();
        });
      };
      if (active < concurrency) run();
      else queue.push(run);
    });
  };
}

function isDealerDomain(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.replace(/^www\./, "");
    for (const domain of SKIP_DOMAINS) {
      if (host === domain || host.endsWith("." + domain)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function extractDomain(urlStr: string): string {
  try {
    return new URL(urlStr).origin; // https://www.example.com
  } catch {
    return "";
  }
}

/** Use Brave Search to find the dealer's website. Failure → { ok: false }; no dealer site → domain null. */
async function findDealerDomain(ctx: Ctx, dealerName: string, dealerLocation: string): Promise<{ ok: true; domain: string | null } | { ok: false; reason: string }> {
  const res = await brave(ctx, `${dealerName} ${dealerLocation} dealer`);
  if (!res.ok) return res;
  for (const u of res.urls) {
    if (isDealerDomain(u)) {
      const d = extractDomain(u);
      if (d) return { ok: true, domain: d };
    }
  }
  return { ok: true, domain: null };
}

/** Search Brave for a VIN on a specific dealer domain — returns matching URLs (VDP-like first) */
async function findVinUrlsOnDealerSite(ctx: Ctx, dealerDomain: string, vin: string): Promise<BraveSearch> {
  const host = new URL(dealerDomain).hostname;
  const res = await brave(ctx, `${vin} site:${host}`);
  if (!res.ok) return res;
  const urls = res.urls.filter((u) => u.includes(host));
  urls.sort((a, b) => (isVdpCandidate(a) ? 0 : 1) - (isVdpCandidate(b) ? 0 : 1));
  return { ok: true, urls };
}

/** Detect dealer search pages that returned zero results (only used to decide whether to follow links) */
function isZeroResultsPage(html: string, vin: string): boolean {
  const zeroPatterns = [
    /0\s*vehicles?\s*(?:matching|found|available|results)/i,
    /no\s*(?:vehicles?|results?|listings?|matches?)\s*(?:found|matching|available)/i,
    /your\s*search.*(?:did not|didn'?t)\s*(?:match|return|find)/i,
    /sorry.*no\s*(?:results|vehicles|listings)/i,
    /we\s*(?:could|couldn'?t)\s*(?:not\s*)?find/i,
  ];
  for (const re of zeroPatterns) {
    if (re.test(html)) return true;
  }
  const stripped = html.replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ");
  return !stripped.toUpperCase().includes(vin.toUpperCase());
}

function resolveUrl(href: string, baseUrl: string): string | null {
  try {
    return new URL(href, baseUrl).href;
  } catch {
    return null;
  }
}

function isVdpCandidate(url: string): boolean {
  let path: string;
  try { path = new URL(url).pathname.toLowerCase(); } catch { return false; }
  if (path === "/" || path === "/inventory/" || path === "/used-inventory/" || path.endsWith("index.htm")) return false;
  return path.includes("/used/") || path.includes("/pre-owned/") ||
    path.includes("/vehicledetails/") || path.includes("/vehicle/") ||
    path.includes("-for-sale") || path.includes("/inventory/") && path.length > 30;
}

// --- Exact-VIN JSON-LD extraction ---

const VEHICLE_TYPES = new Set(["vehicle", "car", "product"]);

function collectJsonLdItems(node: unknown, out: any[]): void {
  if (Array.isArray(node)) {
    for (const n of node) collectJsonLdItems(n, out);
  } else if (node && typeof node === "object") {
    out.push(node);
    const graph = (node as any)["@graph"];
    if (graph) collectJsonLdItems(graph, out);
  }
}

function isVehicleType(t: unknown): boolean {
  const types = Array.isArray(t) ? t : [t];
  return types.some((x) => typeof x === "string" && VEHICLE_TYPES.has(x.trim().toLowerCase()));
}

/** parseFloat after removing currency signs, letters and commas; null unless a positive finite number. */
export function parseNumber(v: unknown): number | null {
  if (v == null) return null;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function imageFrom(img: unknown): string | undefined {
  const first = Array.isArray(img) ? img[0] : img;
  const u = typeof first === "string" ? first : (first as any)?.url ?? (first as any)?.contentUrl;
  return typeof u === "string" && /^https?:\/\//i.test(u) ? u : undefined;
}

/**
 * Field data from JSON-LD items whose vehicleIdentificationNumber equals the
 * target VIN (case-insensitive). Nothing else on the page is used: no meta
 * tags, no regex, no other item's image. dealerUrl is the page's effective URL.
 */
export function extractExactVin(html: string, vin: string, pageUrl: string): EnrichmentData | null {
  const target = vin.trim().toUpperCase();
  const scripts = html.matchAll(/<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const m of scripts) {
    let parsed: unknown;
    try { parsed = JSON.parse(m[1]!.trim()); } catch { continue; }
    const items: any[] = [];
    collectJsonLdItems(parsed, items);
    for (const item of items) {
      if (!isVehicleType(item["@type"])) continue;
      if (String(item.vehicleIdentificationNumber ?? "").trim().toUpperCase() !== target) continue;

      const data: EnrichmentData = { dealerUrl: pageUrl };
      const offers = Array.isArray(item.offers) ? item.offers : item.offers ? [item.offers] : [];
      for (const o of offers) {
        const p = parseNumber(o?.price);
        if (p) { data.price = p; break; }
      }
      const odo = item.mileageFromOdometer;
      const miles = parseNumber(odo && typeof odo === "object" ? odo.value : odo);
      if (miles) data.mileage = miles;
      if (typeof item.color === "string" && !isEmptyValue(item.color)) data.exteriorColor = item.color.trim();
      if (typeof item.vehicleInteriorColor === "string" && !isEmptyValue(item.vehicleInteriorColor)) data.interiorColor = item.vehicleInteriorColor.trim();
      const img = imageFrom(item.image);
      if (img) data.imageUrl = img;
      return data;
    }
  }
  return null;
}

/** Given a page that mentions a VIN, find and follow the link to the vehicle detail page */
async function followVdpLink(ctx: Ctx, html: string, vin: string, baseUrl: string, failures: string[]): Promise<PageFetch | null> {
  const escaped = vin.replace(/[^A-Za-z0-9]/g, "");
  // Strategy 1: links containing the VIN
  for (const m of html.matchAll(new RegExp(`<a[^>]+href="([^"]*${escaped}[^"]*)"`, "gi"))) {
    const href = resolveUrl(m[1]!, baseUrl);
    if (!href) continue;
    const res = await ctx.deps.fetchPage(href);
    await ctx.deps.sleep(FETCH_DELAY_MS);
    if (res.ok) return res;
    failures.push(`${href}: ${res.reason}`);
  }
  // Strategy 2: the nearest VDP-looking link before the VIN
  const vinIdx = html.toUpperCase().indexOf(vin.toUpperCase());
  if (vinIdx !== -1) {
    const before = html.slice(Math.max(0, vinIdx - 3000), vinIdx);
    const links = [...before.matchAll(/<a[^>]+href="([^"]+)"[^>]*>/gi)];
    for (let i = links.length - 1; i >= 0; i--) {
      const href = resolveUrl(links[i]![1]!, baseUrl);
      if (href && isVdpCandidate(href)) {
        const res = await ctx.deps.fetchPage(href);
        await ctx.deps.sleep(FETCH_DELAY_MS);
        if (res.ok) return res;
        failures.push(`${href}: ${res.reason}`);
        break; // only the closest one
      }
    }
  }
  return null;
}

/**
 * One page path: the exact-VIN JSON-LD check runs first; no other check can
 * reject a page that holds a matching item. Without a match, a page that
 * mentions the VIN (and isn't a zero-results page) may lead to a detail page.
 */
async function tryPage(ctx: Ctx, url: string, vin: string, failures: string[]): Promise<EnrichmentData | null> {
  const res = await ctx.deps.fetchPage(url);
  await ctx.deps.sleep(FETCH_DELAY_MS);
  if (!res.ok) { failures.push(`${url}: ${res.reason}`); return null; }
  const direct = extractExactVin(res.html, vin, res.url);
  if (direct) return direct;
  if (isZeroResultsPage(res.html, vin)) return null;
  const vdp = await followVdpLink(ctx, res.html, vin, res.url, failures);
  if (!vdp || !vdp.ok) return null;
  ctx.log(`[enrich] ${vin}: followed VDP → ${vdp.url}`);
  return extractExactVin(vdp.html, vin, vdp.url);
}

export type EnrichProgressCallback = (msg: string) => void;

export interface EnrichResult {
  candidates: number;
  searched: number;
  enriched: number;
  details: { vin: string; fields: string[]; dealerUrl: string | null }[];
  /** True when the run did nothing because no Brave API key is configured. */
  skipped?: boolean;
}

/** found: data saved. not_found: every page answered, none held the VIN (cached empty). unchecked: a failure; nothing cached. */
export type EnrichOutcomeKind = "found" | "not_found" | "unchecked";

type Candidate = { vin: string; price: number; mileage: number; interiorColor: string; imageUrl: string; dealerName: string; dealerLocation: string };

async function enrichSingleVin(ctx: Ctx, c: Candidate, dealerDomainCache: Map<string, string>): Promise<EnrichOutcomeKind> {
  const log = ctx.log;
  const missing: string[] = [];
  if (c.price === 0) missing.push("price");
  if (c.mileage === 0) missing.push("mileage");
  if (!c.interiorColor) missing.push("interiorColor");
  if (!c.imageUrl) missing.push("imageUrl");
  log(`[enrich] ${c.vin} (${c.dealerName}) — missing: ${missing.join(", ")}`);

  // Step 1: dealer domain (only successful lookups are cached)
  const cacheKey = `${c.dealerName}|${c.dealerLocation}`;
  let dealerDomain = dealerDomainCache.get(cacheKey) ?? null;
  if (!dealerDomain) {
    const found = await findDealerDomain(ctx, c.dealerName, c.dealerLocation);
    if (!found.ok) {
      log(`[enrich] ${c.vin}: dealer search failed (${found.reason}) — unchecked`);
      return "unchecked";
    }
    if (!found.domain) {
      log(`[enrich] ${c.vin}: couldn't find dealer website for "${c.dealerName}" — unchecked`);
      return "unchecked";
    }
    dealerDomain = found.domain;
    dealerDomainCache.set(cacheKey, dealerDomain);
  }
  log(`[enrich] ${c.vin}: dealer site → ${dealerDomain}`);

  const failures: string[] = [];
  let data: EnrichmentData | null = null;

  // Step 2a/2b: Brave results for the VIN on the dealer's domain (VDP-like first)
  const vinUrls = await findVinUrlsOnDealerSite(ctx, dealerDomain, c.vin);
  if (!vinUrls.ok) {
    failures.push(`Brave site search: ${vinUrls.reason}`);
  } else {
    for (const vinUrl of vinUrls.urls) {
      log(`[enrich] ${c.vin}: trying Brave result → ${vinUrl}`);
      data = await tryPage(ctx, vinUrl, c.vin, failures);
      if (data) break;
    }
  }

  // Step 2c: common dealer search URL patterns
  if (!data) {
    const patterns = [
      `${dealerDomain}/used-inventory/index.htm?search=${c.vin}`,
      `${dealerDomain}/search/?q=${c.vin}`,
      `${dealerDomain}/inventory/?q=${c.vin}`,
      `${dealerDomain}/vehicles/?search=${c.vin}`,
    ];
    for (const searchUrl of patterns) {
      data = await tryPage(ctx, searchUrl, c.vin, failures);
      if (data) break;
    }
  }

  if (data) {
    const fields = Object.keys(data).filter(k => k !== "dealerUrl" && (data as any)[k]);
    log(`[enrich] ${c.vin}: enriched (${fields.join(", ") || "url only"}) from ${data.dealerUrl}`);
    saveEnrichment(c.vin, data);
    return "found";
  }
  if (failures.length > 0) {
    log(`[enrich] ${c.vin}: unchecked — ${failures.length} request(s) failed (${failures[0]})`);
    return "unchecked";
  }
  log(`[enrich] ${c.vin}: no exact-VIN data found`);
  saveEnrichment(c.vin, {});
  return "not_found";
}

function getEnrichmentDetails(vin: string): { vin: string; fields: string[]; dealerUrl: string | null } | null {
  const entry = getEnrichmentByVin(vin);
  if (!entry || entry.fields.length === 0) return null;
  return { vin, fields: entry.fields, dealerUrl: entry.dealerUrl };
}

async function runFor(ctx: Ctx, list: Candidate[]): Promise<{ searched: number; enriched: number; details: EnrichResult["details"] }> {
  let searched = 0;
  let enriched = 0;
  const details: EnrichResult["details"] = [];
  const dealerDomainCache = new Map<string, string>();
  const limit = pLimit(ENRICH_CONCURRENCY);
  const foundVins: string[] = [];

  // One failure (for example a database write) stops new lookups from starting,
  // but every lookup already running is waited for before the error is thrown,
  // so the server does not free the job while requests are still in flight.
  let failed = false;
  let firstError: unknown;
  await Promise.allSettled(list.map(c => limit(async () => {
    if (failed) return;
    try {
      searched++;
      const outcome = await enrichSingleVin(ctx, c, dealerDomainCache);
      if (outcome === "found") {
        enriched++;
        foundVins.push(c.vin);
        const saved = getEnrichmentDetails(c.vin);
        if (saved) details.push(saved);
      }
    } catch (err) {
      if (!failed) { failed = true; firstError = err; }
    }
  })));
  if (failed) throw firstError;

  applyEnrichmentCache();
  applyListingOverrides(); // manual edits always win over enrichment
  // An exact-VIN sighting on the dealer's site clears the re-check note
  if (foundVins.length > 0) clearPossiblySold(foundVins);
  return { searched, enriched, details };
}

function makeCtx(onProgress: EnrichProgressCallback | undefined, deps: Partial<EnrichDeps>): Ctx | null {
  const log = (msg: string) => {
    console.log(msg);
    onProgress?.(msg);
  };
  const full: EnrichDeps = { ...defaultDeps, ...deps };
  const apiKey = (full.apiKey ?? getBraveApiKey()).trim();
  if (!apiKey) {
    log("[enrich] No Brave Search API key found — skipping enrichment");
    return null;
  }
  return { deps: full, apiKey, log, lastBraveCall: 0 };
}

const SKIPPED: EnrichResult = { candidates: 0, searched: 0, enriched: 0, details: [], skipped: true };

/** Run VIN enrichment: find dealer sites, search for VINs, extract exact-VIN data */
export async function runEnrichment(onProgress?: EnrichProgressCallback, deps: Partial<EnrichDeps> = {}): Promise<EnrichResult> {
  const ctx = makeCtx(onProgress, deps);
  if (!ctx) return { ...SKIPPED, details: [] };

  const candidates = getEnrichmentCandidates();
  const toSearch = candidates.slice(0, MAX_VINS_PER_RUN);
  ctx.log(`[enrich] ${candidates.length} candidates, searching ${toSearch.length}`);

  const { searched, enriched, details } = await runFor(ctx, toSearch);
  ctx.log(`[enrich] Done. Searched ${searched}, enriched ${enriched} of ${candidates.length} candidates`);
  return { candidates: candidates.length, searched, enriched, details };
}

/** Run enrichment for specific VINs (clears cache first to force re-search) */
export async function runEnrichmentForVins(vins: string[], onProgress?: EnrichProgressCallback, deps: Partial<EnrichDeps> = {}): Promise<EnrichResult> {
  const ctx = makeCtx(onProgress, deps);
  if (!ctx) return { ...SKIPPED, details: [] };

  clearEnrichmentCache(vins);
  ctx.log(`[enrich] Cleared cache for ${vins.length} VINs`);

  const listings = getListingsByVins(vins);
  ctx.log(`[enrich] ${listings.length} listings found for ${vins.length} VINs`);

  const { searched, enriched, details } = await runFor(ctx, listings);
  ctx.log(`[enrich] Done. Searched ${searched}, enriched ${enriched} of ${listings.length} VINs`);
  return { candidates: listings.length, searched, enriched, details };
}
