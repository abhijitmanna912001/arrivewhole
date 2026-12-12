import { describe, expect, it } from "vitest";
import { centsToUsdInput, parseUsdToCents } from "@/lib/usd-input";

describe("parseUsdToCents", () => {
  it.each([
    ["12.50", 1250],
    ["12.5", 1250],
    ["12.05", 1205],
    ["7", 700],
    ["0.01", 1],
    ["0.5", 50],
    ["007.10", 710],
    ["  12.50\n", 1250],
    ["10000", 1_000_000],
    ["90071992547409.91", Number.MAX_SAFE_INTEGER],
  ])("parses %j as %i cents", (text, cents) => {
    expect(parseUsdToCents(text)).toBe(cents);
  });

  it.each([
    "",
    "   ",
    "$12",
    "12$",
    "USD 12",
    "1,000",
    "1 000",
    "1 2",
    "-1",
    "+1",
    "1e3",
    ".5",
    "5.",
    "12.505",
    "12.5.0",
    "12,50",
    "abc",
    "١٢", // non-ASCII digits
    "Infinity",
    "NaN",
  ])("rejects %j", (text) => {
    expect(parseUsdToCents(text)).toBeNull();
  });

  it.each(["0", "0.00", "0.0", "000"])("rejects zero (%j)", (text) => {
    expect(parseUsdToCents(text)).toBeNull();
  });

  it("rejects amounts that are not a safe integer number of cents", () => {
    expect(parseUsdToCents("90071992547409.92")).toBeNull();
    expect(parseUsdToCents("90071992547410")).toBeNull();
    expect(parseUsdToCents("99999999999999999999")).toBeNull();
  });

  it("always returns an integer", () => {
    for (const text of ["0.07", "1.10", "19.99", "123.4", "4.35"]) {
      expect(Number.isInteger(parseUsdToCents(text))).toBe(true);
    }
    // Float arithmetic would give 434.99999999999994 or 1.1 * 100 = 110.00000000000001.
    expect(parseUsdToCents("4.35")).toBe(435);
    expect(parseUsdToCents("1.10")).toBe(110);
  });
});

describe("centsToUsdInput", () => {
  it.each([
    [1250, "12.50"],
    [1205, "12.05"],
    [700, "7.00"],
    [7, "0.07"],
    [0, "0.00"],
    [1_000_000, "10000.00"],
    [Number.MAX_SAFE_INTEGER, "90071992547409.91"],
  ])("formats %i cents as %j", (cents, text) => {
    expect(centsToUsdInput(cents)).toBe(text);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "returns an empty string for %d",
    (cents) => {
      expect(centsToUsdInput(cents)).toBe("");
    },
  );

  it("round-trips through parseUsdToCents", () => {
    for (const cents of [1, 7, 99, 100, 1205, 1250, 999_999, 1_000_000]) {
      expect(parseUsdToCents(centsToUsdInput(cents))).toBe(cents);
    }
  });
});
