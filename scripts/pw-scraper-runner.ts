/**
 * This script is executed by Node.js (which runs TypeScript natively) to run scrapers that cannot
 * run under Bun (Playwright browsers, TLS fingerprinting).
 *
 * Usage: node scripts/pw-scraper-runner.ts <scraper-name>
 * Output (stdout), read by src/scraper/run-in-node.ts:
 *   - one `__PW_PAGE__<json>__PW_PAGE_END__` line per page, as soon as the
 *     scraper streams it (scrapers that take onPartialResults);
 *   - on success, the full result between __PW_RESULTS_START__/END__.
 * Exit codes: 0 success, 6 stopped at a page cap with pages left
 * (ScraperIncompleteError), 1 any other error. Pages already printed stay
 * printed, so the caller keeps them.
 */

import { ScraperIncompleteError } from "../src/scraper/types.ts";

const scraperName = process.argv[2];

if (!scraperName) {
  console.error("Usage: node scripts/pw-scraper-runner.ts <scraper-name>");
  process.exit(1);
}

/** Print one page marker on its own line. */
function emitPage(batch: unknown[]) {
  process.stdout.write("\n__PW_PAGE__" + JSON.stringify(batch) + "__PW_PAGE_END__\n");
}

async function run() {
  let results: any[];

  switch (scraperName) {
    case "ebay": {
      const { scrapeEbayMotors } = await import("../src/scraper/ebay-motors.ts");
      results = await scrapeEbayMotors(undefined, emitPage);
      break;
    }
    case "cars.com": {
      // Cars.com now uses nodriver (Python) — not run via this Node.js runner
      console.error("[cars.com] This scraper uses nodriver directly, not the Node.js runner");
      results = [];
      break;
    }
    case "cargurus": {
      const { scrapeCarGurus } = await import("../src/scraper/cargurus.ts");
      results = await scrapeCarGurus();
      break;
    }
    case "truecar": {
      const { scrapeTrueCar } = await import("../src/scraper/truecar.ts");
      results = await scrapeTrueCar(undefined, emitPage);
      break;
    }
    default:
      console.error(`Unknown scraper: ${scraperName}`);
      process.exit(1);
  }

  // Write results as JSON to stdout on a marked line so we can parse it
  // Use a unique delimiter to separate from console.log output
  process.stdout.write("\n__PW_RESULTS_START__\n");
  process.stdout.write(JSON.stringify(results));
  process.stdout.write("\n__PW_RESULTS_END__\n");
}

run().catch((err) => {
  console.error(`[pw-runner] Error running ${scraperName}:`, err instanceof Error ? err.message : err);
  // Let stdout drain (page markers) before exiting
  process.stdout.write("", () => process.exit(err instanceof ScraperIncompleteError ? 6 : 1));
});
