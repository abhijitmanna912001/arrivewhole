// Synthetic invoice snapshots only. They exercise pure decisions; they are not
// evidence of real Stripe invoices or webhook events.
import { describe, expect, it } from "vitest";
import {
  checkInvoiceContent,
  checkPreCollection,
  decideCollect,
  decidePaymentEvent,
  forwardInvoiceStatus,
  selectCycleInvoice,
  type InvoiceExpectation,
  type LocalInvoiceRow,
  type RetrievedInvoice,
  type RetrievedLine,
  type ShipmentStatus,
} from "@/modules/invoices/invoice-checks";

const START = Date.parse("2026-12-01T00:00:00Z") / 1000;
const END = Date.parse("2027-01-01T00:00:00Z") / 1000;
const LATEST_FINALIZE = END + 3600 + 240;
const PRICES = { full: "price_syntheticfull", reduced: "price_syntheticreduced" };
const EXPECTED: InvoiceExpectation = {
  stripeCustomerId: "cus_synthetic1",
  stripeSubscriptionId: "sub_synthetic1",
  period: { start: START, end: END },
  counts: { full: 5, reduced: 2 },
  priceIds: PRICES,
};

function invoice(overrides: Partial<RetrievedInvoice> = {}): RetrievedInvoice {
  return {
    id: "in_synthetic1",
    customer: "cus_synthetic1",
    subscriptionId: "sub_synthetic1",
    billing_reason: "subscription_cycle",
    status: "draft",
    currency: "usd",
    subtotal: 2500,
    total: 2500,
    amount_due: 2500,
    amount_paid: 0,
    amount_remaining: 2500,
    attempt_count: 0,
    automatically_finalizes_at: END + 3600,
    hosted_invoice_url: "https://invoice.stripe.example.test/i/synthetic",
    ...overrides,
  };
}

function lines(overrides: Partial<{ full: Partial<RetrievedLine>; reduced: Partial<RetrievedLine> }> = {}): RetrievedLine[] {
  return [
    { id: "il_full", amount: 2000, currency: "usd", quantity: 5, priceId: PRICES.full, period: { start: START, end: END }, ...overrides.full },
    { id: "il_reduced", amount: 500, currency: "usd", quantity: 2, priceId: PRICES.reduced, period: { start: START, end: END }, ...overrides.reduced },
  ];
}

describe("checkInvoiceContent", () => {
  it("passes the demo invoice: 5 x 400 + 2 x 250 = 2500 cents", () => {
    expect(checkInvoiceContent(invoice(), lines(), EXPECTED)).toEqual([]);
  });

  it("passes at any status (content is immutable)", () => {
    for (const status of ["draft", "open", "paid"]) {
      expect(checkInvoiceContent(invoice({ status }), lines(), EXPECTED)).toEqual([]);
    }
  });

  it.each<[string, Partial<RetrievedInvoice>]>([
    ["another customer", { customer: "cus_other" }],
    ["another subscription", { subscriptionId: "sub_other" }],
    ["no subscription", { subscriptionId: null }],
    ["a non-USD currency", { currency: "eur" }],
    ["a different subtotal", { subtotal: 2400 }],
    ["a different total", { total: 2600 }],
    ["a fractional amount", { amount_paid: 0.5 }],
    ["a negative amount", { amount_remaining: -1 }],
  ])("refuses %s", (_name, overrides) => {
    expect(checkInvoiceContent(invoice(overrides), lines(), EXPECTED).length).toBeGreaterThan(0);
  });

  it("refuses wrong quantities and rates", () => {
    expect(checkInvoiceContent(invoice(), lines({ full: { quantity: 6, amount: 2400 } }), EXPECTED).length).toBeGreaterThan(0);
    expect(checkInvoiceContent(invoice(), lines({ reduced: { amount: 600 } }), EXPECTED).length).toBeGreaterThan(0);
  });

  it("refuses a metered line for another period", () => {
    expect(checkInvoiceContent(invoice(), lines({ full: { period: { start: START + 1, end: END } } }), EXPECTED)).toContain(
      "Line il_full is not for the stored billing period.",
    );
  });

  it("refuses an unexpected non-zero line, but ignores a zero line", () => {
    const extra: RetrievedLine = { id: "il_extra", amount: 100, currency: "usd", quantity: 1, priceId: null, period: { start: START, end: END } };
    expect(checkInvoiceContent(invoice({ subtotal: 2600, total: 2600 }), [...lines(), extra], EXPECTED).length).toBeGreaterThan(0);
    expect(checkInvoiceContent(invoice(), [...lines(), { ...extra, amount: 0 }], EXPECTED)).toEqual([]);
  });

  it("checks the invoice id and the row total once a row exists", () => {
    expect(checkInvoiceContent(invoice(), lines(), { ...EXPECTED, stripeInvoiceId: "in_other" })).toContain(
      "The invoice is not the reconciled invoice.",
    );
    expect(checkInvoiceContent(invoice(), lines(), { ...EXPECTED, stripeInvoiceId: "in_synthetic1", totalCents: 2400 }).length).toBeGreaterThan(0);
  });
});

