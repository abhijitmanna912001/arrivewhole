import { describe, expect, it } from "vitest";
import { AgreementIdSchema, ApprovalBodySchema } from "./schemas.ts";

function body(overrides: Record<string, unknown> = {}) {
  return {
    customerName: "arrivewhole-test-buyer",
    currency: "USD",
    fullRateCents: 250,
    reducedRateCents: 175,
    shockLimitG: 8.5,
    tiltCounts: true,
    ...overrides,
  };
}

const accepts = (overrides: Record<string, unknown> = {}) =>
  ApprovalBodySchema.safeParse(body(overrides)).success;

describe("ApprovalBodySchema", () => {
  it("accepts a valid body, with or without clauses", () => {
    expect(accepts()).toBe(true);
    expect(
      accepts({
        clauses: {
          currency: "c",
          fullRateCents: "c",
          reducedRateCents: "c",
          shockLimitG: "c",
          tiltCounts: "c",
        },
      }),
    ).toBe(true);
    expect(accepts({ clauses: {} })).toBe(true);
  });

  it("trims the customer name", () => {
    const parsed = ApprovalBodySchema.parse(body({ customerName: "  Acme  " }));
    expect(parsed.customerName).toBe("Acme");
  });

  it("strips unknown keys instead of rejecting them", () => {
    const parsed = ApprovalBodySchema.parse(
      body({ status: "APPROVED", clauses: { extra: "x", currency: "c" } }),
    );
    expect(parsed).not.toHaveProperty("status");
    expect(parsed.clauses).toEqual({ currency: "c" });
  });

  describe("customerName", () => {
    it.each([
      ["empty", ""],
      ["only spaces", "    "],
      ["121 characters", "a".repeat(121)],
      ["not a string", 5],
    ])("rejects %s", (_label, value) => {
      expect(accepts({ customerName: value })).toBe(false);
    });

    it("accepts 1 and 120 characters", () => {
      expect(accepts({ customerName: "a" })).toBe(true);
      expect(accepts({ customerName: "a".repeat(120) })).toBe(true);
    });
  });

  describe("currency", () => {
    it("accepts USD", () => {
      expect(accepts({ currency: "USD" })).toBe(true);
    });

    it.each(["EUR", "GBP", "CAD", "usd", "Usd", "US", "USDD", "U1D", "", " USD", "US$", 840, null])(
      "rejects %j",
      (value) => {
        expect(accepts({ currency: value })).toBe(false);
      },
    );

    it("explains that only USD can be approved", () => {
      const result = ApprovalBodySchema.safeParse(body({ currency: "EUR" }));
      expect(result.success).toBe(false);
      expect(result.error?.issues).toHaveLength(1);
      expect(result.error?.issues[0].path).toEqual(["currency"]);
      expect(result.error?.issues[0].message).toBe(
        "Only USD agreements can be approved in this version.",
      );
    });

    it("says the currency is required when it is missing", () => {
      const result = ApprovalBodySchema.safeParse(body({ currency: undefined }));
      expect(result.error?.issues[0].message).toBe("Currency is required.");
    });
  });

  describe.each(["fullRateCents", "reducedRateCents"])("%s", (field) => {
    it.each([
      ["0", 0],
      ["negative", -1],
      ["1000001", 1_000_001],
      ["3.5 cents", 3.5],
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["a string", "250"],
      ["null", null],
    ])("rejects %s", (_label, value) => {
      expect(accepts({ [field]: value })).toBe(false);
    });

    it("accepts 1 and 1000000", () => {
      expect(accepts({ [field]: 1 })).toBe(true);
      expect(accepts({ [field]: 1_000_000 })).toBe(true);
    });
  });

  describe("shockLimitG", () => {
    it.each([
      ["0", 0],
      ["negative", -0.5],
      ["1000.01", 1000.01],
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["a string", "8.5"],
    ])("rejects %s", (_label, value) => {
      expect(accepts({ shockLimitG: value })).toBe(false);
    });

    it("accepts a small positive value and exactly 1000", () => {
      expect(accepts({ shockLimitG: 0.01 })).toBe(true);
      expect(accepts({ shockLimitG: 1000 })).toBe(true);
    });
  });

  it("requires tiltCounts to be a boolean", () => {
    expect(accepts({ tiltCounts: false })).toBe(true);
    expect(accepts({ tiltCounts: "true" })).toBe(false);
    expect(accepts({ tiltCounts: 1 })).toBe(false);
  });

  it("rejects clauses that are not strings", () => {
    expect(accepts({ clauses: { fullRateCents: 5 } })).toBe(false);
  });

  it("requires every term", () => {
    for (const field of [
      "customerName",
      "currency",
      "fullRateCents",
      "reducedRateCents",
      "shockLimitG",
      "tiltCounts",
    ]) {
      expect(accepts({ [field]: undefined })).toBe(false);
    }
  });
});

describe("AgreementIdSchema", () => {
  it("accepts a uuid", () => {
    expect(
      AgreementIdSchema.safeParse("3f2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a4b").success,
    ).toBe(true);
  });
  it("rejects anything else", () => {
    for (const value of ["", "123", "not-a-uuid", "3f2b8c1e4d5a4e6f8a7b9c0d1e2f3a4b"]) {
      expect(AgreementIdSchema.safeParse(value).success).toBe(false);
    }
  });
});
