// Phase 4e: number parsing and option-code decoding.
import { describe, test, expect } from "bun:test";
import { parseNumber } from "../src/scraper/parse-number.ts";
import { decodeOptionCodes } from "../src/vin/option-codes.ts";
import { scrapeTrueCar } from "../src/scraper/truecar.ts";

describe("parseNumber", () => {
  test.each([
    ["$69,990.00", 69990],
    ["69,990", 69990],
    ["70000", 70000],
    ["12,345 mi", 12345],
    ["12,345.6", 12346],
    ["Price: $1,234.49", 1234],
    ["", 0],
    ["n/a", 0],
  ])("%p -> %p", (input, expected) => {
    expect(parseNumber(input)).toBe(expected);
  });

  test("numbers pass through, rounded; other types are 0", () => {
    expect(parseNumber(70000)).toBe(70000);
    expect(parseNumber(69990.6)).toBe(69991);
    expect(parseNumber(NaN)).toBe(0);
    expect(parseNumber(undefined)).toBe(0);
    expect(parseNumber(null)).toBe(0);
  });
});

describe("TrueCar keeps the decimal point in prices and mileage", () => {
  test("JSON-LD price '69,990.00' and mileage '12,345' parse as 69990 and 12345", async () => {
    const vin = "7SAXCBE60PF000001";
    const ld = JSON.stringify({ "@type": "Vehicle", vehicles: [{
      vehicleIdentificationNumber: vin, offers: { price: "69,990.00" }, mileageFromOdometer: { value: "12,345" }, releaseDate: "2023",
    }] });
    const html = `<script type="application/ld+json">${ld}</script>`;
    let call = 0;
    const r = await scrapeTrueCar(undefined, undefined, {
      inProcess: true, sleep: async () => {},
      fetch: async () => new Response(++call === 1 ? html : "<html></html>"),
    });
    expect(r[0]!.price).toBe(69990);
    expect(r[0]!.mileage).toBe(12345);
  });
});

describe("decodeOptionCodes", () => {
  test("autopilot is read from the trimmed code, with or without $ and spaces", () => {
    expect(decodeOptionCodes([" APF2 "]).autopilot).toBe("Enhanced Autopilot");
    expect(decodeOptionCodes(["$APH4"]).autopilot).toBe("Autopilot HW4");
    expect(decodeOptionCodes(["$APH4"]).hasHw4).toBe(true);
    expect(decodeOptionCodes(["XXXX"]).autopilot).toBeNull();
  });
});