describe("checkPreCollection", () => {
  it("close: only an unattempted draft that finalizes in time", () => {
    expect(checkPreCollection(invoice(), { mode: "CLOSE", latestFinalizeAt: LATEST_FINALIZE })).toEqual([]);
    expect(checkPreCollection(invoice({ status: "open" }), { mode: "CLOSE", latestFinalizeAt: LATEST_FINALIZE }).length).toBeGreaterThan(0);
  });

  it("collect: a draft, or an open invoice with no attempt", () => {
    expect(checkPreCollection(invoice(), { mode: "COLLECT", latestFinalizeAt: LATEST_FINALIZE })).toEqual([]);
    expect(
      checkPreCollection(invoice({ status: "open", automatically_finalizes_at: null }), { mode: "COLLECT", latestFinalizeAt: LATEST_FINALIZE }),
    ).toEqual([]);
  });

  it("refuses any payment attempt, and paid or void invoices", () => {
    expect(checkPreCollection(invoice({ status: "open", attempt_count: 1 }), { mode: "COLLECT", latestFinalizeAt: LATEST_FINALIZE }).length).toBeGreaterThan(0);
    expect(checkPreCollection(invoice({ status: "paid" }), { mode: "COLLECT", latestFinalizeAt: LATEST_FINALIZE }).length).toBeGreaterThan(0);
    expect(checkPreCollection(invoice({ status: "void" }), { mode: "CLOSE", latestFinalizeAt: LATEST_FINALIZE }).length).toBeGreaterThan(0);
  });

  it("refuses a draft that finalizes after the collect target - 60, or never", () => {
    expect(checkPreCollection(invoice({ automatically_finalizes_at: LATEST_FINALIZE }), { mode: "CLOSE", latestFinalizeAt: LATEST_FINALIZE })).toEqual([]);
    expect(
      checkPreCollection(invoice({ automatically_finalizes_at: LATEST_FINALIZE + 1 }), { mode: "CLOSE", latestFinalizeAt: LATEST_FINALIZE }).length,
    ).toBeGreaterThan(0);
    expect(checkPreCollection(invoice({ automatically_finalizes_at: null }), { mode: "CLOSE", latestFinalizeAt: LATEST_FINALIZE }).length).toBeGreaterThan(0);
  });
});

describe("selectCycleInvoice", () => {
  const cycle = { id: "in_cycle", status: "draft", billing_reason: "subscription_cycle", subscriptionId: "sub_synthetic1" };

  it("none, exactly one, or unexpected", () => {
    expect(selectCycleInvoice([], "sub_synthetic1")).toEqual({ kind: "NONE" });
    expect(selectCycleInvoice([cycle, { ...cycle }], "sub_synthetic1")).toEqual({ kind: "ONE", id: "in_cycle" });
    expect(selectCycleInvoice([cycle, { ...cycle, id: "in_cycle2" }], "sub_synthetic1")).toMatchObject({ kind: "UNEXPECTED" });
  });

  it("ignores void and settled other invoices, but not collectible ones", () => {
    const zeroCreate = { id: "in_create", status: "paid", billing_reason: "subscription_create", subscriptionId: "sub_synthetic1" };
    const voided = { ...cycle, id: "in_void", status: "void" };
    expect(selectCycleInvoice([cycle, zeroCreate, voided], "sub_synthetic1")).toEqual({ kind: "ONE", id: "in_cycle" });
    const manual = { id: "in_manual", status: "open", billing_reason: "manual", subscriptionId: null };
    expect(selectCycleInvoice([cycle, manual], "sub_synthetic1")).toMatchObject({ kind: "UNEXPECTED" });
    expect(selectCycleInvoice([{ ...cycle, subscriptionId: "sub_other" }], "sub_synthetic1")).toMatchObject({ kind: "UNEXPECTED" });
  });
});

