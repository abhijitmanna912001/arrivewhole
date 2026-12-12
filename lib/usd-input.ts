// Strict US-dollar text to integer cents, for the rate inputs on the agreement
// review screen (docs/LLD-ui.md section 6). Pure. Integer and string
// arithmetic only: no parseFloat, no multiplying a fractional number.

// Digits, optionally a point and one or two digits. \d without the u flag
// matches ASCII 0-9 only.
const USD_TEXT = /^(\d+)(?:\.(\d{1,2}))?$/;

/**
 * "12.50" -> 1250, "12.5" -> 1250, "12.05" -> 1205, "7" -> 700.
 * Leading and trailing whitespace is ignored. Returns null for anything else
 * (currency signs, separators, signs, exponents, ".5", "5.", inner spaces),
 * for zero, and for amounts that are not a safe integer number of cents.
 * Ranges (1 to 1,000,000 cents, reduced below full) stay with the API.
 */
export function parseUsdToCents(text: string): number | null {
  const match = USD_TEXT.exec(text.trim());
  if (!match) return null;
  const [, wholeDigits, fractionDigits = ""] = match;

  // Number() of a digit string is an integer; above 2^53 it is not safe.
  const wholeDollars = Number(wholeDigits);
  if (!Number.isSafeInteger(wholeDollars)) return null;
  const cents = wholeDollars * 100 + Number(fractionDigits.padEnd(2, "0"));

  // A product of integers is exact up to 2^53, so an unsafe result is rejected here.
  if (!Number.isSafeInteger(cents) || cents <= 0) return null;
  return cents;
}

/**
 * Integer cents as dollar text for prefilling an input: 1250 -> "12.50",
 * 7 -> "0.07", 700 -> "7.00". Built from the digit string, never by dividing.
 * Returns "" for anything that is not a non-negative safe integer.
 */
export function centsToUsdInput(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) return "";
  const digits = String(cents).padStart(3, "0");
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}
