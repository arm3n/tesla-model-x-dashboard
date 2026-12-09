# Tesla Model X HW4 Dashboard

A local dashboard that collects used Tesla Model X listings (every trim) from 9 sources and identifies HW4 candidates from the VIN. The default view applies the filters listed under Smart Filtering; some unknown values pass.

![Dashboard](docs/screenshot-dashboard.png)

*The screenshot is from an earlier version; columns, filters, stats and buttons differ.*

## Features

### Multi-Source Aggregation
Pulls listings from **9 sources** and deduplicates them by VIN. Every source searches model years 2023-2027 (`src/scraper/model-years.ts`), and several also limit mileage or price in their own search (none limits the trim: Cars.com, Edmunds and the others search every Model X trim), so **Show all listings** is limited to what those searches return.

| Source | Method | Notes |
|--------|--------|-------|
| Tesla Inventory | nodriver (undetected Chrome) | Official Tesla used inventory, with title status and accident history |
| MarketCheck | REST API (`MARKETCHECK_API_KEY`) | Price, mileage, colors, dealer |
| Auto.dev | REST API (`AUTO_DEV_API_KEY`) | Price, mileage, colors, dealer |
| Autotrader | nodriver (undetected Chrome) | Search-page data (the page's own Next.js state), with title and accident flags from the vehicle-history summary |
| TrueCar | fetch + Cheerio, run in a Node.js subprocess; nationwide (5,000-mile radius), up to 9 pages, no retry | Next.js page state (JSON-LD and cards as fallback), with title and accident history |
| Edmunds | nodriver (undetected Chrome) | Page state (`__PRELOADED_STATE__` or `window.EDM.preloadedState`), with title and accident history; also re-checks single listings |
| eBay Motors | eBay Browse API (`EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET`) | Auction and fixed-price listings |
| Cars.com | nodriver (undetected Chrome) | Search cards (VIN from the card's data), with detail pages only for cards without a VIN |
| CarGurus | **disabled**: blocked by a DataDome captcha (checked 2026-12-02) | None while disabled |

Sites change and block scrapers. Each refresh logs every source's row count and status in the **Scraper Logs** panel. A source that fails is logged as an error, a timeout or incomplete, with the reason shown in the panel; the server console has each scraper's full output. A disabled source is skipped and logged as **disabled** with its reason.

### VIN-Based Intelligence

- **HW4 detection** from the VIN serial number:
  - 2024+ Model X = **Confirmed** HW4
  - 2023, serial 390,000 or higher = **Confirmed**
  - 2023, serial 385,000-389,999 = **Likely**
  - 2023, serial 370,000-384,999 = **Uncertain** (flagged for manual verification)
- **Seat count** decoded from VIN position 6 (5/6/7 seat)
- **Trim** decoded from VIN position 8 (Long Range vs Plaid)
- **Tesla option codes** parsed when available: they can confirm HW4, or rule it out when the VIN does not confirm it, and fill in exterior color, interior color and seat count when the listing does not give them

### All Trims

Every Model X trim is kept and shown. The trim comes from the VIN (position 8: 5 = Long Range, 6 = Plaid) and is shown in the **Trim** column, where it can be filtered. Nothing is deleted at server start.

### Smart Filtering

The default view shows a listing only if all of these hold (every trim and every interior color pass):
- HW4 status is confirmed, likely, uncertain or ask dealer
- 6 seats, or seat count unknown
- Price $1,000-$85,000 (a missing price hides the listing)
- Mileage 50,000 or less (unknown mileage passes)
- Title is not branded (salvage, rebuilt, flood, lemon, junk, parts only, certificate of destruction, non-repairable, branded); an unknown title passes
- No reported accident; unknown accident history passes
- Seen in the last 14 days
- Not excluded by you

Toggle **Show all listings** to see every active listing in the database, including excluded, stale and filtered-out ones.

### Interactive Dashboard

- **AG Grid** with sorting, column filtering, and pagination
- **Color-coded HW4 badges**: click to cycle the status (confirmed/likely/uncertain/ask dealer/no)
- **Favorite/star** listings to pin them to the top
- **Exclude** listings with optional reason (e.g., "bad photos", "overpriced")
- **Edit** a listing's fields or its link; your edits survive refreshes and can be reset
- **Trim** column (Plaid or Long Range, from the VIN)
- **Thumbnail images** from listing photos
- **Direct links** to each source's listing page, plus a dealer-site link when enrichment found one
- **Re-scrape** and **Re-enrich** for selected rows: re-check listings at their source (a listing Edmunds no longer finds gets a **SOLD?** badge; Edmunds checks each listing page, while other sources run their full search and keep only the selected VINs), or search dealer sites again
- **Summary bar**: listing count, average price, price range, HW4 confirmed count, favorites count, how many listings are hidden as not seen in 14 days, and per-source chips (e.g., `edmunds 220/1183` = 220 scraped in the last run, 1183 in the database credited to Edmunds)
- **Live refresh progress** per source, and a **Scraper Logs** panel with the history of each run

### Source Selection

Choose which sources to refresh. Skip slow scrapers when you only need a quick update from the API sources.

### Data Persistence

- **SQLite database** (`bun:sqlite`) stores all listings with UPSERT logic
- **Price history tracking**: records each price change a refresh finds, with a timestamp (not your manual price edits, and not for a VIN whose price you have edited), in the `price_history` table; there is no view for it in the dashboard yet
- **Excluded VINs** persist across refreshes with reasons
- **HW4 manual overrides** survive data refreshes
- **Favorites** persist independently

### Enrichment (optional)

With a Brave Search API key, the dashboard can search dealer sites for a listing's missing price, mileage, colors or photo. It only fills blank fields. Enrichment runs from **Re-enrich** on selected rows or `POST /api/enrich`, not during a normal refresh; a refresh re-applies results already found.

## Tech Stack

- **[Bun](https://bun.sh)**: runtime, HTTP server, SQLite
- **[AG Grid Community](https://www.ag-grid.com/)**: data grid (CDN, no build step)
- **[nodriver](https://github.com/ultrafunkamsterdam/nodriver)**: undetected Chrome for Tesla, Edmunds, Cars.com and Autotrader
- **[Playwright](https://playwright.dev/)**: headless Chromium for the offline tests of the fetchers' page scripts (no source uses it)
- **[Cheerio](https://cheerio.js.org/)**: HTML parsing for TrueCar
- **[MarketCheck API](https://www.marketcheck.com/)**, **[Auto.dev API](https://auto.dev/)** and the **[eBay Browse API](https://developer.ebay.com/api-docs/buy/browse/overview.html)**: API sources (each needs its own key)
- **[Brave Search API](https://brave.com/search/api/)**: optional enrichment

Zero frontend build step. Single HTML file with inline CSS/JS served by Bun.

## Setup

### Prerequisites

- [Bun](https://bun.sh) v1.3+
- [Node.js](https://nodejs.org) 22.18+ as `node` on the PATH: TrueCar runs in a Node.js subprocess because TrueCar blocks Bun's TLS fingerprint; `node` runs the TypeScript runner directly, so nothing is downloaded
- [Python](https://python.org) 3.10+ as `python` on the PATH, with the `nodriver` package, and Google Chrome installed (for Tesla, Edmunds, Cars.com and Autotrader; nodriver opens a visible Chrome window)
- `curl` on the PATH (used by enrichment)
- API keys for the API sources you want to use (see Configure)

### Install

```bash
git clone https://github.com/arm3n/tesla-model-x-dashboard.git
cd tesla-model-x-dashboard
bun install
npx playwright install chromium
pip install nodriver
mkdir data
```

The database file is created on first start, but its folder must exist (`data/` by default).

### Configure

Create a `.env` file in the project root:

```env
MARKETCHECK_API_KEY=your_api_key_here
AUTO_DEV_API_KEY=your_api_key_here
EBAY_CLIENT_ID=your_client_id_here
EBAY_CLIENT_SECRET=your_client_secret_here

# Optional: enrichment
# BRAVE_API_KEY=

# Optional: server and database
# PORT=3000
# HOST=127.0.0.1
# DASHBOARD_DB=data/listings.db

# Optional: login (for a server others can reach)
# DASHBOARD_PASSWORD=
# DASHBOARD_USER=tesla
```

- MarketCheck, Auto.dev and eBay Motors each fail their own run with an error if their key is missing; the other sources still run. Leave a source unchecked in the refresh dialog if you don't use it.
- If `BRAVE_API_KEY` is not set at all, the key is read from the `brave-search` MCP server entry in `~/.claude.json`, if there is one. Setting it to an empty value turns enrichment off.
- `DASHBOARD_DB` (default `data/listings.db`) is used by both the server and `bun run refresh`.
- `DASHBOARD_PASSWORD` turns on a login: every page and API request then needs HTTP Basic auth with `DASHBOARD_USER` (default `tesla`) and that password. Without it there is no login, which is fine for a server only you can reach.
- Requests that change data (POST, PATCH, PUT, DELETE) are refused when the browser says they came from another site, so a page on another site cannot use your login to start a refresh or edit listings.

### Run

```bash
# Start the dashboard server (restarts on file changes)
bun run dev

# Or without watching
bun run start

# Open http://127.0.0.1:3000
```

The server listens on `127.0.0.1:3000` unless `HOST` or `PORT` says otherwise.

### Hosting (container)

`Dockerfile` builds an image for a hosted container (used on Railway). It has Bun, Python with nodriver in a venv at `/opt/venv`, Google Chrome, a virtual display (Xvfb) and Node.js. `docker/start.sh`:

1. refuses to start when `DASHBOARD_PASSWORD` is unset or empty, so a public server always has a login;
2. starts the virtual display and waits up to 10 s for it;
3. if `TS_AUTHKEY` is set, joins a Tailscale network in userspace mode and relays `127.0.0.1:3128` to the proxy node `nas-car-proxy`, then sets `SCRAPER_PROXY=http://127.0.0.1:3128` (see below); every Tailscale step has a time limit, and any failure there is logged in one line and the server starts without the proxy;
4. runs the server under `tini` (which then becomes PID 1) with `HOST=0.0.0.0` and the database at `/data/listings.db` (mount a volume at `/data`), and with `BROWSER_CONCURRENCY=1` unless the host sets it.

Set `DASHBOARD_PASSWORD` (and the API keys you use) as the host's variables, never in the image. `BROWSER_CONCURRENCY` limits how many browser (Chrome) sources (Tesla, Autotrader, Edmunds, Cars.com) run at once; the others are not limited. Unset, as at home, there is no limit. With a limit, a refresh takes longer (up to about 25 minutes if every browser source runs to its timeout), and the page follows a job for up to 60 minutes after its live progress stream drops. `.dockerignore` keeps `data/` and `.env` out of the build.

Car-site proxy (optional): car sites may refuse a cloud server's address, so the browser sources can send Chrome's traffic through a home proxy instead. Set `TS_AUTHKEY` to a Tailscale auth key (tagged, ephemeral, reusable) for a tailnet whose policy lets this server reach only the proxy's port 3128. `start.sh` writes the key to a private temporary file for `tailscale up`, deletes it, and removes `TS_AUTHKEY` from the environment before any other process starts; the script runs as PID 1 and its final `exec` replaces PID 1's environment, so neither the server, Chrome nor `/proc/1/environ` holds the key afterwards. With `SCRAPER_PROXY` set, `scripts/proxy_args.py` gives each Chrome launch `--proxy-server` and `--webrtc-ip-handling-policy=disable_non_proxied_udp`, which blocks WebRTC UDP outside the proxy; host names are then resolved at the proxy. Without `TS_AUTHKEY` (and at home) nothing changes. `tests/start-sh-proxy.stub.sh` tests this part of `start.sh` offline with stub programs; it needs Linux and root, so run it in a throwaway container.

Autotrader on the home NAS (optional): Autotrader blocks the hosted browser even through the proxy, but not a browser on the NAS. With `AUTOTRADER_REMOTE=nas` the hosted server does not start Chrome for Autotrader; `scripts/remote-run.py` connects over the tailnet (`tailscale nc nas-car-proxy 3129`) to `scripts/at_runner.py`, which runs `autotrader-fetch.py` on the NAS through the same proxy and sends back its output lines and exit code. The runner container (`docker/at-runner.sh`, the same image) shares the proxy node's network, listens only on `127.0.0.1:3129`, runs one fixed command with the years from `model-years.ts`, refuses to start without `SCRAPER_PROXY=http://127.0.0.1:3128`, its Chrome policy and a writable `/profile` volume, and exits after each run so Docker restarts it. Chrome would otherwise connect to loopback and link-local addresses directly (its implicit proxy bypass; every Autotrader load with the flag that sends them through the proxy got the block page, cause not isolated), so the policy (`docker/at-runner-chrome-policy.json`, installed by `docker/at-runner.sh`) classes the proxy address as public and blocks a page's subresource, frame and WebSocket requests to other loopback or local-network addresses (Local Network Access; Chrome may still open the TCP connection or send a TLS greeting first, but sends no HTTP request), and blocks plain-`http` navigations and the listed local hosts. The fetcher keeps its Chrome profile in `/profile/chrome` (`--profile-dir`), so cookies carry over between runs like a normal browser's; stale locks and caches are cleared before each run. The client sends a heartbeat every 10 s; without one for 30 s, or when either side goes away, the runner kills the fetcher's whole process group. A run counts as complete only when every output line arrived. Any other value of `AUTOTRADER_REMOTE` is reported and ignored. `tests/at-runner-e2e.sh` runs `tests/at_runner_e2e.py` (runner, client and a real-Chrome proxy check, offline) in the built image. The NAS runner has its own image, built on the NAS: rebuild and recreate it whenever a file it uses changes (`autotrader-fetch.py`, `at_runner.py`, `docker/at-runner.sh`, `docker/at-runner-chrome-policy.json`, `proxy_args.py`, `model-years.ts`, or the Dockerfile's Chrome and Python layers); a Railway deploy does not update it.

The container runs as root, so nodriver turns Chrome's sandbox off. The consequence: a browser exploit on a dealer page that a scraper visits could reach the service's API keys and the shared favorites and edits. This is accepted for a small private dashboard; don't reuse those API keys anywhere that matters more.

### Refresh Data

Click **Refresh Now** in the dashboard, or run from the command line:

```bash
bun run refresh
```

## Architecture

```
src/
  server.ts              Bun.serve() (127.0.0.1:3000 by default)
  db.ts                  SQLite via bun:sqlite (listings, price_history, excluded_vins, favorites,
                         hw4_overrides, url_overrides, listing_overrides, scraper_logs,
                         enrichment_cache, meta)
  normalize.ts           Deduplication, VIN enrichment, filtering logic
  rules.ts               Shared rules (branded title, number parsing)
  completeness.ts        Completeness score that picks the best source for a VIN
  scraper/
    marketcheck.ts       MarketCheck REST API
    auto-dev.ts          Auto.dev REST API
    autotrader.ts        Autotrader (nodriver subprocess, search-page data)
    tesla.ts             Tesla inventory (nodriver subprocess)
    truecar.ts           TrueCar (fetch + Cheerio, Next.js page state, JSON-LD fallback)
    edmunds.ts           Edmunds (nodriver subprocess, page state; per-listing re-check)
    ebay-motors.ts       eBay Motors (Browse API)
    cars-com.ts          Cars.com (nodriver subprocess)
    cargurus.ts          CarGurus (fetch of a JSON search endpoint; disabled)
    enrich.ts            Optional enrichment via Brave Search
    run-in-node.ts       Runs a scraper in a Node.js subprocess (used by TrueCar)
    stealth-browser.ts   Playwright stealth launcher (not used)
    model-years.ts       Model years every scraper searches
    parse-number.ts      Number parsing for scraped text
    process-util.ts      Subprocess helpers (process-tree kill)
    types.ts             Shared Listing/RawListing interfaces
  vin/
    hw4-check.ts         HW4 heuristic, seat count, trim from VIN
    decoder.ts           NHTSA vPIC client (not used)
    option-codes.ts      Tesla option code decoder
scripts/
  refresh.ts             Orchestrates all scrapers with progress callbacks
  pw-scraper-runner.ts   Node.js entry point that run-in-node.ts starts for TrueCar
                         (also runs eBay and CarGurus by hand)
  tesla-fetch.py         Python nodriver scraper for Tesla inventory
  edmunds-fetch.py       Python nodriver scraper for Edmunds search pages
  edmunds-vdp-fetch.py   Python nodriver scraper for single Edmunds listings
  cars-com-fetch.py      Python nodriver scraper for Cars.com
  autotrader-fetch.py    Python nodriver scraper for Autotrader search pages
  at_runner.py           Autotrader runner for the home NAS container
  remote-run.py          Runs Autotrader on the NAS runner (AUTOTRADER_REMOTE=nas)
public/
  index.html             Single-file dashboard (AG Grid + vanilla JS)
tests/                   bun test suites
```

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/listings` | Filtered listings (`?all=true` for every active listing) |
| GET | `/api/sources` | Per-source scraped counts, DB attribution, and disabled sources with reasons |
| POST | `/api/refresh` | Start a refresh: `{}` for all sources, `{ sources: ["marketcheck"] }` for some, or `{ vins: [{ vin, year, source }] }` to re-check single listings |
| GET | `/api/refresh/progress` | Poll refresh progress (`?since=timestamp`) |
| GET | `/api/refresh/stream` | Refresh progress as server-sent events |
| POST | `/api/exclude` | Exclude a VIN (`{ vin, reason }`) |
| DELETE | `/api/exclude` | Restore an excluded VIN (`{ vin }`) |
| GET | `/api/excluded` | List all excluded VINs |
| POST | `/api/hw4` | Override HW4 status (`{ vin, hw4Status }`) |
| POST | `/api/url-override` | Set a listing's link (`{ vin, url }`) |
| DELETE | `/api/url-override` | Remove a link override (`{ vin }`) |
| GET | `/api/url-overrides` | List link overrides |
| PATCH | `/api/listing` | Edit a listing's fields (`{ vin, fields }`) |
| DELETE | `/api/listing-overrides` | Remove all field edits for a VIN (`{ vin }`) |
| GET | `/api/listing-overrides` | List field edits |
| POST | `/api/favorite` | Favorite a VIN (`{ vin, note }`) |
| DELETE | `/api/favorite` | Unfavorite a VIN (`{ vin }`) |
| GET | `/api/favorites` | List all favorites |
| GET | `/api/scraper-logs` | Scraper run history with per-source stats (`?limit=N`) |
| POST | `/api/enrich` | Start enrichment of listings with missing fields |
| POST | `/api/enrich-vins` | Start enrichment of given VINs (`{ vins: [...] }`) |

## HW4 Detection Logic

Tesla transitioned from HW3 to HW4 during the 2023 model year. The VIN encodes enough information to determine hardware version with high confidence:

```
VIN: 7 S A X C B E 5 _ P F 3 8 5 1 2 3
     1 2 3 4 5 6 7 8 9 10 11  [serial]

Position 4  = X         Model X
Position 6  = B         6-seat (captain's chairs)
Position 8  = 5         Long Range AWD (6 = Plaid)
Position 10 = P         2023 model year
Serial      = 385123    385,000-389,999 = HW4 likely
```

| Model Year | Serial Range | HW4 Status |
|-----------|-------------|------------|
| 2024+ | Any | Confirmed |
| 2023 | >= 390,000 | Confirmed |
| 2023 | 385,000 - 389,999 | Likely |
| 2023 | 370,000 - 384,999 | Uncertain |
| 2023 | < 370,000 | No |
| 2022 and earlier | Any | No |

## License

MIT
