"""
Fetches Cars.com used Tesla Model X inventory (every trim) using nodriver (undetected Chrome).
Extracts listing data from search result pages and VINs from detail pages.
nodriver bypasses Cars.com's bot detection that blocks plain fetch/curl.

Outputs JSON array of listings to stdout between markers.

Exit codes: 0 complete, 1 crashed, 2 blocked (a search or detail page),
3 a detail page failed (exception or no data; 5 failures in a row also stop
the detail phase early), 5 search data missing, 6 stopped at the search-page
or detail cap with more left and nothing else failed. The first failure sets
the code; the last stderr line is "[Cars.com] FAILED: <reason>". Markers
already printed are flushed before a non-zero exit, so the caller keeps
those results.
"""

import nodriver as uc
import asyncio
import json
import sys

import os as _os
sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))  # proxy_args.py sits beside this script (also under python -I)
from proxy_args import proxy_args  # noqa: E402
import random
import re


def parse_years(argv, default=(2023, 2027)):
    """Model-year range from `--years MIN-MAX` (the TS wrapper passes it)."""
    if "--years" in argv:
        i = argv.index("--years")
        lo, hi = argv[i + 1].split("-")
        return int(lo), int(hi)
    return default


YEAR_MIN, YEAR_MAX = parse_years(sys.argv)

# First failure wins: the exit code and its reason are set together, and the
# entry point prints the reason as the last [Cars.com] stderr line, after the
# "Done" summary, so the TS wrapper reports the real cause.
FAIL = {"code": 0, "reason": ""}


def fail(code, reason):
    """Record a failure (first one wins) and return the run's exit code."""
    print(f"[Cars.com] {reason}", file=sys.stderr)
    if FAIL["code"] == 0:
        FAIL["code"] = code
        FAIL["reason"] = reason
    return FAIL["code"]

SEARCH_URL = (
    "https://www.cars.com/shopping/results/"
    "?stock_type=used&makes[]=tesla&models[]=tesla-model_x"
    "&list_price_max=85000&mileage_max=50000"
    "&maximum_distance=all&page_size=100"
    f"&year_min={YEAR_MIN}&year_max={YEAR_MAX}"
)

# JS to extract listing data from search result cards. One item per
# vehicledetail link, in page order: `url` is the link without its query string
# (sponsored and standard copies of a car differ only there), `fullUrl` keeps it.
# No dedup here: _run dedups cars by VIN/URL and counts distinct fullUrls per page
# for the stop rules. Each card is a <fuse-card data-vehicle-details="{json}">
# whose JSON carries vin, year/price/mileage (as strings), trim, exteriorColor,
# primaryThumbnail and seller{dealerName, city, state}; the card text is the
# fallback for anything missing.
EXTRACT_SEARCH_JS = r"""
(() => {
    const listings = [];
    // Numbers: the rule of toNumber in rules.ts; null unless a positive finite number.
    const num = (v) => {
        if (v === null || v === undefined) return null;
        const n = Math.round(parseFloat(String(v).replace(/[$,\s]/g, '')));
        return Number.isFinite(n) && n > 0 ? n : null;
    };
    const str = (v) => (typeof v === 'string' ? v : '');

    const links = document.querySelectorAll('a[href*="vehicledetail"]');
    for (const link of links) {
        const href = link.getAttribute('href') || '';
        if (!href.includes('vehicledetail')) continue;
        const fullUrl = href.startsWith('http') ? href : 'https://www.cars.com' + href;
        const url = fullUrl.split(/[?#]/)[0];

        // Walk up to find the card container
        let card = link.closest('[data-vehicle-details], fuse-card, [class*="vehicle-card"], .shop-srp-listings__listing');
        if (!card) card = link.parentElement?.parentElement || link;
        const text = card.innerText || card.textContent || '';

        let d = null;
        const raw = card.getAttribute && card.getAttribute('data-vehicle-details');
        if (raw) {
            try {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') d = parsed;
            } catch {}
        }
        const seller = (d && d.seller && typeof d.seller === 'object') ? d.seller : {};

        // Text fallbacks (the card's own text)
        const priceMatch = text.match(/\$([0-9,]+)/);
        const mileageMatch = text.match(/([\d,]+)\s*mi/);
        const yearMatch = text.match(/(20\d\d)\s+Tesla\s+Model\s+X/i);
        const trimMatch = text.match(/Model\s+X\s+(.*?)(?:\n|$)/i);
        // One line only, so a dealer line and a location line are never joined.
        const locMatch = text.match(/^[ \t]*([A-Za-z][A-Za-z .'-]*,[ \t]*[A-Z]{2})\b/m);
        const textPrice = priceMatch ? parseInt(priceMatch[1].replace(/,/g, ''), 10) || 0 : 0;
        const textMileage = mileageMatch ? parseInt(mileageMatch[1].replace(/,/g, ''), 10) || 0 : 0;
        const textYear = yearMatch ? parseInt(yearMatch[1], 10) || 0 : 0;

        // Image
        const img = card.querySelector('img');
        const imgUrl = img ? (img.src || img.getAttribute('data-src') || '') : '';

        // Dealer
        const dealerEl = card.querySelector('[class*="dealer-name"], .dealer-name');
        const textDealer = dealerEl ? dealerEl.textContent.trim() : '';

        let vin = d ? str(d.vin).trim().toUpperCase() : '';
        if (vin.length !== 17) vin = '';
        const city = str(seller.city).trim();
        const state = str(seller.state).trim();

        const item = {
            url: url,
            fullUrl: fullUrl,
            price: (d && num(d.price)) || textPrice,
            mileage: (d && num(d.mileage)) || textMileage,
            year: (d && num(d.year)) || textYear,
            trim: (d && str(d.trim).trim()) || (trimMatch ? trimMatch[1].trim() : ''),
            dealer: str(seller.dealerName).trim() || textDealer,
            location: (city && state) ? city + ', ' + state : (locMatch ? locMatch[1].trim() : ''),
            imageUrl: (d && str(d.primaryThumbnail)) || imgUrl || null,
        };
        if (d && str(d.exteriorColor)) item.exteriorColor = str(d.exteriorColor);
        if (vin) item.vin = vin;
        listings.push(item);
    }
    return JSON.stringify(listings);
})()
"""

