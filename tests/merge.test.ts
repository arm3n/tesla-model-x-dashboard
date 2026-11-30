// Phase 2a merge-rule tests. Pure functions only: no database, network or scraper.
import { describe, test, expect } from "bun:test";
import { normalize, filterListings } from "../src/normalize.ts";
import { computeCompleteness } from "../src/completeness.ts";
import { isBlackInterior, isBadTitle, parsePrice, parseMileage } from "../src/rules.ts";
import type { RawListing } from "../src/scraper/types.ts";

const VIN = "7SAXCBE60RF000001"; // Plaid (position 8 = 6), 6-seat, 2024 (HW4 confirmed)

function raw(over: Partial<RawListing> = {}): RawListing {
  return {
    vin: VIN, source: "autotrader", url: "https://example.test/car", price: 79000, mileage: 10000, year: 2024,
    trim: "Plaid", exteriorColor: "Red", interiorColor: "White", seatCount: 6, dealerName: "Dealer",
    dealerLocation: "Fremont, CA", imageUrl: null, listedDate: null, titleStatus: "clean", accidentHistory: "clean",
    ...over,
  };
}
async function merge(...raws: RawListing[]) {
  const out = await normalize(raws);
  expect(out.length).toBe(1);
  return out[0]!;
}

describe("placeholders", () => {
  test("primary 'Unspecified' + secondary 'Black' (no stored row) merges to Black and fails the interior rule", async () => {
    const l = await merge(raw({ source: "tesla", interiorColor: "Unspecified" }), raw({ source: "edmunds", interiorColor: "Black" }));
    expect(l.interiorColor).toBe("Black");
    expect(filterListings([l])).toEqual([]);
  });
  test("control: a White interior passes the same filter", async () => {
    const l = await merge(raw({ source: "tesla", interiorColor: "Unspecified" }), raw({ source: "edmunds", interiorColor: "White" }));
    expect(l.interiorColor).toBe("White");
    expect(filterListings([l]).length).toBe(1);
  });
  test("placeholders become blank on every descriptive field", async () => {
    const l = await merge(raw({ interiorColor: "?", exteriorColor: "-", dealerName: "N/A", dealerLocation: "unknown", titleStatus: "Unspecified" }));
    expect([l.interiorColor, l.exteriorColor, l.dealerName, l.dealerLocation, l.titleStatus]).toEqual(["", "", "", "", null]);
  });
  test("a placeholder earns no completeness point, so it cannot outrank real data", () => {
    expect(computeCompleteness(raw({ interiorColor: "Unspecified" }), true)).toBe(computeCompleteness(raw({ interiorColor: "" }), true));
    expect(computeCompleteness(raw({ interiorColor: "Black" }), true)).toBe(computeCompleteness(raw({ interiorColor: "" }), true) + 1);
  });
});

describe("interior rule", () => {
  // Every distinct interiorColor in a copy of the live DB (2026-11-29), plus extra cases.
  const table: [string, boolean][] = [
    ["All Black leatherette", true],
    ["Black and White leatherette", false],
    ["Black", true],
    ["", false],
    ["Cream leatherette", false],
    ["White", false],
    ["White/Black", false],
    ["Unspecified", false],
    ["Cream", false],
    ["BLACK", true],
    ["Beige", false],
    ["CREAM", false],
    ["WHITE", false],
    ["Taupe", false],
    ["Black Leatherette", true],
    ["vehicleQuickView", false],
    ["White Leatherette", false],
    ["Tan Leatherette", false],
    ["Tan", false],
    ["Off-White", false],
    ["Model X", false],
    ["Gray", false],
    ["Black w/ Carbon Fiber", true],
    ["Black (Charcoal)", true],
    ["?", false],
    // extra
    ["Ebony", true], ["Charcoal", true], ["Onyx", true], ["Blk/Black", true], ["Black/Gray", true],
    ["Black & Ivory", false], ["Ebony/Beige", false], ["Blackberry", false],
  ];
  for (const [color, expected] of table) {
    test(`${JSON.stringify(color)} → ${expected ? "black" : "not black"}`, () => {
      expect(isBlackInterior(color)).toBe(expected);
    });
  }
  test("null is not black", () => expect(isBlackInterior(null)).toBe(false));
});

describe("title strings", () => {
  const table: [string | null, boolean][] = [
    ["salvage", true], ["Salvage Title", true], ["rebuilt", true], ["Flood damage", true], ["lemon", true],
    ["branded", true], ["Branded title", true], ["junk", true], ["parts only", true],
    ["clean", false], ["used", false], ["unbranded", false], ["", false], [null, false],
  ];
  for (const [t, expected] of table) {
    test(`${JSON.stringify(t)} → ${expected}`, () => expect(isBadTitle(t)).toBe(expected));
  }
});

describe("price parsing", () => {
  test("text prices parse with parseFloat after dropping $ and commas", () => {
    expect(parsePrice("$79,995.00")).toBe(79995);
    expect(parsePrice("79,995")).toBe(79995);
    expect(parsePrice(81000)).toBe(81000);
    expect(parsePrice("64500.5")).toBe(64501);
  });
  test("under 1000 or unparseable is 0", () => {
    expect(parsePrice(999)).toBe(0);
    expect(parsePrice("$500")).toBe(0);
    expect(parsePrice("call for price")).toBe(0);
    expect(parsePrice(null)).toBe(0);
  });
  test("mileage text parses", () => {
    expect(parseMileage("10,500 mi")).toBe(10500);
    expect(parseMileage({ value: "12,000" })).toBe(12000);
    expect(parseMileage("")).toBe(0);
  });
  test("normalize applies them: a text price and a sub-1000 price", async () => {
    expect((await merge(raw({ price: "$79,995.00" as any }))).price).toBe(79995);
    expect((await merge(raw({ price: 1 }))).price).toBe(0);
  });
  test("the merge fills price and mileage from another source when the primary has 0", async () => {
    const l = await merge(raw({ source: "tesla", price: 0, mileage: 0 }), raw({ source: "edmunds", price: 78500, mileage: 9000 }));
    expect([l.price, l.mileage, l.source]).toEqual([78500, 9000, "tesla"]);
  });
  test("control: a primary price is not replaced", async () => {
    const l = await merge(raw({ source: "tesla", price: 80000 }), raw({ source: "edmunds", price: 78500 }));
    expect(l.price).toBe(80000);
  });
});

describe("adverse data wins the merge", () => {
  test("a secondary salvage title beats a primary clean title", async () => {
    const l = await merge(raw({ source: "tesla", titleStatus: "clean" }), raw({ source: "edmunds", titleStatus: "salvage" }));
    expect(l.titleStatus).toBe("salvage");
    expect(filterListings([l])).toEqual([]);
  });
  test("a primary branded title stays branded", async () => {
    const l = await merge(raw({ source: "tesla", titleStatus: "branded" }), raw({ source: "edmunds", titleStatus: "clean" }));
    expect(l.titleStatus).toBe("branded");
  });
  test("a secondary accident beats a primary clean history", async () => {
    const l = await merge(raw({ source: "tesla", accidentHistory: "clean" }), raw({ source: "edmunds", accidentHistory: "accident" }));
    expect(l.accidentHistory).toBe("accident");
    expect(filterListings([l])).toEqual([]);
  });
  test("control: all-clean sources stay clean and pass", async () => {
    const l = await merge(raw({ source: "tesla" }), raw({ source: "edmunds" }));
    expect([l.titleStatus, l.accidentHistory]).toEqual(["clean", "clean"]);
    expect(filterListings([l]).length).toBe(1);
  });
});
