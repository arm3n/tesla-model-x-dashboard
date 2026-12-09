"""
Fetches Autotrader used Tesla Model X listings with nodriver (undetected Chrome).

The search page carries its results in the page's own Next.js flight stream: inline
scripts `self.__next_f.push([1, "<chunk>"])`. The fetcher reads those scripts' text
(document.scripts, page state only), decodes the push arguments as JSON (never by
evaluation) and the joined stream with a row-aware decoder, and takes pageData
(inventory, owners, inventoryIds, totalResultCount, currentPage) from one dict.

Pages: page 1 is the search URL; page N >= 2 adds firstRecord=(N-1)*25. Each page
must report currentPage == N; on page N >= 2 more than half of its organic ids must
be unseen on earlier pages. The run ends when offset + len(inventoryIds) reaches
totalResultCount. It follows no link and makes no clicks.

Exit codes: 0 complete, 1 crashed, 2 blocked or challenged, 4 pagination not
honoured or a page without results while more are expected, 5 page data missing,
6 stopped at --max-pages with more left, 7 the fetcher's own --timeout. The first
failure sets the code; the last stderr line is "[Autotrader] FAILED: <reason>".
Page markers already printed are kept by the caller.

--profile-dir <path> (the NAS runner only): use that Chrome profile and keep it, so
cookies carry over between runs like a normal browser's. Stale lock files from an
earlier container and the caches are removed first. Without it (home, Railway) each
run uses a new temporary profile, as before.

--parse-file <path>: read a JSON file {"scripts": [...inline script texts...]}, print
{records, pagination} and exit, without importing nodriver.
"""

import asyncio
import json
import random
import re
import sys

import os as _os
sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))  # proxy_args.py sits beside this script (also under python -I)
from proxy_args import proxy_args  # noqa: E402

PAGE_SIZE = 25
POLLS = 25            # page-data polls per page, 1 s apart
MINIMIZED_ARGS = ["--start-minimized", "--window-position=-32000,-32000", "--window-size=1366,900"]
MARK = "__AUTOTRADER_PAGE__"
MARK_END = "__END_PAGE__"
SITE = "https://www.autotrader.com"


def arg(argv, name, default=None):
    if name in argv:
        i = argv.index(name)
        if i + 1 < len(argv):
            return argv[i + 1]
    return default


PROFILE_STALE = ("SingletonLock", "SingletonSocket", "SingletonCookie")
PROFILE_CACHES = ("Default/Cache", "Default/Code Cache", "Default/GPUCache", "GrShaderCache",
                  "GraphiteDawnCache", "ShaderCache", "component_crx_cache")


def prepare_profile(path):
    """Create the kept profile folder, drop Chrome's single-instance locks (a run is
    one Chrome at a time and the container's host name changes on re-create, which
    would otherwise make Chrome refuse the profile) and its caches; cookies and site
    storage stay."""
    import os
    import shutil
    os.makedirs(path, exist_ok=True)
    for name in PROFILE_STALE:
        try:
            os.unlink(os.path.join(path, name))
        except FileNotFoundError:
            pass
    for rel in PROFILE_CACHES:
        shutil.rmtree(os.path.join(path, rel), ignore_errors=True)
    return path


def parse_years(argv, default=(2023, 2027)):
    """Model-year range from `--years MIN-MAX` (the TS wrapper passes it)."""
    v = arg(argv, "--years")
    if v:
        lo, hi = v.split("-")
        return int(lo), int(hi)
    return default


def search_url(years, first_record=0):
    lo, hi = years
    url = (f"{SITE}/cars-for-sale/used-cars/tesla/model-x"
           f"?startYear={lo}&endYear={hi}&maxMileage=50000&searchRadius=0&zip=10001")
    return url + (f"&firstRecord={first_record}" if first_record else "")


# ---------------------------------------------------------------------------
# Flight-stream decoding (pure; the same logic as the reviewed investigate/flight.py)

PUSH = "self.__next_f.push("
ROW_ID = re.compile(rb"([0-9a-f]+):")
TLEN = re.compile(rb"T([0-9a-f]+),")


def _is_int(x):
    return isinstance(x, int) and not isinstance(x, bool)


