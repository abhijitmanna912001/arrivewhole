import { describe, expect, it } from "vitest";
import { AMOUNT_UNAVAILABLE, formatAmount } from "@/lib/display-amounts";

describe("formatAmount", () => {
  it.each([
    [1250, "$12.50"],
    [7, "$0.07"],
    [0, "$0.00"],
    [123456, "$1,234.56"],
    [-500, "-$5.00"],
    [1_000_000, "$10,000.00"],
  ])("formats %i cents as %s", (cents, text) => {
    expect(formatAmount(cents)).toBe(text);
  });

  it.each([
    ["a fraction", 12.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["a value above MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER + 1],
    ["null", null],
    ["undefined", undefined],
    ["a numeric string", "1250"],
    ["a bigint", BigInt(1250)],
    ["an object", { cents: 1250 }],
  ])("shows %s as unavailable without throwing", (_name, value) => {
    expect(() => formatAmount(value)).not.toThrow();
    expect(formatAmount(value)).toBe(AMOUNT_UNAVAILABLE);
  });
});
