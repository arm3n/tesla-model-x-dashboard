/** HW4 status. "ask dealer" is set by hand when the VIN alone can't tell. */
export type Hw4Status = "confirmed" | "likely" | "uncertain" | "ask dealer" | "no";

export type Source =
  | "marketcheck"
  | "auto.dev"
  | "cars.com"
  | "cargurus"
  | "tesla"
  | "truecar"
  | "autotrader"
  | "ebay"
  | "edmunds";

export interface Listing {
  vin: string;
  source: Source;
  url: string;
  price: number;
  mileage: number;
  year: number;
  trim: string;
  exteriorColor: string;
  interiorColor: string;
  seatCount: number | null;
  hw4Status: Hw4Status;
  dealerName: string;
  dealerLocation: string;
  imageUrl: string | null;
  listedDate: string | null;
  firstSeen: string;
  lastSeen: string;
  isActive: boolean;
  titleStatus: string | null;
  accidentHistory: "clean" | "accident" | "unknown";
  completenessScore?: number;
  urlVerified?: boolean;
}

export interface RawListing {
  vin: string;
  source: Source;
  url: string;
  price: number;
  mileage: number;
  year: number;
  trim: string;
  exteriorColor: string;
  interiorColor: string;
  seatCount: number | null;
  dealerName: string;
  dealerLocation: string;
  imageUrl: string | null;
  listedDate: string | null;
  titleStatus?: string | null;
  accidentHistory?: "clean" | "accident" | "unknown";
  /** Tesla option codes for definitive HW4/seat/color decode */
  optionCodes?: string[];
}

/**
 * Thrown by a scraper that stopped at its safety page cap while more pages
 * remained. Results it already streamed are kept; the log shows "incomplete".
 */
export class ScraperIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScraperIncompleteError";
  }
}

/**
 * Thrown by a subprocess scraper whose own internal timer fired and killed
 * the process. Results it already streamed are kept; the log shows "timeout".
 */
export class ScraperTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScraperTimeoutError";
  }
}
