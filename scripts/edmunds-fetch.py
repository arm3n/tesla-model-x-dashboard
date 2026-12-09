"""
Fetches Edmunds used Model X inventory using nodriver (undetected Chrome).
Extracts rich listing data from the page state (window.__PRELOADED_STATE__,
now window.EDM.preloadedState) across multiple pages.
Edmunds embeds a Redux store with inventory data, vehicle history, battery
health scores, and dealer info — significantly richer than DOM scraping.

Pagination uses click-based "Next" navigation (not direct URL) to mimic
human browsing and avoid Akamai rate-limiting.

Outputs JSON array of inventory items to stdout between markers.

Exit codes: 0 complete, 1 crashed, 2 blocked, 4 pages lost (no Next link
before the last page, a 2-page no-new-items stall short of the total, or a
short count after a page that repeated earlier results), 5 a page had no
state. The first failure sets the code; the last stderr line is
"[Edmunds] FAILED: <reason>". Per-page markers already printed are flushed
before a non-zero exit, so the caller keeps those pages.
"""

import nodriver as uc
import asyncio
import json
import sys

import os as _os
sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))  # proxy_args.py sits beside this script (also under python -I)
from proxy_args import proxy_args  # noqa: E402
import random


def parse_years(argv, default=(2023, 2027)):
    """Model-year range from `--years MIN-MAX` (the TS wrapper passes it)."""
    if "--years" in argv:
        i = argv.index("--years")
        lo, hi = argv[i + 1].split("-")
        return int(lo), int(hi)
    return default


YEAR_MIN, YEAR_MAX = parse_years(sys.argv)

# First failure wins: the exit code and its reason are set together, and the
# entry point prints the reason as the last [Edmunds] stderr line, after the
# "Done" summary, so the TS wrapper reports the real cause.
FAIL = {"code": 0, "reason": ""}


def fail(code, reason):
    """Record a failure (first one wins) and return the run's exit code."""
    print(f"[Edmunds] {reason}", file=sys.stderr)
    if FAIL["code"] == 0:
        FAIL["code"] = code
        FAIL["reason"] = reason
    return FAIL["code"]