def chunks_from_scripts(script_texts):
    """String chunks of every inline script that is a single self.__next_f.push([1, "..."]) call."""
    out = []
    for t in script_texts:
        if not isinstance(t, str):
            continue
        s = t.strip()
        if not s.startswith(PUSH):
            continue
        body = s[len(PUSH):]
        if body.endswith(";"):
            body = body[:-1]
        if not body.endswith(")"):
            continue
        try:
            arr = json.loads(body[:-1])
        except ValueError:
            continue
        if (isinstance(arr, list) and len(arr) > 1 and _is_int(arr[0]) and arr[0] == 1
                and isinstance(arr[1], str)):
            out.append(arr[1])
    return out


def rows(stream):
    """(id, payload) for every flight row. A text row "<id>:T<hex bytes>,<text>" is exactly that
    many UTF-8 bytes and is not newline-terminated; any other row runs to the next newline."""
    b = stream.encode("utf-8")
    i, n = 0, len(b)
    while i < n:
        if b[i:i + 1] == b"\n":
            i += 1
            continue
        m = ROW_ID.match(b, i)
        if not m:
            j = b.find(b"\n", i)
            i = n if j < 0 else j + 1
            continue
        rid = m.group(1).decode()
        k = m.end()
        t = TLEN.match(b, k)
        if t:
            ln = int(t.group(1), 16)
            start = t.end()
            yield rid, b[start:start + ln].decode("utf-8", "replace")
            i = start + ln
            continue
        j = b.find(b"\n", k)
        j = n if j < 0 else j
        yield rid, b[k:j].decode("utf-8", "replace")
        i = j + 1


def json_rows(stream):
    for rid, p in rows(stream):
        if p[:1] in "[{":
            try:
                yield rid, json.loads(p)
            except ValueError:
                continue


def find_page_data(v):
    """First (depth-first) value of a "pageData" key that is a dict with a dict "inventory"."""
    stack = [v]
    while stack:
        x = stack.pop()
        if isinstance(x, dict):
            pd = x.get("pageData")
            if isinstance(pd, dict) and isinstance(pd.get("inventory"), dict):
                return pd
            stack.extend(reversed(list(x.values())))
        elif isinstance(x, list):
            stack.extend(reversed(x))
    return None


def search_state(scripts):
    """All page fields from one pageData dict; a missing or ill-typed field is None (owners {})."""
    out = {"inventory": None, "owners": {}, "inventoryIds": None, "totalResultCount": None,
           "currentPage": None}
    pd = None
    for _, v in json_rows("".join(chunks_from_scripts(scripts))):
        pd = find_page_data(v)
        if pd is not None:
            break
    if pd is None:
        return out
    out["inventory"] = pd["inventory"]
    if isinstance(pd.get("owners"), dict):
        out["owners"] = pd["owners"]
    if isinstance(pd.get("inventoryIds"), list):
        out["inventoryIds"] = pd["inventoryIds"]
    t = pd.get("totalResultCount")
    if _is_int(t) and t >= 0:
        out["totalResultCount"] = t
    c = pd.get("currentPage")
    if _is_int(c):
        out["currentPage"] = c
    return out


def complete(st):
    """The required page data is present and every organic id resolves in the inventory."""
    if (st["inventory"] is None or st["inventoryIds"] is None or st["totalResultCount"] is None
            or st["currentPage"] is None):
        return False
    return all(str(i) in st["inventory"] for i in st["inventoryIds"])


# ---------------------------------------------------------------------------
# Field mapping (pure)

VIN_RE = re.compile(r"^(7SAX|5YJX)[A-HJ-NPR-Z0-9]{13}$")


def _int_or_none(v):
    if _is_int(v):
        return v
    if isinstance(v, str):
        s = v.replace(",", "").strip()
        if s.isdigit():
            return int(s)
    return None


def _str(v):
    return v.strip() if isinstance(v, str) else ""


def listing_url(path):
    """vdpBaseUrl made absolute only when it is a site path ("/x", not "//host"); else ""."""
    p = _str(path)
    if p.startswith("/") and not p.startswith("//"):
        return SITE + p
    return ""


