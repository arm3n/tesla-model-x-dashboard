import { Database } from "bun:sqlite";
import type { Listing } from "./scraper/types.ts";
import { resolve } from "path";
import { computeCompleteness } from "./completeness.ts";
import { isEmptyValue, isBadTitle } from "./rules.ts";

/** The live database. Tests must never open it. */
const LIVE_DB_PATH = resolve(import.meta.dir, "../data/listings.db");

/** Default view shows cars seen within this many days. */
export const SEEN_WINDOW_DAYS = 14;

let _db: Database | null = null;
let _dbPath: string | null = null;

/** Resolve the DB path from DASHBOARD_DB (read on every call), refusing the live DB under test. */
function resolveDbPath(): string {
  const env = process.env.DASHBOARD_DB;
  const path = env ? resolve(env) : LIVE_DB_PATH;
  if (process.env.NODE_ENV === "test") {
    if (!env) throw new Error("DASHBOARD_DB must be set under test");
    if (path.toLowerCase() === LIVE_DB_PATH.toLowerCase()) {
      throw new Error("DASHBOARD_DB points at the live database; refused under test");
    }
  }
  return path;
}

export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
    _dbPath = null;
  }
}

export function getDb(): Database {
  const path = resolveDbPath();
  if (_db && _dbPath === path) return _db;
  closeDb();

  _db = new Database(path, { create: true });
  _dbPath = path;
  _db.exec("PRAGMA journal_mode = WAL");
  _db.exec("PRAGMA foreign_keys = ON");

  _db.exec(`
    CREATE TABLE IF NOT EXISTS listings (
      vin TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      url TEXT NOT NULL,
      price INTEGER NOT NULL,
      mileage INTEGER NOT NULL,
      year INTEGER NOT NULL,
      trim TEXT NOT NULL DEFAULT '',
      exteriorColor TEXT NOT NULL DEFAULT '',
      interiorColor TEXT NOT NULL DEFAULT '',
      seatCount INTEGER,
      hw4Status TEXT NOT NULL DEFAULT 'no',
      dealerName TEXT NOT NULL DEFAULT '',
      dealerLocation TEXT NOT NULL DEFAULT '',
      imageUrl TEXT,
      listedDate TEXT,
      firstSeen TEXT NOT NULL,
      lastSeen TEXT NOT NULL,
      isActive INTEGER NOT NULL DEFAULT 1,
      titleStatus TEXT,
      accidentHistory TEXT NOT NULL DEFAULT 'unknown',
      completeness_score INTEGER NOT NULL DEFAULT 0,
      url_verified INTEGER NOT NULL DEFAULT 0
    )
  `);

  // Migrate: add columns if missing (for existing DBs)
  try { _db.exec("ALTER TABLE listings ADD COLUMN titleStatus TEXT"); } catch {}
  try { _db.exec("ALTER TABLE listings ADD COLUMN accidentHistory TEXT NOT NULL DEFAULT 'unknown'"); } catch {}
  try { _db.exec("ALTER TABLE listings ADD COLUMN completeness_score INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { _db.exec("ALTER TABLE listings ADD COLUMN url_verified INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { _db.exec("ALTER TABLE listings ADD COLUMN possiblySold TEXT"); } catch {}

  _db.exec(`
    CREATE TABLE IF NOT EXISTS price_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vin TEXT NOT NULL,
      price INTEGER NOT NULL,
      date TEXT NOT NULL,
      FOREIGN KEY (vin) REFERENCES listings(vin)
    )
  `);

  _db.exec(`
    CREATE INDEX IF NOT EXISTS idx_price_history_vin ON price_history(vin)
  `);

  _db.exec(`
    CREATE TABLE IF NOT EXISTS excluded_vins (
      vin TEXT PRIMARY KEY,
      reason TEXT NOT NULL DEFAULT '',
      excludedAt TEXT NOT NULL
    )
  `);

  _db.exec(`
    CREATE TABLE IF NOT EXISTS favorites (
      vin TEXT PRIMARY KEY,
      note TEXT NOT NULL DEFAULT '',
      favoritedAt TEXT NOT NULL
    )
  `);

  _db.exec(`
    CREATE TABLE IF NOT EXISTS hw4_overrides (
      vin TEXT PRIMARY KEY,
      hw4Status TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);

  _db.exec(`
    CREATE TABLE IF NOT EXISTS url_overrides (
      vin TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);

  _db.exec(`
    CREATE TABLE IF NOT EXISTS listing_overrides (
      vin TEXT PRIMARY KEY,
      price INTEGER,
      mileage INTEGER,
      year INTEGER,
      trim TEXT,
      exteriorColor TEXT,
      interiorColor TEXT,
      seatCount INTEGER,
      dealerName TEXT,
      dealerLocation TEXT,
      titleStatus TEXT,
      accidentHistory TEXT,
      updatedAt TEXT NOT NULL
    )
  `);

  _db.exec(`
    CREATE TABLE IF NOT EXISTS scraper_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      refreshId TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      rawCount INTEGER NOT NULL DEFAULT 0,
      dedupedCount INTEGER NOT NULL DEFAULT 0,
      filteredCount INTEGER NOT NULL DEFAULT 0,
      errorMessage TEXT,
      durationMs INTEGER NOT NULL DEFAULT 0,
      timestamp TEXT NOT NULL
    )
  `);

  _db.exec(`
    CREATE INDEX IF NOT EXISTS idx_scraper_logs_ts ON scraper_logs(timestamp)
  `);

  // Migration: add type column to scraper_logs (refresh/rescrape/enrich)
  try { _db.exec("ALTER TABLE scraper_logs ADD COLUMN type TEXT NOT NULL DEFAULT 'refresh'"); } catch {}

  _db.exec(`
    CREATE TABLE IF NOT EXISTS enrichment_cache (
      vin TEXT PRIMARY KEY,
      price INTEGER,
      mileage INTEGER,
      interiorColor TEXT,
      exteriorColor TEXT,
      dealerUrl TEXT,
      imageUrl TEXT,
      searchedAt TEXT NOT NULL
    )
  `);

  // Migration: add imageUrl column if missing (existing DBs)
  try {
    _db.exec(`ALTER TABLE enrichment_cache ADD COLUMN imageUrl TEXT`);
  } catch {}

  // One-time steps, recorded so they never run twice
  _db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const purgeKey = "enrichment_cache_purged_exact_vin_v1";
  if (!_db.prepare("SELECT 1 FROM meta WHERE key = ?").get(purgeKey)) {
    // Rows written by the old parser (page-wide regex, other cars' JSON-LD) can't be trusted
    const conn = _db;
    conn.transaction(() => {
      const removed = conn.prepare("DELETE FROM enrichment_cache").run().changes;
      conn.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(purgeKey, JSON.stringify({ at: new Date().toISOString(), removed }));
    })();
  }

  return _db;
}

/** Stored row shape used by the upsert merge. */
interface StoredRow {
  vin: string;
  source: string;
  url: string;
  price: number;
  mileage: number;
  year: number;
  trim: string;
  exteriorColor: string;
  interiorColor: string;
  seatCount: number | null;
  hw4Status: string;
  dealerName: string;
  dealerLocation: string;
  imageUrl: string | null;
  listedDate: string | null;
  firstSeen: string;
  titleStatus: string | null;
  accidentHistory: string;
}

const validPrice = (n: number) => Number.isFinite(n) && n >= 1000;
const validMileage = (n: number) => Number.isFinite(n) && n > 0;
const validYear = (n: number) => Number.isFinite(n) && n >= 2000;
const validSeats = (n: number | null | undefined): n is number => n != null && Number.isFinite(n) && n > 0;

/** Ensure a value is a primitive string (SQLite rejects objects/undefined). */
const toStr = (v: unknown): string =>
  v == null ? "" : typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
const toNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

/** Pick the incoming text value unless it is blank or a placeholder. */
function pickText(incoming: unknown, stored: string): string {
  const s = toStr(incoming);
  return isEmptyValue(s) ? stored : s;
}
function pickNullableText(incoming: unknown, stored: string | null): string | null {
  const s = toStr(incoming);
  return isEmptyValue(s) ? stored : s;
}

/**
 * Upsert listings. The newest sighting wins source, url and every valid or
 * non-empty field; blanks and placeholders keep the stored value; a bad title
 * or an accident is never washed away. Rules are computed here in TypeScript
 * over the pre-fetched rows, then written with INSERT ... ON CONFLICT DO UPDATE
 * (never INSERT OR REPLACE: price_history has a foreign key to listings).
 */
export function upsertListings(listings: Listing[]): void {
  if (listings.length === 0) return;
  const db = getDb();

  const upsert = db.prepare(`
    INSERT INTO listings (
      vin, source, url, price, mileage, year, trim,
      exteriorColor, interiorColor, seatCount, hw4Status,
      dealerName, dealerLocation, imageUrl, listedDate,
      firstSeen, lastSeen, isActive, titleStatus, accidentHistory,
      completeness_score, url_verified
    ) VALUES (
      $vin, $source, $url, $price, $mileage, $year, $trim,
      $exteriorColor, $interiorColor, $seatCount, $hw4Status,
      $dealerName, $dealerLocation, $imageUrl, $listedDate,
      $firstSeen, $lastSeen, 1, $titleStatus, $accidentHistory,
      $completenessScore, $urlVerified
    )
    ON CONFLICT(vin) DO UPDATE SET
      source = $source,
      url = $url,
      price = $price,
      mileage = $mileage,
      year = $year,
      trim = $trim,
      exteriorColor = $exteriorColor,
      interiorColor = $interiorColor,
      seatCount = $seatCount,
      hw4Status = $hw4Status,
      dealerName = $dealerName,
      dealerLocation = $dealerLocation,
      imageUrl = $imageUrl,
      listedDate = $listedDate,
      lastSeen = $lastSeen,
      isActive = 1,
      titleStatus = $titleStatus,
      accidentHistory = $accidentHistory,
      completeness_score = $completenessScore,
      url_verified = $urlVerified,
      possiblySold = NULL
  `);

  const insertPrice = db.prepare(`
    INSERT INTO price_history (vin, price, date) VALUES ($vin, $price, $date)
  `);

  const now = new Date().toISOString();

  // Bulk-fetch existing rows and overrides (no per-listing SELECT)
  const existing = new Map<string, StoredRow>();
  const vins = listings.map(l => l.vin);
  for (let i = 0; i < vins.length; i += 500) {
    const chunk = vins.slice(i, i + 500);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = db.prepare(`SELECT * FROM listings WHERE vin IN (${placeholders})`).all(...chunk) as StoredRow[];
    for (const r of rows) existing.set(r.vin, r);
  }
  const urlOverrides = new Map(
    (db.prepare("SELECT vin, url FROM url_overrides").all() as { vin: string; url: string }[]).map(r => [r.vin, r.url]),
  );
  const hw4Overrides = new Set(
    (db.prepare("SELECT vin FROM hw4_overrides").all() as { vin: string }[]).map(r => r.vin),
  );
  const priceOverrides = new Set(
    (db.prepare("SELECT vin FROM listing_overrides WHERE price IS NOT NULL").all() as { vin: string }[]).map(r => r.vin),
  );

  const transaction = db.transaction(() => {
    for (const listing of listings) {
      const old = existing.get(listing.vin);
      const inPrice = toNum(listing.price);
      const inMileage = toNum(listing.mileage);
      const inYear = toNum(listing.year);
      const inSeats = listing.seatCount;
      const inUrl = toStr(listing.url);
      const inTitle = toStr(listing.titleStatus);
      const inAccident = toStr(listing.accidentHistory) || "unknown";

      let merged: Omit<StoredRow, "vin" | "firstSeen">;
      if (!old) {
        merged = {
          source: toStr(listing.source),
          url: urlOverrides.get(listing.vin) ?? inUrl,
          price: validPrice(inPrice) ? inPrice : 0,
          mileage: validMileage(inMileage) ? inMileage : 0,
          year: inYear,
          trim: toStr(listing.trim),
          exteriorColor: toStr(listing.exteriorColor),
          interiorColor: toStr(listing.interiorColor),
          seatCount: validSeats(inSeats) ? inSeats : null,
          hw4Status: toStr(listing.hw4Status) || "no",
          dealerName: toStr(listing.dealerName),
          dealerLocation: toStr(listing.dealerLocation),
          imageUrl: pickNullableText(listing.imageUrl, null),
          listedDate: pickNullableText(listing.listedDate, null),
          titleStatus: isEmptyValue(inTitle) ? null : inTitle,
          accidentHistory: inAccident,
        };
      } else {
        const keepTitle = isEmptyValue(inTitle) || (isBadTitle(old.titleStatus) && !isBadTitle(inTitle));
        const keepAccident = isEmptyValue(inAccident) || old.accidentHistory === "accident";
        merged = {
          source: toStr(listing.source) || old.source,
          url: urlOverrides.get(listing.vin) ?? (isEmptyValue(inUrl) ? old.url : inUrl),
          price: validPrice(inPrice) ? inPrice : old.price,
          mileage: validMileage(inMileage) ? inMileage : old.mileage,
          year: validYear(inYear) ? inYear : old.year,
          trim: pickText(listing.trim, old.trim),
          exteriorColor: pickText(listing.exteriorColor, old.exteriorColor),
          interiorColor: pickText(listing.interiorColor, old.interiorColor),
          seatCount: validSeats(inSeats) ? inSeats : old.seatCount,
          hw4Status: hw4Overrides.has(listing.vin) ? old.hw4Status : (toStr(listing.hw4Status) || "no"),
          dealerName: pickText(listing.dealerName, old.dealerName),
          dealerLocation: pickText(listing.dealerLocation, old.dealerLocation),
          imageUrl: pickNullableText(listing.imageUrl, old.imageUrl),
          listedDate: pickNullableText(listing.listedDate, old.listedDate),
          titleStatus: keepTitle ? old.titleStatus : inTitle,
          accidentHistory: keepAccident ? old.accidentHistory : inAccident,
        };

        // Price history: only a real change to a positive price, never for a manually priced VIN
        if (merged.price !== old.price && merged.price > 0 && !priceOverrides.has(listing.vin)) {
          insertPrice.run({ $vin: listing.vin, $price: merged.price, $date: now });
        }
      }

      const urlVerified = listing.urlVerified ?? true;
      const completenessScore = computeCompleteness({
        vin: listing.vin,
        source: merged.source as Listing["source"],
        url: merged.url,
        price: merged.price,
        mileage: merged.mileage,
        year: merged.year,
        trim: merged.trim,
        exteriorColor: merged.exteriorColor,
        interiorColor: merged.interiorColor,
        seatCount: merged.seatCount,
        dealerName: merged.dealerName,
        dealerLocation: merged.dealerLocation,
        imageUrl: merged.imageUrl,
        listedDate: merged.listedDate,
        titleStatus: merged.titleStatus,
        accidentHistory: merged.accidentHistory as Listing["accidentHistory"],
      }, urlVerified);

      upsert.run({
        $vin: listing.vin,
        $source: merged.source,
        $url: merged.url,
        $price: merged.price,
        $mileage: merged.mileage,
        $year: merged.year,
        $trim: merged.trim,
        $exteriorColor: merged.exteriorColor,
        $interiorColor: merged.interiorColor,
        $seatCount: merged.seatCount,
        $hw4Status: merged.hw4Status,
        $dealerName: merged.dealerName,
        $dealerLocation: merged.dealerLocation,
        $imageUrl: merged.imageUrl,
        $listedDate: merged.listedDate,
        $firstSeen: toStr(listing.firstSeen) || now,
        $lastSeen: toStr(listing.lastSeen) || now,
        $titleStatus: merged.titleStatus,
        $accidentHistory: merged.accidentHistory,
        $completenessScore: completenessScore,
        $urlVerified: urlVerified ? 1 : 0,
      });
    }
  });

  transaction();
}

export function markPossiblySold(vins: string[]): void {
  if (vins.length === 0) return;
  const db = getDb();
  const now = new Date().toISOString();
  db.transaction(() => {
    for (let i = 0; i < vins.length; i += 500) {
      const chunk = vins.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      db.prepare(`UPDATE listings SET possiblySold = ? WHERE vin IN (${placeholders}) AND possiblySold IS NULL`).run(now, ...chunk);
    }
  })();
}

export function clearPossiblySold(vins: string[]): void {
  if (vins.length === 0) return;
  const db = getDb();
  db.transaction(() => {
    for (let i = 0; i < vins.length; i += 500) {
      const chunk = vins.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      db.prepare(`UPDATE listings SET possiblySold = NULL WHERE vin IN (${placeholders})`).run(...chunk);
    }
  })();
}

export function getFilteredListings(now: number = Date.now()): (Listing & { isFavorite: boolean; e_price: number | null; e_mileage: number | null; e_interiorColor: string | null; e_exteriorColor: string | null; e_imageUrl: string | null; e_dealerUrl: string | null; e_searchedAt: string | null })[] {
  const db = getDb();
  const seenCutoff = new Date(now - SEEN_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare(
      `
    SELECT l.*,
      CASE WHEN f.vin IS NOT NULL THEN 1 ELSE 0 END AS isFavorite,
      e.price AS e_price, e.mileage AS e_mileage,
      e.interiorColor AS e_interiorColor, e.exteriorColor AS e_exteriorColor,
      e.imageUrl AS e_imageUrl, e.dealerUrl AS e_dealerUrl, e.searchedAt AS e_searchedAt
    FROM listings l
    LEFT JOIN favorites f ON l.vin = f.vin
    LEFT JOIN enrichment_cache e ON l.vin = e.vin
    WHERE l.isActive = 1
      AND l.vin NOT IN (SELECT vin FROM excluded_vins)
      AND l.hw4Status IN ('confirmed', 'likely', 'uncertain', 'ask dealer')
      AND (l.interiorColor IS NULL OR LOWER(l.interiorColor) LIKE '%white%'
           OR LOWER(l.interiorColor) NOT LIKE '%black%')
      AND (l.seatCount = 6 OR l.seatCount IS NULL)
      AND (l.trim = 'Plaid' OR l.trim IS NULL OR l.trim = '')
      AND l.price <= 85000
      AND (l.titleStatus IS NULL OR LOWER(l.titleStatus) NOT IN ('salvage', 'rebuilt', 'flood', 'lemon', 'junk', 'branded'))
      AND l.accidentHistory != 'accident'
      AND l.mileage <= 50000
      AND l.lastSeen >= $seenCutoff
    ORDER BY isFavorite DESC, l.price ASC
  `
    )
    .all({ $seenCutoff: seenCutoff }) as any[];

  return rows.map((r: any) => ({ ...r, isActive: r.isActive === 1, isFavorite: r.isFavorite === 1 }));
}

export function getAllListings(): (Listing & { isFavorite: boolean; e_price: number | null; e_mileage: number | null; e_interiorColor: string | null; e_exteriorColor: string | null; e_imageUrl: string | null; e_dealerUrl: string | null; e_searchedAt: string | null })[] {
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT l.*,
        CASE WHEN f.vin IS NOT NULL THEN 1 ELSE 0 END AS isFavorite,
        e.price AS e_price, e.mileage AS e_mileage,
        e.interiorColor AS e_interiorColor, e.exteriorColor AS e_exteriorColor,
        e.imageUrl AS e_imageUrl, e.dealerUrl AS e_dealerUrl, e.searchedAt AS e_searchedAt
      FROM listings l
      LEFT JOIN favorites f ON l.vin = f.vin
      LEFT JOIN enrichment_cache e ON l.vin = e.vin
      WHERE l.isActive = 1
      ORDER BY isFavorite DESC, l.price ASC
    `)
    .all() as any[];
  return rows.map((r: any) => ({ ...r, isActive: r.isActive === 1, isFavorite: r.isFavorite === 1 }));
}

export function getExistingListingsMap(): Map<string, Listing> {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM listings").all() as (Omit<Listing, "isActive"> & {
    isActive: number;
  })[];
  const map = new Map<string, Listing>();
  for (const r of rows) {
    map.set(r.vin, { ...r, isActive: r.isActive === 1 });
  }
  return map;
}

export function getPriceHistory(
  vin: string
): { price: number; date: string }[] {
  const db = getDb();
  return db
    .prepare(
      "SELECT price, date FROM price_history WHERE vin = $vin ORDER BY date ASC"
    )
    .all({ $vin: vin }) as { price: number; date: string }[];
}

export function excludeVin(vin: string, reason: string = ""): void {
  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO excluded_vins (vin, reason, excludedAt)
     VALUES ($vin, $reason, $excludedAt)`
  ).run({
    $vin: vin,
    $reason: reason,
    $excludedAt: new Date().toISOString(),
  });
}

export function unexcludeVin(vin: string): void {
  const db = getDb();
  db.prepare("DELETE FROM excluded_vins WHERE vin = $vin").run({ $vin: vin });
}

export function getExcludedVins(): { vin: string; reason: string; excludedAt: string }[] {
  const db = getDb();
  return db
    .prepare("SELECT vin, reason, excludedAt FROM excluded_vins ORDER BY excludedAt DESC")
    .all() as { vin: string; reason: string; excludedAt: string }[];
}

export function isExcluded(vin: string): boolean {
  const db = getDb();
  const row = db
    .prepare("SELECT 1 FROM excluded_vins WHERE vin = $vin")
    .get({ $vin: vin });
  return !!row;
}

// --- HW4 manual overrides ---

export function setHw4Override(vin: string, hw4Status: string): void {
  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO hw4_overrides (vin, hw4Status, updatedAt)
     VALUES ($vin, $hw4Status, $updatedAt)`
  ).run({ $vin: vin, $hw4Status: hw4Status, $updatedAt: new Date().toISOString() });
  // Also update the listings table so it takes effect immediately
  db.prepare("UPDATE listings SET hw4Status = $hw4Status WHERE vin = $vin")
    .run({ $hw4Status: hw4Status, $vin: vin });
}

export function getHw4Overrides(): Map<string, string> {
  const db = getDb();
  const rows = db.prepare("SELECT vin, hw4Status FROM hw4_overrides").all() as { vin: string; hw4Status: string }[];
  return new Map(rows.map(r => [r.vin, r.hw4Status]));
}

// --- URL overrides ---

export function setUrlOverride(vin: string, url: string): void {
  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO url_overrides (vin, url, updatedAt)
     VALUES ($vin, $url, $updatedAt)`
  ).run({ $vin: vin, $url: url, $updatedAt: new Date().toISOString() });
  // Apply immediately to the listings table
  db.prepare("UPDATE listings SET url = $url WHERE vin = $vin")
    .run({ $url: url, $vin: vin });
}

export function removeUrlOverride(vin: string): void {
  const db = getDb();
  db.prepare("DELETE FROM url_overrides WHERE vin = $vin").run({ $vin: vin });
}

export function getUrlOverrides(): { vin: string; url: string; updatedAt: string }[] {
  const db = getDb();
  return db
    .prepare("SELECT vin, url, updatedAt FROM url_overrides ORDER BY updatedAt DESC")
    .all() as { vin: string; url: string; updatedAt: string }[];
}

// --- Favorites ---

export function favoriteVin(vin: string, note: string = ""): void {
  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO favorites (vin, note, favoritedAt)
     VALUES ($vin, $note, $favoritedAt)`
  ).run({ $vin: vin, $note: note, $favoritedAt: new Date().toISOString() });
}

export function unfavoriteVin(vin: string): void {
  const db = getDb();
  db.prepare("DELETE FROM favorites WHERE vin = $vin").run({ $vin: vin });
}

export function getFavorites(): { vin: string; note: string; favoritedAt: string }[] {
  const db = getDb();
  return db
    .prepare("SELECT vin, note, favoritedAt FROM favorites ORDER BY favoritedAt DESC")
    .all() as { vin: string; note: string; favoritedAt: string }[];
}

export function isFavorite(vin: string): boolean {
  const db = getDb();
  return !!db.prepare("SELECT 1 FROM favorites WHERE vin = $vin").get({ $vin: vin });
}

// --- Scraper Logs ---

export interface ScraperLogEntry {
  refreshId: string;
  source: string;
  status: "success" | "error" | "skipped" | "timeout" | "empty" | "unchecked" | "disabled";
  rawCount: number;
  dedupedCount: number;
  filteredCount: number;
  errorMessage: string | null;
  durationMs: number;
  timestamp: string;
  type: "refresh" | "rescrape" | "enrich";
}

export function insertScraperLog(entry: ScraperLogEntry): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO scraper_logs (refreshId, source, status, rawCount, dedupedCount, filteredCount, errorMessage, durationMs, timestamp, type)
    VALUES ($refreshId, $source, $status, $rawCount, $dedupedCount, $filteredCount, $errorMessage, $durationMs, $timestamp, $type)
  `).run({
    $refreshId: entry.refreshId,
    $source: entry.source,
    $status: entry.status,
    $rawCount: entry.rawCount,
    $dedupedCount: entry.dedupedCount,
    $filteredCount: entry.filteredCount,
    $errorMessage: entry.errorMessage,
    $durationMs: entry.durationMs,
    $timestamp: entry.timestamp,
    $type: entry.type || "refresh",
  });
}

export function getScraperLogs(limit: number = 50): ScraperLogEntry[] {
  const db = getDb();
  return db.prepare(`
    SELECT refreshId, source, status, rawCount, dedupedCount, filteredCount, errorMessage, durationMs, timestamp,
           COALESCE(type, 'refresh') as type
    FROM scraper_logs
    ORDER BY timestamp DESC, id DESC
    LIMIT $limit
  `).all({ $limit: limit }) as ScraperLogEntry[];
}

// --- Listing field overrides ---

const OVERRIDE_FIELDS = [
  'price', 'mileage', 'year', 'trim', 'exteriorColor', 'interiorColor',
  'seatCount', 'dealerName', 'dealerLocation', 'titleStatus', 'accidentHistory',
] as const;

export function updateListingFields(vin: string, fields: Record<string, any>): void {
  const db = getDb();

  // Get existing overrides to merge (preserve fields not being updated)
  const existing = db.prepare('SELECT * FROM listing_overrides WHERE vin = ?').get(vin) as any;
  const now = new Date().toISOString();

  const merged: Record<string, any> = {};
  for (const f of OVERRIDE_FIELDS) {
    merged[f] = fields[f] !== undefined ? fields[f] : (existing?.[f] ?? null);
  }

  db.prepare(`
    INSERT OR REPLACE INTO listing_overrides (vin, price, mileage, year, trim, exteriorColor, interiorColor, seatCount, dealerName, dealerLocation, titleStatus, accidentHistory, updatedAt)
    VALUES ($vin, $price, $mileage, $year, $trim, $exteriorColor, $interiorColor, $seatCount, $dealerName, $dealerLocation, $titleStatus, $accidentHistory, $updatedAt)
  `).run({
    $vin: vin,
    $price: merged.price,
    $mileage: merged.mileage,
    $year: merged.year,
    $trim: merged.trim,
    $exteriorColor: merged.exteriorColor,
    $interiorColor: merged.interiorColor,
    $seatCount: merged.seatCount,
    $dealerName: merged.dealerName,
    $dealerLocation: merged.dealerLocation,
    $titleStatus: merged.titleStatus,
    $accidentHistory: merged.accidentHistory,
    $updatedAt: now,
  });

  // Apply directly to listings table
  const setClauses: string[] = [];
  const params: Record<string, any> = { $vin: vin };
  for (const [key, value] of Object.entries(fields)) {
    if (OVERRIDE_FIELDS.includes(key as any) && value !== undefined) {
      setClauses.push(`${key} = $${key}`);
      params[`$${key}`] = value;
    }
  }
  if (setClauses.length > 0) {
    db.prepare(`UPDATE listings SET ${setClauses.join(', ')} WHERE vin = $vin`).run(params);
  }
}

export function removeListingOverrides(vin: string): void {
  const db = getDb();
  db.prepare('DELETE FROM listing_overrides WHERE vin = ?').run(vin);
}

export function getListingOverrides(): { vin: string; fields: Record<string, any>; updatedAt: string }[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM listing_overrides').all() as any[];
  return rows.map(r => {
    const fields: Record<string, any> = {};
    for (const f of OVERRIDE_FIELDS) {
      if (r[f] != null) fields[f] = r[f];
    }
    return { vin: r.vin, fields, updatedAt: r.updatedAt };
  });
}

// --- Enrichment cache ---

export interface EnrichmentData {
  price?: number;
  mileage?: number;
  interiorColor?: string;
  exteriorColor?: string;
  imageUrl?: string;
  dealerUrl?: string;
}

/** Get active filtered listings missing price, mileage, interior color, or image, not enriched in last 7 days */
export function getEnrichmentCandidates(): { vin: string; price: number; mileage: number; interiorColor: string; imageUrl: string; dealerName: string; dealerLocation: string }[] {
  const db = getDb();
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  return db.prepare(`
    SELECT l.vin, l.price, l.mileage, l.interiorColor, l.imageUrl, l.dealerName, l.dealerLocation
    FROM listings l
    WHERE l.isActive = 1
      AND l.vin NOT IN (SELECT vin FROM excluded_vins)
      AND (l.price = 0 OR l.mileage = 0 OR l.interiorColor = '' OR l.interiorColor IS NULL
           OR l.imageUrl IS NULL OR l.imageUrl = '')
      AND l.vin NOT IN (SELECT vin FROM enrichment_cache WHERE searchedAt > $cutoff)
    ORDER BY
      (CASE WHEN l.price = 0 THEN 1 ELSE 0 END) +
      (CASE WHEN l.mileage = 0 THEN 1 ELSE 0 END) +
      (CASE WHEN l.interiorColor = '' OR l.interiorColor IS NULL THEN 1 ELSE 0 END) +
      (CASE WHEN l.imageUrl IS NULL OR l.imageUrl = '' THEN 1 ELSE 0 END) DESC
  `).all({ $cutoff: sevenDaysAgo }) as { vin: string; price: number; mileage: number; interiorColor: string; imageUrl: string; dealerName: string; dealerLocation: string }[];
}

/** Save enrichment results (upsert into enrichment_cache) */
export function saveEnrichment(vin: string, data: EnrichmentData): void {
  const db = getDb();
  db.prepare(`
    INSERT OR REPLACE INTO enrichment_cache (vin, price, mileage, interiorColor, exteriorColor, imageUrl, dealerUrl, searchedAt)
    VALUES ($vin, $price, $mileage, $interiorColor, $exteriorColor, $imageUrl, $dealerUrl, $searchedAt)
  `).run({
    $vin: vin,
    $price: data.price ?? null,
    $mileage: data.mileage ?? null,
    $interiorColor: data.interiorColor ?? null,
    $exteriorColor: data.exteriorColor ?? null,
    $imageUrl: data.imageUrl ?? null,
    $dealerUrl: data.dealerUrl ?? null,
    $searchedAt: new Date().toISOString(),
  });
}

/** SQL test for a blank or placeholder text column (mirrors isEmptyValue in rules.ts). */
const blankSql = (col: string) =>
  `(${col} IS NULL OR lower(trim(${col})) IN ('', 'unspecified', 'unknown', 'n/a', '?', '-'))`;

/**
 * Apply enrichment cache: fill only blank or zero fields in listings. Never
 * writes listings.url. Callers run applyListingOverrides() right after, so
 * manual edits always win.
 */
export function applyEnrichmentCache(): void {
  const db = getDb();
  db.exec(`
    UPDATE listings SET
      price = CASE WHEN listings.price = 0 AND e.price IS NOT NULL AND e.price > 0 THEN e.price ELSE listings.price END,
      mileage = CASE WHEN listings.mileage = 0 AND e.mileage IS NOT NULL AND e.mileage > 0 THEN e.mileage ELSE listings.mileage END,
      interiorColor = CASE WHEN ${blankSql("listings.interiorColor")} AND NOT ${blankSql("e.interiorColor")} THEN e.interiorColor ELSE listings.interiorColor END,
      exteriorColor = CASE WHEN ${blankSql("listings.exteriorColor")} AND NOT ${blankSql("e.exteriorColor")} THEN e.exteriorColor ELSE listings.exteriorColor END,
      imageUrl = CASE WHEN (listings.imageUrl IS NULL OR listings.imageUrl = '') AND e.imageUrl IS NOT NULL AND e.imageUrl != '' THEN e.imageUrl ELSE listings.imageUrl END
    FROM enrichment_cache e
    WHERE listings.vin = e.vin
  `);
}

/** Get enrichment map: vin -> { fields enriched, values, dealerUrl, searchedAt } */
export function getEnrichmentMap(): Map<string, { fields: string[]; values: Record<string, any>; dealerUrl: string | null; searchedAt: string }> {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM enrichment_cache').all() as any[];
  const map = new Map<string, { fields: string[]; values: Record<string, any>; dealerUrl: string | null; searchedAt: string }>();
  for (const r of rows) {
    const fields: string[] = [];
    const values: Record<string, any> = {};
    if (r.price != null && r.price > 0) { fields.push('price'); values.price = r.price; }
    if (r.mileage != null && r.mileage > 0) { fields.push('mileage'); values.mileage = r.mileage; }
    if (r.interiorColor != null && r.interiorColor !== '') { fields.push('interiorColor'); values.interiorColor = r.interiorColor; }
    if (r.exteriorColor != null && r.exteriorColor !== '') { fields.push('exteriorColor'); values.exteriorColor = r.exteriorColor; }
    if (r.imageUrl != null && r.imageUrl !== '') { fields.push('imageUrl'); values.imageUrl = r.imageUrl; }
    map.set(r.vin, { fields, values, dealerUrl: r.dealerUrl || null, searchedAt: r.searchedAt });
  }
  return map;
}

/** Get enrichment data for a single VIN (avoids loading entire map) */
export function getEnrichmentByVin(vin: string): { fields: string[]; values: Record<string, any>; dealerUrl: string | null; searchedAt: string } | null {
  const db = getDb();
  const r = db.prepare('SELECT * FROM enrichment_cache WHERE vin = ?').get(vin) as any;
  if (!r) return null;
  const fields: string[] = [];
  const values: Record<string, any> = {};
  if (r.price != null && r.price > 0) { fields.push('price'); values.price = r.price; }
  if (r.mileage != null && r.mileage > 0) { fields.push('mileage'); values.mileage = r.mileage; }
  if (r.interiorColor != null && r.interiorColor !== '') { fields.push('interiorColor'); values.interiorColor = r.interiorColor; }
  if (r.exteriorColor != null && r.exteriorColor !== '') { fields.push('exteriorColor'); values.exteriorColor = r.exteriorColor; }
  if (r.imageUrl != null && r.imageUrl !== '') { fields.push('imageUrl'); values.imageUrl = r.imageUrl; }
  return { fields, values, dealerUrl: r.dealerUrl || null, searchedAt: r.searchedAt };
}

/** Delete enrichment cache rows for specific VINs (forces re-enrichment) */
export function clearEnrichmentCache(vins: string[]): void {
  const db = getDb();
  if (vins.length === 0) return;
  const placeholders = vins.map(() => '?').join(',');
  db.prepare(`DELETE FROM enrichment_cache WHERE vin IN (${placeholders})`).run(...vins);
}

/** Get listing data for specific VINs */
export function getListingsByVins(vins: string[]): { vin: string; price: number; mileage: number; interiorColor: string; imageUrl: string; dealerName: string; dealerLocation: string }[] {
  const db = getDb();
  if (vins.length === 0) return [];
  const placeholders = vins.map(() => '?').join(',');
  return db.prepare(`
    SELECT vin, price, mileage, interiorColor, imageUrl, dealerName, dealerLocation
    FROM listings WHERE vin IN (${placeholders})
  `).all(...vins) as { vin: string; price: number; mileage: number; interiorColor: string; imageUrl: string; dealerName: string; dealerLocation: string }[];
}

/** Re-apply all listing_overrides after a scraper refresh upsert */
export function applyListingOverrides(): void {
  const db = getDb();
  const overrides = db.prepare('SELECT * FROM listing_overrides').all() as any[];
  if (overrides.length === 0) return;

  const update = db.prepare(`
    UPDATE listings SET
      price = CASE WHEN $price IS NOT NULL THEN $price ELSE price END,
      mileage = CASE WHEN $mileage IS NOT NULL THEN $mileage ELSE mileage END,
      year = CASE WHEN $year IS NOT NULL THEN $year ELSE year END,
      trim = CASE WHEN $trim IS NOT NULL THEN $trim ELSE trim END,
      exteriorColor = CASE WHEN $exteriorColor IS NOT NULL THEN $exteriorColor ELSE exteriorColor END,
      interiorColor = CASE WHEN $interiorColor IS NOT NULL THEN $interiorColor ELSE interiorColor END,
      seatCount = CASE WHEN $seatCount IS NOT NULL THEN $seatCount ELSE seatCount END,
      dealerName = CASE WHEN $dealerName IS NOT NULL THEN $dealerName ELSE dealerName END,
      dealerLocation = CASE WHEN $dealerLocation IS NOT NULL THEN $dealerLocation ELSE dealerLocation END,
      titleStatus = CASE WHEN $titleStatus IS NOT NULL THEN $titleStatus ELSE titleStatus END,
      accidentHistory = CASE WHEN $accidentHistory IS NOT NULL THEN $accidentHistory ELSE accidentHistory END
    WHERE vin = $vin
  `);

  const transaction = db.transaction(() => {
    for (const o of overrides) {
      update.run({
        $vin: o.vin,
        $price: o.price,
        $mileage: o.mileage,
        $year: o.year,
        $trim: o.trim,
        $exteriorColor: o.exteriorColor,
        $interiorColor: o.interiorColor,
        $seatCount: o.seatCount,
        $dealerName: o.dealerName,
        $dealerLocation: o.dealerLocation,
        $titleStatus: o.titleStatus,
        $accidentHistory: o.accidentHistory,
      });
    }
  });
  transaction();
}

// --- Purge non-Plaid listings ---

/**
 * Delete non-Plaid Model X listings, judged by VIN only.
 * VIN position 8 (1-indexed): '6' = Plaid, '5' = Long Range.
 * Only scraped data is deleted; favorites, exclusions and overrides are kept.
 */
export function purgeNonPlaid(): number {
  const db = getDb();

  const condition = `length(vin) = 17 AND substr(vin, 4, 1) = 'X' AND substr(vin, 8, 1) != '6'`;

  const nonPlaid = db.prepare(`SELECT vin FROM listings WHERE ${condition}`).all() as { vin: string }[];
  if (nonPlaid.length === 0) return 0;

  const vins = nonPlaid.map(r => r.vin);
  // price_history first: it has a foreign key to listings
  const tables = ["price_history", "enrichment_cache", "listings"];

  // Bulk DELETE using IN clause, chunked to stay under SQLite's 999 variable limit
  const purge = db.transaction(() => {
    for (let i = 0; i < vins.length; i += 500) {
      const chunk = vins.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      for (const table of tables) {
        db.prepare(`DELETE FROM ${table} WHERE vin IN (${placeholders})`).run(...chunk);
      }
    }
  });
  purge();

  return nonPlaid.length;
}