# JS to extract inventory data from Edmunds' Redux store
EXTRACT_STATE_JS = """
(() => {
    const state = window.__PRELOADED_STATE__ || (window.EDM && window.EDM.preloadedState);
    if (!state) return JSON.stringify({missing: 'no __PRELOADED_STATE__ or EDM.preloadedState'});
    if (!state.inventory) return JSON.stringify({missing: 'no inventory (top-level keys: ' + Object.keys(state).slice(0, 15).join(',') + ')'});

    const sr = state.inventory.searchResults;
    const invs = sr?.inventories;
    if (!invs) return JSON.stringify({missing: 'no searchResults.inventories (inventory keys: ' + Object.keys(state.inventory).slice(0, 15).join(',') + ')'});

    const results = invs.results || [];
    const items = [];

    for (const r of results) {
        const vin = (r.vin || '').toUpperCase();
        if (!vin || vin.length !== 17) continue;

        const vi = r.vehicleInfo || {};
        const si = vi.styleInfo || {};
        const colors = vi.vehicleColors || {};
        const dealer = r.dealerInfo || {};
        const addr = dealer.address || {};
        const prices = r.prices || {};
        const history = r.historyInfo || {};
        const recurrent = r.thirdPartyInfo?.recurrentInsights || {};

        // Photos: try multiple known paths in Edmunds' Redux store
        const photos = r.photoUrls || r.photos || vi.photoUrls || [];
        let imageUrl = '';
        if (Array.isArray(photos) && photos.length > 0) {
            const first = photos[0];
            imageUrl = typeof first === 'string' ? first : (first?.url || first?.src || first?.href || '');
        }
        // Fallback: thumbnail from media
        if (!imageUrl) {
            const media = r.mediaData || vi.mediaData || {};
            const thumbs = media.thumbnails || media.photos || [];
            if (Array.isArray(thumbs) && thumbs.length > 0) {
                const t = thumbs[0];
                imageUrl = typeof t === 'string' ? t : (t?.url || t?.src || '');
            }
        }

        items.push({
            vin: vin,
            price: prices.displayPrice || prices.advertisedPrice || 0,
            mileage: vi.mileage || 0,
            year: si.year || 0,
            trim: si.trim || '',
            style: si.style || '',
            numberOfSeats: si.numberOfSeats || null,
            exteriorColor: colors.exterior?.name || '',
            exteriorGenericColor: colors.exterior?.genericName || '',
            interiorColor: colors.interior?.name || '',
            interiorGenericColor: colors.interior?.genericName || '',
            dealerName: dealer.name || '',
            dealerCity: addr.city || '',
            dealerState: addr.stateCode || '',
            imageUrl: imageUrl || null,
            listingUrl: r.listingUrl || '',
            firstPublishedDate: r.firstPublishedDate || null,
            listedSince: r.listedSince || null,
            cleanTitle: history.cleanTitle ?? null,
            salvageHistory: history.salvageHistory ?? null,
            lemonHistory: history.lemonHistory ?? null,
            frameDamage: history.frameDamage ?? null,
            noAccidents: history.noAccidents ?? null,
            accidentText: history.accidentText ?? null,
            titleDescription: history.titleDescription ?? null,
            ownerText: history.ownerText || null,
            rangeScore: recurrent.rangeScore || null,
            expectedRangeMin: recurrent.expectedRange?.min || null,
            expectedRangeMax: recurrent.expectedRange?.max || null,
            dealType: r.thirdPartyInfo?.priceValidation?.dealType || null,
        });
    }

    // Debug: dump keys from the first result to find photo field paths
    let debugKeys = null;
    if (results.length > 0) {
        const r = results[0];
        const vi = r.vehicleInfo || {};
        debugKeys = {
            resultKeys: Object.keys(r).sort(),
            vehicleInfoKeys: Object.keys(vi).sort(),
            hasPhotoUrls: !!r.photoUrls,
            hasPhotos: !!r.photos,
            hasMedia: !!r.mediaData,
            viHasPhotos: !!vi.photoUrls || !!vi.photos || !!vi.mediaData,
            samplePhotoUrl: r.photoUrls?.[0] || r.photos?.[0] || null,
        };
    }

    return JSON.stringify({
        items: items,
        total: invs.totalNumber || 0,
        pages: invs.totalPages || 0,
        debugKeys: debugKeys,
    });
})()
"""

# JS to find the "Next" pagination link href
CLICK_NEXT_JS = """
(() => {
    // Edmunds pagination: the "Next" control has aria-label="Go to the next page".
    // It is now a <button ... to="/inventory/srp.html?...&pagenumber=N"> with no
    // href; older pages used an <a href>. A bare .arrow-link is never used: on
    // page 2+ the enabled "Previous" arrow comes first.
    const enabled = el => !el.classList.contains('disabled') && !el.hasAttribute('disabled');
    const nextLink = Array.from(document.querySelectorAll(
            'a[aria-label="Go to the next page"], button[aria-label="Go to the next page"]'))
            .find(enabled)
        || Array.from(document.querySelectorAll(
            '.common-pagination a, .common-pagination button, .pagination-component a, .pagination-component button'))
            .find(el => el.textContent.trim() === 'Next' && enabled(el));
    if (!nextLink) return 'none';
    nextLink.scrollIntoView({behavior: 'smooth', block: 'center'});
    if (nextLink.href) return nextLink.href;
    const to = nextLink.getAttribute('to');
    if (to) return new URL(to, location.origin).href;
    return 'found-no-href';
})()
"""


async def is_blocked(page):
    """Check if Akamai blocked the page."""
    title = await page.evaluate("document.title")
    if not title:
        return True
    return "Access Denied" in title or "Pardon" in title


async def human_scroll(page):
    """Simulate human scrolling behavior."""
    try:
        # Scroll down in stages like a human reading
        for _ in range(random.randint(2, 4)):
            scroll_amount = random.randint(300, 800)
            await page.evaluate(f"window.scrollBy(0, {scroll_amount})")
            await asyncio.sleep(random.uniform(0.5, 1.5))
    except Exception:
        pass