def image_url(images):
    if not isinstance(images, dict):
        return None
    sources = images.get("sources")
    p = images.get("primary")
    if not isinstance(sources, list) or not sources or not _is_int(p) or not (0 <= p < len(sources)):
        return None
    src = sources[p].get("src") if isinstance(sources[p], dict) else None
    src = _str(src)
    return src if src.startswith("https://") else None


def history(tokens):
    """(titleStatus, accidentHistory) from explicit vhrPreview tokens; adverse first."""
    t = [x for x in tokens if isinstance(x, str)] if isinstance(tokens, list) else []
    if "SALVAGE_TITLE" in t:
        title = "salvage"
    elif "NO_SALVAGE_TITLE" in t:
        title = "clean"
    else:
        title = None
    if "ACCIDENTS_REPORTED" in t:
        acc = "accident"
    elif "NO_ACCIDENTS_REPORTED" in t:
        acc = "clean"
    else:
        acc = "unknown"
    return title, acc


def location(owners, owner_id):
    o = owners.get(str(owner_id)) if isinstance(owners, dict) and owner_id is not None else None
    loc = o.get("location") if isinstance(o, dict) else None
    addr = loc.get("address") if isinstance(loc, dict) else None
    if not isinstance(addr, dict):
        return ""
    city, state = _str(addr.get("city")), _str(addr.get("state"))
    return f"{city}, {state}" if city and state else ""


def record(item, owners):
    """One output record, or None when the item is not a Model X with a valid VIN."""
    if not isinstance(item, dict):
        return None
    vin = _str(item.get("vin")).upper()
    if not VIN_RE.match(vin):
        return None
    color = item.get("color") if isinstance(item.get("color"), dict) else {}
    mileage = item.get("mileage")
    pricing = item.get("pricingDetail") if isinstance(item.get("pricingDetail"), dict) else {}
    trim = item.get("trim") if isinstance(item.get("trim"), dict) else {}
    owner = owners.get(str(item.get("ownerId"))) if isinstance(owners, dict) else None
    dealer = _str(item.get("ownerName")) or (_str(owner.get("name")) if isinstance(owner, dict) else "")
    title, acc = history(item.get("vhrPreview"))
    return {
        "vin": vin,
        "url": listing_url(item.get("vdpBaseUrl")),
        "price": pricing.get("salePrice") if _is_int(pricing.get("salePrice")) else None,
        "mileage": _int_or_none(mileage.get("value") if isinstance(mileage, dict) else mileage),
        "year": item.get("year") if _is_int(item.get("year")) else None,
        "trim": "Plaid" if trim.get("code") == "TESMODX|Plaid" else None,
        "exteriorColor": _str(color.get("exteriorColor")),
        "interiorColor": _str(color.get("interiorColor")),
        "dealer": dealer,
        "location": location(owners, item.get("ownerId")),
        "imageUrl": image_url(item.get("images")),
        "titleStatus": title,
        "accidentHistory": acc,
    }


def extract(st):
    """{records, pagination} from a decoded page state."""
    inv = st["inventory"] if isinstance(st.get("inventory"), dict) else {}
    recs = [r for r in (record(x, st.get("owners") or {}) for x in inv.values()) if r]
    ids = st.get("inventoryIds")
    return {
        "records": recs,
        "pagination": {
            "currentPage": st.get("currentPage"),
            "totalResultCount": st.get("totalResultCount"),
            "organicCount": len(ids) if isinstance(ids, list) else None,
            "organicIds": [str(i) for i in ids] if isinstance(ids, list) else None,
        },
    }


# ---------------------------------------------------------------------------
# Run state

FAIL = {"code": 0, "reason": ""}


def fail(code, reason):
    """Record a failure (the first one wins) and return the run's exit code."""
    print(f"[Autotrader] {reason}", file=sys.stderr)
    if FAIL["code"] == 0:
        FAIL["code"] = code
        FAIL["reason"] = reason
    return FAIL["code"]


def emit(recs):
    if recs:
        print(MARK + json.dumps(recs) + MARK_END)
        sys.stdout.flush()


def half_rule_ok(ids, seen_ids):
    """Page N >= 2: non-empty, and more than half of its organic ids unseen on earlier pages."""
    if not ids:
        return False
    unseen = sum(1 for i in ids if str(i) not in seen_ids)
    return unseen * 2 > len(ids)


