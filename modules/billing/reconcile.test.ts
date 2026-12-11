import { describe, expect, it } from "vitest";
import {
  assessCollection,
  compareUsage,
  expectedSubtotalCents,
  reconcileInvoiceLines,
  type ChargeSnapshot,
  type ExpectedInvoice,
  type InvoiceLineSnapshot,
  type InvoiceSnapshot,
} from "@/modules/billing/reconcile";

const rates = { fullRateCents: 400, reducedRateCents: 250 };

describe("expectedSubtotalCents", () => {
  it("is $25.00 for five FULL and two REDUCED cartons (REVIEW excluded)", () => {
    expect(expectedSubtotalCents({ full: 5, reduced: 2 }, rates)).toBe(2500);
  });

  it("is zero for zero billable cartons", () => {
    expect(expectedSubtotalCents({ full: 0, reduced: 0 }, rates)).toBe(0);
  });

  it("refuses fractional or negative inputs", () => {
    expect(() => expectedSubtotalCents({ full: 1.5, reduced: 0 }, rates)).toThrow();
    expect(() => expectedSubtotalCents({ full: 0, reduced: -1 }, rates)).toThrow();
  });
});

describe("compareUsage", () => {
  it("matches when Stripe equals local", () => {
    expect(compareUsage({ full: 5, reduced: 2 }, { full: 5, reduced: 2 }).state).toBe("MATCH");
  });

  it("is pending while Stripe is still aggregating", () => {
    expect(compareUsage({ full: 5, reduced: 2 }, { full: 3, reduced: 2 }).state).toBe("PENDING");
  });

  it("flags an overcount even if the other meter is behind", () => {
    expect(compareUsage({ full: 5, reduced: 2 }, { full: 6, reduced: 0 }).state).toBe("OVERCOUNT");
  });
});

const expected: ExpectedInvoice = {
  counts: { full: 5, reduced: 2 },
  rates,
  priceIds: { full: "price_full", reduced: "price_reduced" },
  currency: "usd",
};

const invoice: InvoiceSnapshot = {
  id: "in_1",
  status: "draft",
  currency: "usd",
  subtotal: 2500,
  total: 2500,
  amount_due: 2500,
  amount_paid: 0,
  amount_remaining: 2500,
  attempt_count: 0,
};

const lines: InvoiceLineSnapshot[] = [
  { id: "il_1", amount: 2000, currency: "usd", quantity: 5, priceId: "price_full" },
  { id: "il_2", amount: 500, currency: "usd", quantity: 2, priceId: "price_reduced" },
];

describe("reconcileInvoiceLines", () => {
  it("reconciles a $25.00 invoice with $20.00 and $5.00 lines", () => {
    expect(reconcileInvoiceLines(invoice, lines, expected)).toEqual([]);
  });

  it("flags a doubled FULL quantity", () => {
    const doubled = [{ ...lines[0], quantity: 10, amount: 4000 }, lines[1]];
    expect(reconcileInvoiceLines({ ...invoice, subtotal: 4500, total: 4500 }, doubled, expected).length).toBeGreaterThan(0);
  });

  it("flags an unexpected priced line and tax on the total", () => {
    const extra = [...lines, { id: "il_3", amount: 100, currency: "usd", quantity: 1, priceId: "price_other" }];
    expect(reconcileInvoiceLines(invoice, extra, expected)).toContainEqual(expect.stringContaining("Unexpected line"));
    expect(reconcileInvoiceLines({ ...invoice, total: 2700 }, lines, expected)).toContainEqual(
      expect.stringContaining("total"),
    );
  });

  it("ignores zero-amount lines from other items", () => {
    const zero = [...lines, { id: "il_0", amount: 0, currency: "usd", quantity: 0, priceId: null }];
    expect(reconcileInvoiceLines(invoice, zero, expected)).toEqual([]);
  });

  it("flags a wrong currency", () => {
    expect(reconcileInvoiceLines({ ...invoice, currency: "eur" }, lines, expected).length).toBeGreaterThan(0);
  });
});

const succeeded: ChargeSnapshot = {
  id: "ch_1",
  status: "succeeded",
  amount: 2500,
  amount_captured: 2500,
  currency: "usd",
  refunded: false,
};
const failedCharge: ChargeSnapshot = { ...succeeded, id: "ch_2", status: "failed", amount_captured: 0 };
const paidInvoice: InvoiceSnapshot = {
  ...invoice,
  status: "paid",
  amount_paid: 2500,
  amount_remaining: 0,
  attempt_count: 1,
};

describe("assessCollection (observational only)", () => {
  it("observes PAID only when invoice, payment record and charge all agree", () => {
    const result = assessCollection(paidInvoice, [{ status: "paid", amount_paid: 2500, currency: "usd" }], [succeeded], 2500);
    expect(result).toEqual({ outcome: "PAID", problems: [], authoritative: false });
  });

  it("never claims to be authoritative, whatever it observes", () => {
    // Application PAID / FAILED come only from a verified payment webhook.
    const observed = [
      assessCollection(paidInvoice, [{ status: "paid", amount_paid: 2500, currency: "usd" }], [succeeded], 2500),
      assessCollection({ ...invoice, status: "open", attempt_count: 1 }, [], [failedCharge], 2500),
      assessCollection(invoice, [], [], 2500),
      assessCollection({ ...invoice, status: "void" }, [], [], 2500),
    ];
    expect(observed.map((r) => r.outcome)).toEqual(["PAID", "FAILED", "PENDING", "UNCERTAIN"]);
    for (const result of observed) expect(result.authoritative).toBe(false);
  });

  it("is UNCERTAIN when a paid invoice has two successful charges", () => {
    const result = assessCollection(
      paidInvoice,
      [{ status: "paid", amount_paid: 2500, currency: "usd" }],
      [succeeded, { ...succeeded, id: "ch_3" }],
      2500,
    );
    expect(result.outcome).toBe("UNCERTAIN");
  });

  it("is UNCERTAIN when the paid amount differs from expected", () => {
    const result = assessCollection(
      { ...paidInvoice, amount_paid: 2000 },
      [{ status: "paid", amount_paid: 2000, currency: "usd" }],
      [{ ...succeeded, amount_captured: 2000 }],
      2500,
    );
    expect(result.outcome).toBe("UNCERTAIN");
  });

  it("is FAILED for an attempted open invoice with only a failed charge", () => {
    const result = assessCollection({ ...invoice, status: "open", attempt_count: 1 }, [], [failedCharge], 2500);
    expect(result).toEqual({ outcome: "FAILED", problems: [], authoritative: false });
  });

  it("is PENDING for a draft or an open invoice not yet attempted", () => {
    expect(assessCollection(invoice, [], [], 2500).outcome).toBe("PENDING");
    expect(assessCollection({ ...invoice, status: "open" }, [], [], 2500).outcome).toBe("PENDING");
  });

  it("is UNCERTAIN for void, uncollectible or unknown status", () => {
    expect(assessCollection({ ...invoice, status: "void" }, [], [], 2500).outcome).toBe("UNCERTAIN");
    expect(assessCollection({ ...invoice, status: null }, [], [], 2500).outcome).toBe("UNCERTAIN");
  });
});