async def extract_page_data(page, page_num, all_items, seen_vins):
    """Extract listing data from __PRELOADED_STATE__ on current page.
    Emits per-page results to stdout immediately for partial streaming."""
    result = await page.evaluate(EXTRACT_STATE_JS)
    if not result:
        print(f"[Edmunds] No state on page {page_num}", file=sys.stderr)
        return None

    if not isinstance(result, str):
        print(f"[Edmunds] Page script error on page {page_num}", file=sys.stderr)
        return None
    data = json.loads(result)
    if data.get("missing"):
        print(f"[Edmunds] Page state missing on page {page_num}: {data['missing']}", file=sys.stderr)
        return None
    items = data.get("items", [])
    total_pages = data.get("pages", 1)
    total_count = data.get("total", 0)

    # Debug: log available keys from first result to identify photo fields
    debug_keys = data.get("debugKeys")
    if debug_keys and page_num == 1:
        print(f"[Edmunds] DEBUG result keys: {debug_keys.get('resultKeys', [])}", file=sys.stderr)
        print(f"[Edmunds] DEBUG vehicleInfo keys: {debug_keys.get('vehicleInfoKeys', [])}", file=sys.stderr)
        print(f"[Edmunds] DEBUG photo flags: photoUrls={debug_keys.get('hasPhotoUrls')}, photos={debug_keys.get('hasPhotos')}, media={debug_keys.get('hasMedia')}, viPhotos={debug_keys.get('viHasPhotos')}", file=sys.stderr)
        sample = debug_keys.get("samplePhotoUrl")
        if sample:
            print(f"[Edmunds] DEBUG sample photo: {sample}", file=sys.stderr)
        else:
            print(f"[Edmunds] DEBUG no photos found in tried paths", file=sys.stderr)

    new_items = []
    for item in items:
        if item["vin"] not in seen_vins:
            seen_vins.add(item["vin"])
            all_items.append(item)
            new_items.append(item)

    # Emit this page's results immediately for partial streaming
    if new_items:
        print("__EDMUNDS_PAGE_RESULTS__" + json.dumps(new_items) + "__END_PAGE__")
        sys.stdout.flush()

    return {"total_pages": total_pages, "total_count": total_count, "new": len(new_items)}


async def main():
    print("[Edmunds] Launching undetected Chrome...", file=sys.stderr)
    browser = await uc.start(headless=False, browser_args=proxy_args())
    try:
        return await _run(browser)
    finally:
        try:
            browser.stop()
        except Exception:
            pass


