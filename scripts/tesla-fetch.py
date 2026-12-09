"""
Fetches Tesla used Model X inventory using nodriver (undetected Chrome).
Uses the inventory API v4 endpoint instead of DOM scraping for reliability.
nodriver handles Akamai Bot Manager; the browser's fetch calls the API.

Outputs JSON array of inventory items to stdout between markers.

Exit codes: 0 complete, 1 crashed, 2 blocked by Akamai, 3 API error,
4 pagination stopped before the reported total. The first failure sets the
code; the last stderr line is "[Tesla] FAILED: <reason>". Per-page markers
already printed are flushed before a non-zero exit, so the caller keeps
those pages.
"""

import nodriver as uc
import asyncio
import json
import sys

import os as _os
sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))  # proxy_args.py sits beside this script (also under python -I)
from proxy_args import proxy_args  # noqa: E402


def parse_years(argv, default=(2023, 2027)):
    """Model-year range from `--years MIN-MAX` (the TS wrapper passes it)."""
    if "--years" in argv:
        i = argv.index("--years")
        lo, hi = argv[i + 1].split("-")
        return int(lo), int(hi)
    return default


YEAR_MIN, YEAR_MAX = parse_years(sys.argv)

# First failure wins: the exit code and its reason are set together, and the
# entry point prints the reason as the last [Tesla] stderr line, after the
# "Done" summary, so the TS wrapper reports the real cause.
FAIL = {"code": 0, "reason": ""}


def fail(code, reason):
    """Record a failure (first one wins) and return the run's exit code."""
    print(f"[Tesla] {reason}", file=sys.stderr)
    if FAIL["code"] == 0:
        FAIL["code"] = code
        FAIL["reason"] = reason
    return FAIL["code"]


API_PATH = "/inventory/api/v4/inventory-results"

QUERY_TEMPLATE = {
    "query": {
        "model": "mx",
        "condition": "used",
        "options": {
            "Year": list(range(YEAR_MIN, YEAR_MAX + 1))
        },
        "arrangeby": "Price",
        "order": "asc",
        "market": "US",
        "language": "en",
        "super_region": "north america",
        "lng": -87.6298,
        "lat": 41.8781,
        "zip": "60601",
        "range": 0,
    },
    "offset": 0,
    "count": 50,
    "outsideOffset": 0,
    "outsideSearch": False,
}


async def fetch_api_page(page, offset, count=50):
    """Fetch one page of inventory results via the browser's fetch."""
    query = json.loads(json.dumps(QUERY_TEMPLATE))
    query["offset"] = offset
    query["count"] = count
    query_json = json.dumps(query).replace("\\", "\\\\").replace("'", "\\'")

    js = f"""
    (async () => {{
        const url = '{API_PATH}?query=' + encodeURIComponent('{query_json}');
        const res = await fetch(url);
        if (!res.ok) return JSON.stringify({{error: res.status}});
        return await res.text();
    }})()
    """

    result = await page.send(
        uc.cdp.runtime.evaluate(
            expression=js,
            await_promise=True,
            return_by_value=True,
        )
    )

    if not result or not result[0] or not result[0].value:
        return None

    try:
        return json.loads(result[0].value)
    except (json.JSONDecodeError, TypeError):
        return None


async def main():
    print("[Tesla] Launching undetected Chrome...", file=sys.stderr)
    browser = await uc.start(headless=False, browser_args=proxy_args())
    try:
        return await _run(browser)
    finally:
        try:
            browser.stop()
        except Exception:
            pass


async def _run(browser):
    print("[Tesla] Navigating to tesla.com...", file=sys.stderr)
    page = await browser.get("https://www.tesla.com/inventory/used/mx")

    print("[Tesla] Waiting for Akamai challenge...", file=sys.stderr)
    await asyncio.sleep(8)

    title = await page.evaluate("document.title")
    print(f"[Tesla] Page title: {title}", file=sys.stderr)

    if not title:
        print("[Tesla] Empty title, waiting 15s more...", file=sys.stderr)
        await asyncio.sleep(15)
        title = await page.evaluate("document.title")
        print(f"[Tesla] Page title after retry: {title}", file=sys.stderr)

    if not title or "Access Denied" in title or "Pardon" in title:
        code = fail(2, "Blocked by Akamai")
        print("__TESLA_RESULTS_START__\n[]\n__TESLA_RESULTS_END__")
        return code

    # Fetch inventory via API with pagination
    all_listings = []
    offset = 0
    total = None
    batch_size = 50

    print(f"[Tesla] Fetching inventory via API ({YEAR_MIN}-{YEAR_MAX} only)...", file=sys.stderr)

    while True:
        data = await fetch_api_page(page, offset, batch_size)

        if not data or "error" in data:
            err = data.get("error", "unknown") if data else "no response"
            fail(3, f"API error at offset {offset}: {err}")
            break

        if total is None:
            total_str = data.get("total_matches_found", "0")
            total = int(total_str) if total_str else 0
            print(f"[Tesla] Total matches: {total}", file=sys.stderr)

        results = data.get("results", [])
        if not results:
            if offset < total:
                fail(4, f"Empty page at offset {offset} before total {total}")
            break

        all_listings.extend(results)

        # Emit per-page results immediately for partial streaming
        print("__TESLA_PAGE_RESULTS__" + json.dumps(results) + "__END_PAGE__")
        sys.stdout.flush()

        print(
            f"[Tesla] Fetched offset {offset}: {len(results)} items "
            f"(total collected: {len(all_listings)}/{total})",
            file=sys.stderr,
        )

        offset += len(results)
        if offset >= total:
            break

        await asyncio.sleep(2)

    if not all_listings:
        print("[Tesla] 0 listings from API", file=sys.stderr)
        print("__TESLA_RESULTS_START__\n[]\n__TESLA_RESULTS_END__")
        return FAIL["code"]

    # Log samples
    for item in all_listings[:3]:
        vin = item.get("VIN", "?")
        price = item.get("Price", 0)
        year = item.get("Year", 0)
        miles = item.get("Odometer", 0)
        trim = item.get("TrimName", item.get("TRIM", ""))
        cabin = item.get("CABIN_CONFIG", [])
        history = item.get("VehicleHistory", "")
        print(
            f"  VIN={vin} ${price:,} {year} {trim} {miles:,}mi "
            f"Cabin={cabin} History={history}",
            file=sys.stderr,
        )

    print(f"[Tesla] Done — {len(all_listings)} listings", file=sys.stderr)
    print("__TESLA_RESULTS_START__")
    print(json.dumps(all_listings))
    print("__TESLA_RESULTS_END__")
    return FAIL["code"]


if __name__ == "__main__":
    try:
        code = asyncio.run(main()) or 0
    except Exception as e:  # an uncaught error still ends with a reason
        msg = " ".join(str(e).split()) or type(e).__name__
        print(f"[Tesla] Crashed: {msg}", file=sys.stderr)
        FAIL["code"], FAIL["reason"] = 1, f"Crashed: {msg}"
        code = 1
    sys.stdout.flush()
    if code != 0:
        print(f"[Tesla] FAILED: {FAIL['reason'] or f'exit code {code}'}", file=sys.stderr)
    sys.stderr.flush()
    sys.exit(code)