# JS (log only) for the search page's own paging metadata, as a JSON string:
# {page, total_pages, total_listings}, each null when absent.
SEARCH_META_JS = r"""
(() => {
    const out = {page: null, total_pages: null, total_listings: null};
    try {
        const el = document.getElementById('CarsWeb.SearchController.index');
        const md = el ? JSON.parse(el.textContent).srp_results.metadata : null;
        if (md && typeof md === 'object') {
            for (const k of Object.keys(out)) {
                if (typeof md[k] === 'number') out[k] = md[k];
            }
        }
    } catch {}
    return JSON.stringify(out);
})()
"""

# JS to extract VIN and details from a detail page
EXTRACT_DETAIL_JS = r"""
(() => {
    const text = document.body.innerText || document.body.textContent || '';

    // VIN: check JSON-LD first (most reliable), then page text
    let ldVin = '';
    let ldMileage = 0;
    let ldPrice = 0;
    let ldDealer = '';
    let ldExtColor = '';
    let ldIntColor = '';
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const s of scripts) {
        try {
            const data = JSON.parse(s.textContent);
            const items = Array.isArray(data) ? data : [data];
            for (const item of items) {
                if (item.vehicleIdentificationNumber) {
                    ldVin = item.vehicleIdentificationNumber;
                }
                if (item.mileageFromOdometer) {
                    const v = item.mileageFromOdometer.value || item.mileageFromOdometer;
                    ldMileage = parseInt(String(v).replace(/,/g, ''), 10) || 0;
                }
                if (item.offers && item.offers.price) {
                    ldPrice = parseInt(String(item.offers.price).replace(/,/g, ''), 10) || 0;
                }
                if (item.offers && item.offers.seller && item.offers.seller.name) {
                    ldDealer = item.offers.seller.name;
                }
                if (item.color) ldExtColor = item.color;
                if (item.vehicleInteriorColor) ldIntColor = item.vehicleInteriorColor;
            }
        } catch {}
    }

    const vinMatch = text.match(/VIN[:\s]*([A-HJ-NPR-Z0-9]{17})/i);
    const vin = String(ldVin || (vinMatch ? vinMatch[1] : '')).toUpperCase();

    // The page's activity JSON carries colors and dealer; used only when it
    // names this page's VIN.
    try {
        const el = document.getElementById('initial-activity-data');
        const act = el ? JSON.parse(el.textContent) : null;
        if (act && typeof act === 'object' && vin.length === 17
                && String(act.vin || '').toUpperCase() === vin) {
            if (!ldExtColor && typeof act.exterior_color === 'string') ldExtColor = act.exterior_color;
            if (!ldIntColor && typeof act.interior_color === 'string') ldIntColor = act.interior_color;
            if (!ldDealer && typeof act.dealer_name === 'string') ldDealer = act.dealer_name;
        }
    } catch {}

    // Colors from page text (fallback)
    const extMatch = text.match(/Exterior\s*[Cc]olor[:\s]*([^\n]+)/);
    const intMatch = text.match(/Interior\s*[Cc]olor[:\s]*([^\n]+)/);

    // Mileage: try multiple patterns
    let mileage = ldMileage;
    if (!mileage) {
        // Try "XX,XXX mi" or "XX,XXX miles" patterns
        const miMatch = text.match(/([\d,]+)\s*mi(?:les?)?(?:\s|$|\.)/i);
        if (miMatch) mileage = parseInt(miMatch[1].replace(/,/g, ''), 10) || 0;
    }
    if (!mileage) {
        // Try "Mileage XX,XXX" pattern
        const mlMatch = text.match(/[Mm]ileage[:\s]*([\d,]+)/);
        if (mlMatch) mileage = parseInt(mlMatch[1].replace(/,/g, ''), 10) || 0;
    }

    // Price from page (fallback)
    let price = ldPrice;
    if (!price) {
        const priceMatch = text.match(/\$([0-9,]+)/);
        if (priceMatch) price = parseInt(priceMatch[1].replace(/,/g, ''), 10) || 0;
    }

    // Dealer
    let dealer = ldDealer;
    if (!dealer) {
        const dealerEl = document.querySelector('[class*="dealer-name"], .dealer-name, [data-qa="dealer-name"]');
        if (dealerEl) dealer = dealerEl.textContent.trim();
    }

    // Location
    const locMatch = text.match(/([A-Za-z\s]+,\s*[A-Z]{2}\s*\d{5})/);
    const location = locMatch ? locMatch[1].trim() : '';

    return JSON.stringify({
        vin: vin.toUpperCase(),
        exteriorColor: ldExtColor || (extMatch ? extMatch[1].trim() : ''),
        interiorColor: ldIntColor || (intMatch ? intMatch[1].trim() : ''),
        price: price,
        mileage: mileage,
        dealer: dealer,
        location: location,
    });
})()
"""