describe("decideCollect", () => {
  const expected = { ...EXPECTED, stripeInvoiceId: "in_synthetic1", totalCents: 2500 };
  const decide = (inv: RetrievedInvoice, ls = lines()) => decideCollect({ invoice: inv, lines: ls, expected, latestFinalizeAt: LATEST_FINALIZE });

  it("may advance a reconciled, unattempted draft", () => {
    expect(decide(invoice())).toEqual({ kind: "MAY_ADVANCE" });
  });

  it("never advances after a payment attempt, on every repeated call", () => {
    for (let i = 0; i < 3; i += 1) {
      expect(decide(invoice({ status: "open", attempt_count: 1 }))).toEqual({ kind: "AWAITING_PAYMENT_WEBHOOK" });
    }
    expect(decide(invoice({ status: "paid", amount_paid: 2500, amount_remaining: 0, attempt_count: 1 }))).toEqual({ kind: "AWAITING_PAYMENT_WEBHOOK" });
  });

  it("refuses an invoice whose content changed", () => {
    expect(decide(invoice(), lines({ full: { quantity: 4, amount: 1600 } }))).toMatchObject({ kind: "INVOICE_MISMATCH" });
  });

  it("refuses a draft that would finalize too late", () => {
    expect(decide(invoice({ automatically_finalizes_at: LATEST_FINALIZE + 60 }))).toMatchObject({ kind: "INVOICE_MISMATCH" });
  });
});

describe("forwardInvoiceStatus", () => {
  it("moves forward only and never to paid without the verified paid event", () => {
    expect(forwardInvoiceStatus("draft", "open", { allowPaid: false })).toBe("open");
    expect(forwardInvoiceStatus("open", "draft", { allowPaid: false })).toBeNull();
    expect(forwardInvoiceStatus("open", "paid", { allowPaid: false })).toBeNull();
    expect(forwardInvoiceStatus("open", "paid", { allowPaid: true })).toBe("paid");
    expect(forwardInvoiceStatus("paid", "open", { allowPaid: true })).toBeNull();
    expect(forwardInvoiceStatus("open", "void", { allowPaid: false })).toBeNull();
    expect(forwardInvoiceStatus("draft", null, { allowPaid: false })).toBeNull();
  });
});