async def _run(browser):

    # Filter by model year: HW4 started late 2023, everything older is filtered
    # out by the HW4 check anyway. Reduces pages from ~64 to ~11.
    base_url = (
        "https://www.edmunds.com/inventory/srp.html"
        "?inventorytype=used&make=tesla&model=tesla|model-x"
        f"&radius=6000&sort=price%3Aasc&year={YEAR_MIN}-{YEAR_MAX}"
        "&maxMileage=50000&maxPrice=85000"
    )

    all_items = []
    seen_vins = set()
    total_pages = 1
    total_count = 0
    consecutive_empty = 0
    saw_zero_new = False

    # --- Page 1: direct URL navigation ---
    print("[Edmunds] Loading page 1...", file=sys.stderr)
    page = await browser.get(base_url)
    await asyncio.sleep(random.uniform(8, 12))

    if await is_blocked(page):
        print("[Edmunds] Blocked on page 1, waiting 45s...", file=sys.stderr)
        await asyncio.sleep(45)
        page = await browser.get(base_url)
        await asyncio.sleep(random.uniform(8, 12))
        if await is_blocked(page):
            code = fail(2, "Still blocked on page 1")
            print("__EDMUNDS_RESULTS_START__")
            print("[]")
            print("__EDMUNDS_RESULTS_END__")
            return code

    await human_scroll(page)
    result = await extract_page_data(page, 1, all_items, seen_vins)
    if not result:
        fail(5, "No page state on page 1")
    else:
        total_pages = result["total_pages"]
        total_count = result["total_count"]
        if result["new"] == 0:
            saw_zero_new = True
        print(
            f"[Edmunds] Total: {total_count} listings across {total_pages} pages",
            file=sys.stderr,
        )

    # --- Pages 2+: click-based "Next" navigation ---
    retries_left = 2

    for page_num in range(2, total_pages + 1):
        # Human-like delay before clicking Next
        await asyncio.sleep(random.uniform(4, 9))

        # Scroll to bottom where pagination is
        await page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
        await asyncio.sleep(random.uniform(1.0, 2.0))

        # Find and note the Next link
        next_href = await page.evaluate(CLICK_NEXT_JS)
        if not isinstance(next_href, str) or next_href == "none":
            fail(4, f"No Next link on page {page_num - 1} of {total_pages}")
            break

        print(
            f"[Edmunds] Loading page {page_num}/{total_pages} "
            f"({len(all_items)} collected)...",
            file=sys.stderr,
        )

        # Click the Next link by navigating to its href (more reliable than click())
        if next_href.startswith("http"):
            page = await browser.get(next_href)
        else:
            # Fallback: construct URL
            url = f"{base_url}&pagenumber={page_num}"
            page = await browser.get(url)

        await asyncio.sleep(random.uniform(4, 8))

        if await is_blocked(page):
            if retries_left > 0:
                retries_left -= 1
                backoff = random.uniform(35, 55)
                print(
                    f"[Edmunds] Blocked on page {page_num}, "
                    f"backing off {backoff:.0f}s ({retries_left} retries left)...",
                    file=sys.stderr,
                )
                await asyncio.sleep(backoff)
                # Navigate to homepage first to appear like normal browsing
                await browser.get("https://www.edmunds.com/")
                await asyncio.sleep(random.uniform(4, 7))
                # Re-navigate to the target page
                url = f"{base_url}&pagenumber={page_num}"
                page = await browser.get(url)
                await asyncio.sleep(random.uniform(6, 10))
                if await is_blocked(page):
                    fail(2, f"Still blocked on page {page_num} after retry")
                    break
            else:
                fail(2, f"Blocked on page {page_num}, no retries left")
                break

        await human_scroll(page)

        result = await extract_page_data(page, page_num, all_items, seen_vins)
        if not result:
            # Every page without state is a lost page, not only two in a row.
            fail(5, f"No page state on page {page_num}")
            consecutive_empty += 1
            if consecutive_empty >= 2:
                print("[Edmunds] No page state for 2 pages, stopping", file=sys.stderr)
                break
            continue

        if result["new"] == 0:
            saw_zero_new = True
            consecutive_empty += 1
            if consecutive_empty >= 2:
                print("[Edmunds] No new items for 2 pages, stopping", file=sys.stderr)
                if len(all_items) < total_count:
                    fail(4, f"No new items for 2 pages at page {page_num}: short: {len(all_items)} of {total_count}")
                break
        else:
            consecutive_empty = 0

    # A page that repeated earlier results (zero new items) and a total that
    # was not reached means pages were lost. Healthy runs can fall a little
    # short (VIN-less or repeated promoted rows) while every page brings new
    # items, so the check only applies after a zero-new page.
    if FAIL["code"] == 0 and saw_zero_new and len(all_items) < total_count:
        fail(4, f"short: {len(all_items)} of {total_count}")

    # Log samples
    for item in all_items[:3]:
        print(
            f"  VIN={item['vin']} ${item['price']:,} {item['year']} "
            f"{item['trim']} {item['mileage']:,}mi "
            f"Ext={item['exteriorColor'][:20]} "
            f"Seats={item['numberOfSeats']} "
            f"Title={'clean' if item.get('cleanTitle') else 'other'} "
            f"Accidents={item.get('accidentText', '?')}",
            file=sys.stderr,
        )

    print(f"[Edmunds] Done — {len(all_items)} unique listings", file=sys.stderr)
    print("__EDMUNDS_RESULTS_START__")
    print(json.dumps(all_items))
    print("__EDMUNDS_RESULTS_END__")
    return FAIL["code"]


if __name__ == "__main__":
    try:
        code = asyncio.run(main()) or 0
    except Exception as e:  # an uncaught error still ends with a reason
        msg = " ".join(str(e).split()) or type(e).__name__
        print(f"[Edmunds] Crashed: {msg}", file=sys.stderr)
        FAIL["code"], FAIL["reason"] = 1, f"Crashed: {msg}"
        code = 1
    sys.stdout.flush()
    if code != 0:
        print(f"[Edmunds] FAILED: {FAIL['reason'] or f'exit code {code}'}", file=sys.stderr)
    sys.stderr.flush()
    sys.exit(code)