# JS to check if search results are loaded
CHECK_RESULTS_JS = """
(() => {
    const links = document.querySelectorAll('a[href*="vehicledetail"]');
    return links.length;
})()
"""


async def is_blocked(page):
    """Check if the page is blocked/captcha'd."""
    title = await page.evaluate("document.title")
    if not title:
        return True
    blocked_signals = ["Access Denied", "Pardon Our Interruption", "Just a moment", "Checking your browser"]
    return any(s.lower() in title.lower() for s in blocked_signals)


async def human_scroll(page):
    """Aggressively scroll to bottom to trigger all lazy-loaded content."""
    try:
        # Get page height and scroll incrementally to bottom
        height = await page.evaluate("document.body.scrollHeight")
        current = 0
        while current < height:
            scroll_amount = random.randint(500, 1000)
            current += scroll_amount
            await page.evaluate(f"window.scrollTo(0, {current})")
            await asyncio.sleep(random.uniform(0.3, 0.6))
            # Check if height grew (infinite scroll)
            new_height = await page.evaluate("document.body.scrollHeight")
            if new_height > height:
                height = new_height

        # Final scroll to absolute bottom
        await page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
        await asyncio.sleep(1)

        # Scroll back to top
        await page.evaluate("window.scrollTo(0, 0)")
        await asyncio.sleep(0.5)
    except Exception:
        pass


async def extract_search_listings(page, page_num):
    """Extract listings from the current search results page.
    Returns None when the page gave no data at all (not an empty search)."""
    result = await page.evaluate(EXTRACT_SEARCH_JS)
    if not result:
        print(f"[Cars.com] No data extracted from page {page_num}", file=sys.stderr)
        return None

    try:
        items = json.loads(result)
        return items
    except (json.JSONDecodeError, TypeError):
        print(f"[Cars.com] Failed to parse search data on page {page_num}", file=sys.stderr)
        return None