# One evaluate per poll, returning ONE JSON string (nodriver returns a non-list object for a
# falsy value such as []). Challenge markers and denial text as in the Step 1 script.
SNAPSHOT_JS = r"""
(() => {
  const stale = !!window.__at_prev;
  const html = document.documentElement ? document.documentElement.outerHTML : "";
  const text = (document.body && document.body.innerText) || "";
  const MARKERS = ["captcha-delivery.com", "px-captcha", "_pxCaptcha", "_cf_chl_opt", "cf-chl-widget", "challenges.cloudflare.com", "/akamai-block/"];
  const hits = MARKERS.filter(m => html.includes(m));
  const DENY = /access denied|you don.t have permission to access|press (?:&|and) hold|verify you are (?:a )?human|just a moment(?:\.\.\.|…)|pardon our interruption|attention required|page unavailable|site is currently unavailable/i;
  if (DENY.test(text) || DENY.test(document.title || "")) hits.push("denial-text");
  const scripts = stale ? [] : Array.from(document.scripts).filter(s => !s.src).map(s => s.textContent || "");
  return JSON.stringify({ stale, title: document.title || "", challenge_hits: hits, scripts });
})()
"""

MARK_STALE_JS = "window.__at_prev = 1; 1"


async def snapshot(tab):
    """The page snapshot dict, or None when the evaluate did not return a JSON object string."""
    try:
        raw = await tab.evaluate(SNAPSHOT_JS, return_by_value=True)
    except Exception:
        return None
    if not isinstance(raw, str):
        return None
    try:
        snap = json.loads(raw)
    except ValueError:
        return None
    return snap if isinstance(snap, dict) else None


async def load_page(tab, cdp, url, statuses):
    """Navigate and poll. Returns ("ok", state) | ("blocked", reason) | ("missing", reason)."""
    try:
        await tab.evaluate(MARK_STALE_JS, return_by_value=True)
    except Exception:
        pass
    statuses.clear()
    await tab.send(cdp.page.navigate(url))
    last = None
    for i in range(POLLS):
        if i:
            await asyncio.sleep(1)
        bad = [s for s in statuses if s in (403, 429)]
        if bad:
            return "blocked", f"HTTP {bad[0]} main-frame document"
        snap = await snapshot(tab)
        if snap is None or snap.get("stale"):
            continue
        last = snap
        if snap.get("challenge_hits"):
            return "blocked", f"challenge evidence: {','.join(map(str, snap['challenge_hits']))}"
        st = search_state(snap.get("scripts") or [])
        if complete(st):
            return "ok", st
    bad = [s for s in statuses if s in (403, 429)]
    if bad:
        return "blocked", f"HTTP {bad[0]} main-frame document"
    if last is not None:
        if last.get("challenge_hits"):
            return "blocked", f"challenge evidence: {','.join(map(str, last['challenge_hits']))}"
        if not _str(last.get("title")):
            return "blocked", "empty title (page did not render)"
        return "missing", "page data missing"
    return "missing", "page data missing (the page did not load)"


async def run(browser, cdp, years, max_pages):
    tab = await browser.get("about:blank")
    statuses = []

    def on_response(ev):
        try:
            if ev.type_ == cdp.network.ResourceType.DOCUMENT and ev.frame_id == tab.target.target_id:
                statuses.append(ev.response.status)
        except Exception:
            pass

    await tab.send(cdp.network.enable())
    tab.add_handler(cdp.network.ResponseReceived, on_response)

    seen_vins, seen_ids = set(), set()
    for n in range(1, max_pages + 1):
        offset = (n - 1) * PAGE_SIZE
        if n > 1:
            await asyncio.sleep(random.uniform(4, 7))
        url = search_url(years, offset)
        print(f"[Autotrader] Loading page {n} (firstRecord={offset})...", file=sys.stderr)
        kind, val = await load_page(tab, cdp, url, statuses)
        if kind == "blocked":
            return fail(2, f"Blocked on page {n}: {val}")
        if kind == "missing":
            return fail(5, f"No page data on page {n}: {val}")
        st = val
        ids = [str(i) for i in st["inventoryIds"]]
        if st["currentPage"] != n:
            return fail(4, f"Pagination not honoured: page {n} reports currentPage {st['currentPage']}")
        if n > 1 and not half_rule_ok(ids, seen_ids):
            unseen = sum(1 for i in ids if i not in seen_ids)
            return fail(4, f"Pagination not honoured: page {n} has {unseen} of {len(ids)} organic ids unseen")
        seen_ids.update(ids)
        out = extract(st)
        new = [r for r in out["records"] if r["vin"] not in seen_vins]
        seen_vins.update(r["vin"] for r in new)
        emit(new)
        total = st["totalResultCount"]
        print(f"[Autotrader] page {n}: organic {len(ids)}, objects {len(st['inventory'])}, "
              f"new VINs {len(new)}, total {total}", file=sys.stderr)
        if offset + len(ids) >= total:
            print(f"[Autotrader] Done: {len(seen_vins)} listings over {n} pages", file=sys.stderr)
            return FAIL["code"]
        if not ids:
            return fail(4, f"Page {n} has no results but the total is {total}")
        if n == max_pages:
            return fail(6, f"page cap: stopped at {max_pages} pages, "
                           f"{offset + len(ids)} of {total} results")
    return FAIL["code"]