describe("decidePaymentEvent (section 13.1)", () => {
  const row: LocalInvoiceRow = { stripeInvoiceId: "in_synthetic1", status: "open", totalCents: 2500 };
  const paidInvoice = invoice({ status: "paid", amount_paid: 2500, amount_remaining: 0, attempt_count: 1, automatically_finalizes_at: null });
  const failedInvoice = invoice({ status: "open", attempt_count: 1, automatically_finalizes_at: null });

  function decide(opts: {
    type: "invoice.created" | "invoice.finalized" | "invoice.paid" | "invoice.payment_failed";
    inv: RetrievedInvoice;
    local?: LocalInvoiceRow | null;
    status?: ShipmentStatus;
    processed?: boolean;
    ls?: RetrievedLine[];
  }) {
    return decidePaymentEvent({
      event: { id: "evt_synthetic1", type: opts.type, signatureVerified: true },
      alreadyProcessed: opts.processed ?? false,
      shipmentStatus: opts.status ?? "INVOICED",
      localInvoice: opts.local === undefined ? row : opts.local,
      retrieved: { invoice: opts.inv, lines: opts.ls ?? lines() },
      expected: EXPECTED,
    });
  }

  it("a duplicate event changes nothing", () => {
    expect(decide({ type: "invoice.paid", inv: paidInvoice, processed: true })).toEqual({ kind: "DUPLICATE", httpStatus: 200 });
  });

  it("an early informational event is recorded and changes nothing", () => {
    expect(decide({ type: "invoice.created", inv: invoice(), local: null, status: "METERED" })).toMatchObject({ kind: "RECORD_ONLY", httpStatus: 200 });
  });

  it("a finalized event moves the row forward, but never to paid", () => {
    expect(decide({ type: "invoice.finalized", inv: failedInvoice, local: { ...row, status: "draft" } })).toMatchObject({
      kind: "RECORD_AND_UPDATE_INVOICE",
      status: "open",
    });
    expect(decide({ type: "invoice.finalized", inv: paidInvoice, local: { ...row, status: "open" } })).toMatchObject({
      kind: "RECORD_AND_UPDATE_INVOICE",
      status: null,
    });
  });

  it("an early payment event is not acknowledged, so Stripe redelivers it", () => {
    for (const type of ["invoice.paid", "invoice.payment_failed"] as const) {
      expect(decide({ type, inv: paidInvoice, local: null, status: "METERED" })).toMatchObject({
        kind: "NOT_ACKNOWLEDGED",
        httpStatus: 503,
        code: "INVOICE_NOT_RECONCILED",
      });
    }
  });

  it("a payment event for another invoice is not acknowledged", () => {
    expect(decide({ type: "invoice.paid", inv: { ...paidInvoice, id: "in_other" } })).toMatchObject({ httpStatus: 503, code: "INVOICE_MISMATCH" });
  });

  it("a payment event whose content does not reconcile is not acknowledged", () => {
    expect(decide({ type: "invoice.paid", inv: paidInvoice, ls: lines({ reduced: { quantity: 3, amount: 750 } }) })).toMatchObject({
      code: "INVOICE_MISMATCH",
    });
  });

  it("invalid paid amounts are not acknowledged", () => {
    expect(decide({ type: "invoice.paid", inv: { ...paidInvoice, amount_paid: 2400, amount_remaining: 100 } })).toMatchObject({ code: "INVOICE_MISMATCH" });
    expect(decide({ type: "invoice.paid", inv: { ...paidInvoice, status: "open" } })).toMatchObject({ code: "INVOICE_MISMATCH" });
  });

  it("a verified paid event with every check passing applies PAID from INVOICED or FAILED", () => {
    expect(decide({ type: "invoice.paid", inv: paidInvoice })).toEqual({
      kind: "APPLY_PAID",
      httpStatus: 200,
      invoice: { status: "paid", amountPaidCents: 2500, amountRemainingCents: 0 },
      shipmentFrom: ["INVOICED", "FAILED"],
    });
  });

  it("FAILED becomes PAID for the same invoice", () => {
    expect(decide({ type: "invoice.paid", inv: paidInvoice, status: "FAILED" })).toMatchObject({ kind: "APPLY_PAID" });
  });

  it("a verified failure on an open, attempted, unpaid invoice applies FAILED from INVOICED", () => {
    expect(decide({ type: "invoice.payment_failed", inv: failedInvoice })).toEqual({
      kind: "APPLY_FAILED",
      httpStatus: 200,
      invoice: { status: "open", amountPaidCents: 0, amountRemainingCents: 2500 },
      shipmentFrom: ["INVOICED"],
    });
  });

  it("a verified failure that arrives before invoice.finalized carries the row from draft to open", () => {
    expect(decide({ type: "invoice.payment_failed", inv: failedInvoice, local: { ...row, status: "draft" } })).toEqual({
      kind: "APPLY_FAILED",
      httpStatus: 200,
      invoice: { status: "open", amountPaidCents: 0, amountRemainingCents: 2500 },
      shipmentFrom: ["INVOICED"],
    });
    // Still only for an invoice Stripe reports open: a draft retrieved invoice is a mismatch.
    expect(decide({ type: "invoice.payment_failed", inv: { ...failedInvoice, status: "draft" }, local: { ...row, status: "draft" } })).toMatchObject({
      kind: "NOT_ACKNOWLEDGED",
      code: "INVOICE_MISMATCH",
    });
  });

  it("a failure event with wrong conditions is not acknowledged", () => {
    expect(decide({ type: "invoice.payment_failed", inv: { ...failedInvoice, attempt_count: 0 } })).toMatchObject({ code: "INVOICE_MISMATCH" });
  });

  it("PAID never regresses: a later failure event changes nothing", () => {
    expect(decide({ type: "invoice.payment_failed", inv: failedInvoice, status: "PAID", local: { ...row, status: "paid" } })).toMatchObject({
      kind: "RECORD_ONLY",
    });
    expect(decide({ type: "invoice.payment_failed", inv: paidInvoice })).toMatchObject({ kind: "RECORD_ONLY" });
    expect(decide({ type: "invoice.paid", inv: paidInvoice, status: "PAID", local: { ...row, status: "paid" } })).toMatchObject({ kind: "RECORD_ONLY" });
  });

  it("refuses unverified events and inconsistent local state", () => {
    expect(() =>
      decidePaymentEvent({
        event: { id: "evt_x", type: "invoice.paid", signatureVerified: false as unknown as true },
        alreadyProcessed: false,
        shipmentStatus: "INVOICED",
        localInvoice: row,
        retrieved: { invoice: paidInvoice, lines: lines() },
        expected: EXPECTED,
      }),
    ).toThrow();
    expect(() => decide({ type: "invoice.paid", inv: paidInvoice, status: "METERED" })).toThrow();
  });
});