async def fetch_detail_vin(browser, url, index, total):
    """Navigate to a detail page and extract VIN + colors."""
    try:
        page = await browser.get(url)
        await asyncio.sleep(random.uniform(2, 3.5))

        if await is_blocked(page):
            return "blocked", f"Detail {index}/{total} blocked"

        result = await page.evaluate(EXTRACT_DETAIL_JS)
        if not result:
            return "error", f"Detail {index}/{total} returned no data"
        if not isinstance(result, str):
            return "error", f"Detail {index}/{total} page script error"

        data = json.loads(result)
        if data.get("vin") and len(data["vin"]) == 17:
            return "ok", data
        return "no_vin", None
    except Exception as e:
        msg = " ".join(str(e).split())[:120] or type(e).__name__
        return "error", f"Detail {index}/{total} error: {msg}"


def page_link_count(items):
    """Today's per-page count for the stop rules: distinct full link URLs
    (query kept), which is what the old extractor returned for a page."""
    return len({it.get("fullUrl") or it["url"] for it in items})


def _num_or_na(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else "n/a"


async def log_page_diag(page, page_num, items, new_vins, waiting, before_scroll=None):
    """Log-only: one '[Cars.com] page N: ...' line with link counts, the VINs
    first streamed on this page, the URLs still waiting for a detail page after
    it, and the page's own paging metadata. Never affects a stop or a result."""
    try:
        try:
            after = _num_or_na(await page.evaluate(CHECK_RESULTS_JS))
        except Exception:
            after = "n/a"
        meta = {}
        try:
            raw = await page.evaluate(SEARCH_META_JS)
            parsed = json.loads(raw) if isinstance(raw, str) else None
            if isinstance(parsed, dict):
                meta = parsed
        except Exception:
            meta = {}
        before = f"links before scroll {_num_or_na(before_scroll)}, " if page_num == 1 else ""
        print(
            f"[Cars.com] page {page_num}: {before}links after scroll {after}, "
            f"distinct links {page_link_count(items)}, new VINs {new_vins}, "
            f"waiting for detail {waiting}, "
            f"metadata page {_num_or_na(meta.get('page'))}, "
            f"total_pages {_num_or_na(meta.get('total_pages'))}, "
            f"total_listings {_num_or_na(meta.get('total_listings'))}",
            file=sys.stderr,
        )
    except Exception:
        pass


async def main():
    print("[Cars.com] Launching undetected Chrome...", file=sys.stderr)
    browser = await uc.start(headless=False, browser_args=proxy_args())
    try:
        return await _run(browser)
    finally:
        try:
            browser.stop()
        except Exception:
            pass


# Search page cap. Cars.com returns 24 cards per page whatever page_size asks
# for; on 2026-12-03 the all-trims search reported 140 cars over 6 pages. The
# loop does not read the site's total_pages: it stops on a short page (<20
# links), a page with 0 results, the reported total reached, or this cap.
MAX_PAGES = 8


async def _run(browser):
    max_pages = MAX_PAGES
    cap_reason = ""
    # Car dedup across all pages: a VIN enters emitted_vins only when a copy
    # carrying it is emitted, so exactly one copy of each car is streamed.
    emitted_vins = set()
    known_urls = set()   # every URL already settled (emitted or queued)
    queued = {}          # url -> VIN-less item waiting for its detail page
    results = []         # emitted items (with VINs), in order

    def collected():
        return len(emitted_vins) + len(queued)

    def take_page(page_items):
        """Dedup one page's items; stream its new card-VIN cars. Returns the
        number of VINs first streamed on this page."""
        new = []
        for it in page_items:
            url = it["url"]
            v = (it.get("vin") or "").upper()
            if len(v) == 17:
                queued.pop(url, None)
                known_urls.add(url)
                if v in emitted_vins:
                    continue
                it["vin"] = v
                emitted_vins.add(v)
                results.append(it)
                new.append(it)
            else:
                if url in known_urls:
                    continue
                known_urls.add(url)
                queued[url] = it
        if new:
            print("__CARSCOM_PAGE_RESULTS__" + json.dumps(new) + "__END_PAGE__")
            sys.stdout.flush()
        return len(new)

    # --- Page 1 ---
    print(f"[Cars.com] Loading search page 1...", file=sys.stderr)
    page = await browser.get(SEARCH_URL)
    await asyncio.sleep(random.uniform(6, 10))

    if await is_blocked(page):
        print("[Cars.com] Blocked on page 1, waiting 30s...", file=sys.stderr)
        await asyncio.sleep(30)
        page = await browser.get(SEARCH_URL)
        await asyncio.sleep(random.uniform(6, 10))
        if await is_blocked(page):
            code = fail(2, "Still blocked on search page 1 after retry")
            print("__CARSCOM_RESULTS_START__")
            print("[]")
            print("__CARSCOM_RESULTS_END__")
            return code

    try:
        before_scroll = await page.evaluate(CHECK_RESULTS_JS)
    except Exception:
        before_scroll = None

    # Wait for results to load, then scroll aggressively to trigger lazy loading
    await human_scroll(page)
    await asyncio.sleep(2)

    count = await page.evaluate(CHECK_RESULTS_JS)
    print(f"[Cars.com] Page 1: {count} vehicle links found (first pass)", file=sys.stderr)

    # Second scroll pass — Cars.com often needs multiple scrolls to load all
    if count < 40:
        await human_scroll(page)
        await asyncio.sleep(2)
        count2 = await page.evaluate(CHECK_RESULTS_JS)
        if count2 > count:
            print(f"[Cars.com] Page 1: {count2} links after second scroll", file=sys.stderr)
            count = count2

    if count == 0:
        # Try waiting longer
        await asyncio.sleep(5)
        count = await page.evaluate(CHECK_RESULTS_JS)
        print(f"[Cars.com] Page 1 (retry): {count} vehicle links found", file=sys.stderr)

    items = await extract_search_listings(page, 1)
    if items is None:
        fail(5, "No search data on page 1")
        items = []
    new_vins = take_page(items)
    print(f"[Cars.com] Page 1: {page_link_count(items)} listings extracted", file=sys.stderr)
    await log_page_diag(page, 1, items, new_vins, len(queued), before_scroll)

    # --- Pagination (URL-based: &page=N) ---
    # Also detect total count from the page to know when to stop
    total_count_js = r"""
    (() => {
        const el = document.querySelector('[class*="total-filter-count"], .results-count, [class*="totalResultsCount"]');
        if (el) {
            const m = el.textContent.match(/([\d,]+)/);
            if (m) return parseInt(m[1].replace(/,/g, ''), 10);
        }
        const text = document.body.innerText || '';
        const m = text.match(/([\d,]+)\s*(?:results?|vehicles?|listings?)\s*(?:found|matching|available)/i);
        if (m) return parseInt(m[1].replace(/,/g, ''), 10);
        return 0;
    })()
    """
    total_reported = await page.evaluate(total_count_js)
    if not isinstance(total_reported, (int, float)) or isinstance(total_reported, bool):
        total_reported = 0  # unknown
    if total_reported > 0:
        print(f"[Cars.com] Page reports {total_reported} total results", file=sys.stderr)

    for page_num in range(2, max_pages + 1):
        if page_link_count(items) < 20:
            # Less than a full page, likely last page
            print(f"[Cars.com] Page {page_num - 1} had {page_link_count(items)} items (<20), stopping pagination", file=sys.stderr)
            break

        # If we already have more than reported total, stop
        if total_reported > 0 and collected() >= total_reported:
            print(f"[Cars.com] Collected {collected()} >= {total_reported} reported, stopping", file=sys.stderr)
            break

        await asyncio.sleep(random.uniform(3, 6))

        page_url = SEARCH_URL + f"&page={page_num}"
        print(f"[Cars.com] Loading page {page_num} via URL...", file=sys.stderr)
        page = await browser.get(page_url)
        await asyncio.sleep(random.uniform(4, 7))

        if await is_blocked(page):
            fail(2, f"Blocked on search page {page_num}")
            break

        await human_scroll(page)
        await asyncio.sleep(1)
        # Second scroll pass for lazy-loaded content (same as page 1)
        count = await page.evaluate(CHECK_RESULTS_JS)
        if count < 40:
            await human_scroll(page)
            await asyncio.sleep(1)

        items = await extract_search_listings(page, page_num)
        if items is None:
            fail(5, f"No search data on page {page_num}")
            break
        if page_link_count(items) == 0:
            print(f"[Cars.com] Page {page_num}: 0 results, stopping", file=sys.stderr)
            await log_page_diag(page, page_num, items, 0, len(queued))
            break

        new_vins = take_page(items)
        print(f"[Cars.com] Page {page_num}: {page_link_count(items)} listings (total: {collected()})", file=sys.stderr)
        await log_page_diag(page, page_num, items, new_vins, len(queued))
    else:
        # The loop ran to max_pages without a stop condition: more pages may remain.
        if page_link_count(items) >= 20 and not (total_reported > 0 and collected() >= total_reported):
            cap_reason = f"page cap: stopped at {max_pages} search pages with full pages left"
            print(f"[Cars.com] {cap_reason}", file=sys.stderr)

    print(f"[Cars.com] Search phase complete: {collected()} listings "
          f"({len(results)} with card VINs, {len(queued)} need detail pages)", file=sys.stderr)

    if not results and not queued:
        print("__CARSCOM_RESULTS_START__")
        print("[]")
        print("__CARSCOM_RESULTS_END__")
        return FAIL["code"]

    # --- Detail phase: fetch VINs, only for cards without one ---
    unique_items = list(queued.values())

    detail_limit = min(len(unique_items), 60)
    if len(unique_items) > detail_limit:
        reason = f"detail cap: {detail_limit} of {len(unique_items)} listings"
        print(f"[Cars.com] {reason}", file=sys.stderr)
        if not cap_reason:  # the first cap reason is kept
            cap_reason = reason
    print(f"[Cars.com] Fetching {detail_limit} detail pages for VINs...", file=sys.stderr)

    ok_count = 0
    fail_count = 0
    consecutive_fail = 0

    for i in range(detail_limit):
        item = unique_items[i]

        status, detail = await fetch_detail_vin(browser, item["url"], i + 1, detail_limit)
        if status == "ok":
            # Resolved: the car now counts through emitted_vins (or is a duplicate).
            queued.pop(item["url"], None)
        if status == "ok" and str(detail["vin"]).upper() in emitted_vins:
            # This car was already emitted under another URL: keep one copy.
            ok_count += 1
            consecutive_fail = 0
        elif status == "ok":
            item["vin"] = str(detail["vin"]).upper()
            emitted_vins.add(item["vin"])
            results.append(item)
            if detail.get("exteriorColor"):
                item["exteriorColor"] = detail["exteriorColor"]
            if detail.get("interiorColor"):
                item["interiorColor"] = detail["interiorColor"]
            if detail.get("price") and not item.get("price"):
                item["price"] = detail["price"]
            if detail.get("mileage") and not item.get("mileage"):
                item["mileage"] = detail["mileage"]
            if detail.get("dealer") and not item.get("dealer"):
                item["dealer"] = detail["dealer"]
            if detail.get("location") and not item.get("location"):
                item["location"] = detail["location"]
            ok_count += 1
            consecutive_fail = 0
            # Stream each completed detail item immediately for timeout resilience
            print("__CARSCOM_PAGE_RESULTS__" + json.dumps([item]) + "__END_PAGE__")
            sys.stdout.flush()
        elif status == "no_vin":
            # A listing without a VIN on its page is not a failure.
            consecutive_fail = 0
        else:
            fail_count += 1
            consecutive_fail += 1
            fail(2 if status == "blocked" else 3, detail)

        if consecutive_fail >= 5:
            print(f"[Cars.com] 5 consecutive detail failures, stopping", file=sys.stderr)
            break

        if (i + 1) % 10 == 0:
            print(f"[Cars.com] Detail progress: {i + 1}/{detail_limit} (ok={ok_count}, fail={fail_count})", file=sys.stderr)
            # Periodic long pause every 10th detail page to break timing patterns
            await asyncio.sleep(random.uniform(5, 8))

    print(f"[Cars.com] Detail pages: {ok_count} ok, {fail_count} failed", file=sys.stderr)

    # Final results: every emitted car (card VIN or detail VIN), each VIN once
    final = results

    # Log samples
    for item in final[:3]:
        print(
            f"  VIN={item.get('vin', '?')} ${item.get('price', 0):,} "
            f"{item.get('year', 0)} {item.get('trim', '')} "
            f"{item.get('mileage', 0):,}mi",
            file=sys.stderr,
        )

    print(f"[Cars.com] Done — {len(final)} listings with VINs ({collected()} total)", file=sys.stderr)
    print("__CARSCOM_RESULTS_START__")
    print(json.dumps(final))
    print("__CARSCOM_RESULTS_END__")
    if FAIL["code"] == 0 and cap_reason:
        fail(6, cap_reason)
    return FAIL["code"]


if __name__ == "__main__":
    try:
        code = asyncio.run(main()) or 0
    except Exception as e:  # an uncaught error still ends with a reason
        msg = " ".join(str(e).split()) or type(e).__name__
        print(f"[Cars.com] Crashed: {msg}", file=sys.stderr)
        FAIL["code"], FAIL["reason"] = 1, f"Crashed: {msg}"
        code = 1
    sys.stdout.flush()
    if code != 0:
        print(f"[Cars.com] FAILED: {FAIL['reason'] or f'exit code {code}'}", file=sys.stderr)
    sys.stderr.flush()
    sys.exit(code)
