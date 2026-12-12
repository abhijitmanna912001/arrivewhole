import { describe, expect, it } from "vitest";
import {
  AMOUNT_UNAVAILABLE,
  cartonAmountCents,
  expectedSubtotalCents,
  formatAmount,
} from "@/lib/display-amounts";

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

const rates = { fullRateCents: 2500, reducedRateCents: 1000 };

describe("cartonAmountCents", () => {
  it("maps billable results to their approved rates", () => {
    expect(cartonAmountCents("FULL", rates)).toBe(2500);
    expect(cartonAmountCents("REDUCED", rates)).toBe(1000);
  });

  it("returns null for REVIEW and unavailable rates", () => {
    expect(cartonAmountCents("REVIEW", rates)).toBeNull();
    expect(cartonAmountCents("FULL", { ...rates, fullRateCents: null })).toBeNull();
    expect(
      cartonAmountCents("REDUCED", {
        ...rates,
        reducedRateCents: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toBeNull();
  });
});

describe("expectedSubtotalCents", () => {
  it("adds FULL and REDUCED amounts and excludes REVIEW", () => {
    expect(expectedSubtotalCents({ full: 3, reduced: 2, review: 9 }, rates)).toBe(9500);
  });

  it("returns null when a needed rate is unavailable", () => {
    expect(
      expectedSubtotalCents(
        { full: 0, reduced: 1, review: 0 },
        { fullRateCents: null, reducedRateCents: 1000 },
      ),
    ).toBeNull();
  });

  it("returns null for unsafe counts and arithmetic", () => {
    expect(expectedSubtotalCents({ full: 1.5, reduced: 0, review: 0 }, rates)).toBeNull();
    expect(
      expectedSubtotalCents(
        { full: Number.MAX_SAFE_INTEGER, reduced: 0, review: 0 },
        { fullRateCents: 2, reducedRateCents: 1 },
      ),
    ).toBeNull();
    expect(
      expectedSubtotalCents(
        { full: 1, reduced: 1, review: 0 },
        {
          fullRateCents: Number.MAX_SAFE_INTEGER,
          reducedRateCents: Number.MAX_SAFE_INTEGER,
        },
      ),
    ).toBeNull();
  });
});
