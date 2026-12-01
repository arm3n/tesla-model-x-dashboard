/**
 * Model years every scraper searches (inclusive). HW4 started late 2023, so
 * older cars are filtered out by the HW4 check anyway. Raise `max` here when
 * a new model year goes on sale; the Python fetchers get it as `--years`.
 */
export const MODEL_YEARS = { min: 2023, max: 2027 } as const;

/** Every year in the range, e.g. [2023, 2024, 2025, 2026, 2027]. */
export const MODEL_YEAR_LIST: number[] = Array.from(
  { length: MODEL_YEARS.max - MODEL_YEARS.min + 1 },
  (_, i) => MODEL_YEARS.min + i,
);

/** "2023-2027": the form the APIs and the `--years` argument take. */
export const MODEL_YEAR_RANGE = `${MODEL_YEARS.min}-${MODEL_YEARS.max}`;