async def close_browser(b, close_cmd, timeout=6.0):
    """Ask Chrome to close and wait for it to exit, so it writes its cookies to the kept
    profile (it saves them only every 30 s otherwise, and the runner kills whatever is
    left as soon as this script exits). True when it exited in time."""
    proc = getattr(b, "_process", None)
    if proc is None:
        return False
    deadline = asyncio.get_running_loop().time() + timeout
    try:
        # in nodriver the Browser itself is the connection
        await asyncio.wait_for(b.send(close_cmd), timeout=timeout / 2)
    except Exception:
        pass  # Chrome often drops the connection before it answers
    while proc.returncode is None:
        if asyncio.get_running_loop().time() >= deadline:
            return False
        await asyncio.sleep(0.05)
    return True


async def main(argv):
    import nodriver as uc
    years = parse_years(argv)
    max_pages = int(arg(argv, "--max-pages", "12"))
    timeout = float(arg(argv, "--timeout", "480"))
    print("[Autotrader] Launching undetected Chrome...", file=sys.stderr)
    held = []

    profile = arg(argv, "--profile-dir")
    kw = {"user_data_dir": prepare_profile(profile)} if profile else {}

    async def go():
        # One deadline covers Chrome startup and the page loop.
        if "--minimized" in argv:
            held.append(await uc.start(headless=False, browser_args=MINIMIZED_ARGS + proxy_args(), **kw))
        else:
            held.append(await uc.start(headless=False, browser_args=proxy_args(), **kw))
        return await run(held[0], uc.cdp, years, max_pages)

    try:
        return await asyncio.wait_for(go(), timeout=timeout)
    except asyncio.TimeoutError:
        return fail(7, f"Timed out after {timeout:g}s")
    finally:
        # Stop the returned browser, and any Chrome that a cut-off start had
        # already launched (nodriver registers it once the process exists).
        started = list(held)
        try:
            started += [b for b in uc.util.get_registered_instances() if b not in started]
        except Exception:
            pass
        for b in started:
            # A kept profile needs a clean close; a temporary one is thrown away.
            if profile and await close_browser(b, uc.cdp.browser.close()):
                continue
            try:
                b.stop()
            except Exception:
                pass


def parse_file(path):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    st = search_state(data.get("scripts") or [])
    out = extract(st)
    out["complete"] = complete(st)
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    if "--parse-file" in sys.argv:
        sys.exit(parse_file(arg(sys.argv, "--parse-file")))
    try:
        code = asyncio.run(main(sys.argv)) or 0
    except Exception as e:  # an uncaught error still ends with a reason
        msg = " ".join(str(e).split()) or type(e).__name__
        print(f"[Autotrader] Crashed: {msg}", file=sys.stderr)
        FAIL["code"], FAIL["reason"] = 1, f"Crashed: {msg}"
        code = 1
    sys.stdout.flush()
    if code != 0:
        print(f"[Autotrader] FAILED: {FAIL['reason'] or f'exit code {code}'}", file=sys.stderr)
    sys.stderr.flush()
    sys.exit(code)
