import { describe, expect, it } from "vitest";
import { buildBillingView, type BillingViewInput } from "@/modules/billing/billing-view";
import type { OutboxRow } from "@/modules/billing/outbox-state";

const NOW = new Date("2026-12-12T12:00:00Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const START = new Date("2026-12-01T00:00:00Z");
const END = new Date("2027-01-01T00:00:00Z");
const STAMP = new Date("2026-12-01T00:00:01Z");
const TOKEN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const pending = (meter: "FULL" | "REDUCED"): OutboxRow => ({
  meter, sentAt: null, firstAttemptAt: null, meterTimestamp: null, error: null, updatedAt: ago(7200),
});
const sent = (meter: "FULL" | "REDUCED"): OutboxRow => ({
  meter, sentAt: ago(3000), firstAttemptAt: ago(3000), meterTimestamp: STAMP, error: null, updatedAt: ago(3000),
});
const uncertain = (meter: "FULL" | "REDUCED", firstAttemptSecondsAgo = 3000): OutboxRow => ({
  meter, sentAt: null, firstAttemptAt: ago(firstAttemptSecondsAgo), meterTimestamp: STAMP, error: "UNCERTAIN: timeout", updatedAt: ago(3000),
});
const repeat = <T>(n: number, f: () => T) => Array.from({ length: n }, f);

// The demo shipment: 5 FULL, 2 REDUCED, 1 REVIEW.
const demoRows = (row: (m: "FULL" | "REDUCED") => OutboxRow) => [...repeat(5, () => row("FULL")), ...repeat(2, () => row("REDUCED"))];

function input(overrides: Partial<BillingViewInput> = {}): BillingViewInput {
  return {
    shipment: { id: "22222222-2222-4222-8222-222222222222", status: "RATED", stripeSubscriptionId: null, billingPeriodStart: null, billingPeriodEnd: null },
    agreement: { currency: "USD", fullRateCents: 400, reducedRateCents: 250 },
    rated: { full: 5, reduced: 2, review: 1 },
    outbox: demoRows(pending),
    customer: { paymentMethodSavedAt: null, shipmentCount: 1 },
    invoice: null,
    simulatedTime: true,
    now: NOW,
    ...overrides,
  };
}

const subscribed = {
  id: "22222222-2222-4222-8222-222222222222",
  stripeSubscriptionId: "sub_synthetic1",
  billingPeriodStart: START,
  billingPeriodEnd: END,
};
const saved = { paymentMethodSavedAt: ago(3600), shipmentCount: 1 };
const invoiceRow = (status: string, paid: number | null = 0, remaining: number | null = 2500) => ({
  status, totalCents: 2500, amountPaidCents: paid, amountRemainingCents: remaining, hostedUrl: "https://invoice.stripe.example.test/i/x", reconciledAt: ago(600),
});

describe("buildBillingView: the demo path through every agreed nextAction", () => {
  it("SAVE_CARD: rated, billable, no card", () => {
    const v = buildBillingView(input());
    expect(v).toMatchObject({
      billable: true,
      counts: { full: 5, reduced: 2, review: 1 },
      expectedSubtotalCents: 2500,
      pricing: { currency: "USD", ok: true, problems: [] },
      card: { saved: false, savedAt: null },
      usage: { total: 7, sent: 0, pending: 7, unresolved: 0, stale: 0 },
      period: null,
      invoice: null,
      reviewRequired: null,
      nextAction: "SAVE_CARD",
    });
  });

  it("SEND_USAGE: card saved, rows pending (no subscription yet)", () => {
    const v = buildBillingView(input({ customer: saved }));
    expect(v.card).toEqual({ saved: true, savedAt: ago(3600).toISOString() });
    expect(v.nextAction).toBe("SEND_USAGE");
  });

  it("RECONCILE_USAGE: nothing pending, unresolved rows left", () => {
    const outbox = [...repeat(4, () => sent("FULL")), uncertain("FULL"), ...repeat(2, () => sent("REDUCED"))];
    const v = buildBillingView(input({ customer: saved, shipment: { ...subscribed, status: "RATED" }, outbox }));
    expect(v.usage).toEqual({ total: 7, sent: 6, pending: 0, unresolved: 1, stale: 0 });
    expect(v.nextAction).toBe("RECONCILE_USAGE");
  });

  it("SEND_USAGE: everything sent but still RATED (send-usage moves it to METERED)", () => {
    const v = buildBillingView(input({ customer: saved, shipment: { ...subscribed, status: "RATED" }, outbox: demoRows(sent) }));
    expect(v.nextAction).toBe("SEND_USAGE");
  });

  it("CLOSE_PERIOD: METERED with the period stored", () => {
    const v = buildBillingView(input({ customer: saved, shipment: { ...subscribed, status: "METERED" }, outbox: demoRows(sent) }));
    expect(v.period).toEqual({ start: START.toISOString(), end: END.toISOString() });
    expect(v.nextAction).toBe("CLOSE_PERIOD");
  });

  it("COLLECT: INVOICED with a reconciled draft invoice", () => {
    const v = buildBillingView(
      input({ customer: saved, shipment: { ...subscribed, status: "INVOICED" }, outbox: demoRows(sent), invoice: invoiceRow("draft") }),
    );
    expect(v.invoice).toMatchObject({ status: "draft", totalCents: 2500, reconciledAt: ago(600).toISOString() });
    expect(v.nextAction).toBe("COLLECT");
  });

  it("WAIT_FOR_PAYMENT_WEBHOOK: payment pending on an open invoice", () => {
    const v = buildBillingView(
      input({ customer: saved, shipment: { ...subscribed, status: "INVOICED" }, outbox: demoRows(sent), invoice: invoiceRow("open") }),
    );
    expect(v.nextAction).toBe("WAIT_FOR_PAYMENT_WEBHOOK");
  });

  it("NONE: verified PAID", () => {
    const v = buildBillingView(
      input({ customer: saved, shipment: { ...subscribed, status: "PAID" }, outbox: demoRows(sent), invoice: invoiceRow("paid", 2500, 0) }),
    );
    expect(v).toMatchObject({ status: "PAID", invoice: { amountPaidCents: 2500, amountRemainingCents: 0 }, nextAction: "NONE" });
  });

  it("NONE: verified FAILED", () => {
    const v = buildBillingView(
      input({ customer: saved, shipment: { ...subscribed, status: "FAILED" }, outbox: demoRows(sent), invoice: invoiceRow("open") }),
    );
    expect(v).toMatchObject({ status: "FAILED", nextAction: "NONE" });
  });

  it("REVIEW_REQUIRED: stale submissions", () => {
    const outbox = [...repeat(4, () => sent("FULL")), uncertain("FULL", 23 * 3600), ...repeat(2, () => sent("REDUCED"))];
    const v = buildBillingView(input({ customer: saved, shipment: { ...subscribed, status: "RATED" }, outbox }));
    expect(v).toMatchObject({ usage: { stale: 1 }, reviewRequired: { reason: "STALE_SUBMISSIONS" }, nextAction: "REVIEW_REQUIRED" });
  });

  it("REVIEW_REQUIRED: the subscription window expired before a subscription was stored", () => {
    const v = buildBillingView(input({ customer: { paymentMethodSavedAt: ago(23 * 3600), shipmentCount: 1 } }));
    expect(v).toMatchObject({ reviewRequired: { reason: "SUBSCRIPTION_WINDOW_EXPIRED" }, nextAction: "REVIEW_REQUIRED" });
    const fresh = buildBillingView(input({ customer: { paymentMethodSavedAt: ago(23 * 3600 - 1), shipmentCount: 1 } }));
    expect(fresh.nextAction).toBe("SEND_USAGE");
  });

  it("REVIEW_REQUIRED: the customer has several shipments (takes precedence)", () => {
    const v = buildBillingView(input({ customer: { paymentMethodSavedAt: ago(23 * 3600), shipmentCount: 2 } }));
    expect(v).toMatchObject({ reviewRequired: { reason: "CUSTOMER_HAS_SEVERAL_SHIPMENTS" }, nextAction: "REVIEW_REQUIRED" });
  });
});

describe("buildBillingView: non-billable and blocked shipments offer no Stripe action", () => {
  it("an all-REVIEW shipment stays non-billable with NONE", () => {
    const v = buildBillingView(input({ rated: { full: 0, reduced: 0, review: 8 }, outbox: [] }));
    expect(v).toMatchObject({ billable: false, expectedSubtotalCents: 0, nextAction: "NONE", reviewRequired: null });
  });

  it("a zero-billable shipment with several shipments on the customer is still NONE", () => {
    expect(buildBillingView(input({ rated: { full: 0, reduced: 0, review: 0 }, outbox: [], customer: { paymentMethodSavedAt: null, shipmentCount: 2 } })).nextAction).toBe("NONE");
  });

  it("missing or invalid pricing: NONE with the problems shown", () => {
    for (const agreement of [
      { currency: "EUR", fullRateCents: 400, reducedRateCents: 250 },
      { currency: "USD", fullRateCents: 500, reducedRateCents: 250 },
      { currency: null, fullRateCents: null, reducedRateCents: null },
    ]) {
      const v = buildBillingView(input({ agreement }));
      expect(v.pricing.ok).toBe(false);
      expect(v.pricing.problems.length).toBeGreaterThan(0);
      expect(v.nextAction).toBe("NONE");
    }
  });

  it("simulated time off: NONE", () => {
    expect(buildBillingView(input({ simulatedTime: false })).nextAction).toBe("NONE");
  });

  it("DRAFT and APPROVED shipments: NONE", () => {
    for (const status of ["DRAFT", "APPROVED"] as const) {
      expect(buildBillingView(input({ shipment: { ...input().shipment, status }, rated: { full: 0, reduced: 0, review: 0 }, outbox: [] })).nextAction).toBe("NONE");
    }
  });

  it("an active SENDING claim counts as unresolved", () => {
    const claim: OutboxRow = { ...uncertain("FULL"), error: `SENDING: ${TOKEN}`, updatedAt: ago(10) };
    const v = buildBillingView(input({ customer: saved, shipment: { ...subscribed, status: "RATED" }, outbox: [...repeat(4, () => sent("FULL")), claim, ...repeat(2, () => sent("REDUCED"))] }));
    expect(v.usage.unresolved).toBe(1);
    expect(v.nextAction).toBe("RECONCILE_USAGE");
  });
});

describe("buildBillingView: inconsistent state fails closed", () => {
  const cases: [string, Partial<BillingViewInput>][] = [
    ["Outbox rows not matching rated lines", { outbox: [pending("FULL")] }],
    ["an Outbox row in an undefined state", { outbox: [...demoRows(pending).slice(1), { ...pending("FULL"), error: "BOOM: x" }] }],
    ["METERED with rows still pending", { customer: saved, shipment: { ...subscribed, status: "METERED" } }],
    ["METERED without a stored period", { customer: saved, shipment: { ...subscribed, status: "METERED", billingPeriodStart: null, billingPeriodEnd: null }, outbox: demoRows(sent) }],
    ["only one period bound", { customer: saved, shipment: { ...subscribed, status: "RATED", billingPeriodEnd: null } }],
    ["a reversed period", { customer: saved, shipment: { ...subscribed, status: "RATED", billingPeriodStart: END, billingPeriodEnd: START } }],
    ["a period without a subscription", { customer: saved, shipment: { ...subscribed, stripeSubscriptionId: null, status: "RATED" } }],
    ["a subscription without a saved card", { shipment: { ...subscribed, status: "RATED" } }],
    ["INVOICED without an Invoice row", { customer: saved, shipment: { ...subscribed, status: "INVOICED" }, outbox: demoRows(sent) }],
    ["an Invoice row before INVOICED", { customer: saved, shipment: { ...subscribed, status: "METERED" }, outbox: demoRows(sent), invoice: invoiceRow("draft") }],
    ["PAID with an unpaid invoice", { customer: saved, shipment: { ...subscribed, status: "PAID" }, outbox: demoRows(sent), invoice: invoiceRow("open") }],
    ["a paid invoice on an INVOICED shipment", { customer: saved, shipment: { ...subscribed, status: "INVOICED" }, outbox: demoRows(sent), invoice: invoiceRow("paid", 2500, 0) }],
    ["an unexpected invoice status", { customer: saved, shipment: { ...subscribed, status: "INVOICED" }, outbox: demoRows(sent), invoice: invoiceRow("void") }],
    ["negative counts", { rated: { full: -1, reduced: 2, review: 1 } }],
    ["a customer with no shipment", { customer: { paymentMethodSavedAt: null, shipmentCount: 0 } }],
    ["DRAFT with rated lines", { shipment: { ...input().shipment, status: "DRAFT" } }],
  ];
  for (const [name, overrides] of cases) {
    it(name, () => {
      expect(() => buildBillingView(input(overrides))).toThrow();
    });
  }
});
