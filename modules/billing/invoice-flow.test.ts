// Offline tests for close-period, collect and the invoices service. Every
// Stripe-shaped object is synthetic; none is evidence of a real invoice,
// payment or webhook.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/stripe", () => ({}));

import {
  closePeriod,
  collect,
  type BillingContext,
  type BillingDeps,
  type BillingStore,
  type NewInvoiceRow,
  type StripePort,
} from "@/modules/billing/service";
import { applyInvoiceEvent, type InvoiceEventInput, type InvoiceStore } from "@/modules/invoices/service";
import { DEMO_PRICES } from "@/modules/billing/demo-pricing";

const SHIPMENT = "22222222-2222-4222-8222-222222222222";
const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const START = Date.parse("2026-12-12T09:30:00Z") / 1000;
const END = Date.parse("2027-01-12T09:30:00Z") / 1000;
const CLOSE_TARGET = END + 60;
const COLLECT_TARGET = END + 3900;
const ENV = { BILLING_SIMULATED_TIME: "true" };
const stamp = new Date((START + 1) * 1000);

type Clock = { id: string; name: string | null; status: string; frozen_time: number };
type Inv = {
  id: string; customer: string; status: string; billing_reason: string; subscription: string; total: number; subtotal: number;
  amount_paid: number; amount_remaining: number; attempt_count: number; automatically_finalizes_at: number | null; hosted_invoice_url: string | null;
};
type World = {
  status: BillingContext["shipment"]["status"];
  invoiceRow: NonNullable<BillingContext["invoice"]> | null;
  clock: Clock;
  invoices: Inv[];
  lines: { full: number; reduced: number; extra?: number };
  totals: { FULL: number; REDUCED: number };
  customersOnClock: string[];
  storedInvoiceIdOverride?: string;
};

let w: World;
const calls: { method: string; args: unknown[] }[] = [];
const created: NewInvoiceRow[] = [];
const forwards: unknown[][] = [];

const sentRow = (i: number, meter: "FULL" | "REDUCED") => ({
  id: `44444444-4444-4444-8444-${String(i).padStart(12, "0")}`, ratedLineId: `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`, meter,
  sentAt: new Date("2026-12-12T10:00:00Z"), firstAttemptAt: new Date("2026-12-12T10:00:00Z"), meterTimestamp: stamp, error: null,
  updatedAt: new Date("2026-12-12T10:00:00Z"),
});

function context(): BillingContext {
  return {
    shipment: {
      id: SHIPMENT, status: w.status, createdAt: new Date("2026-12-12T09:30:15Z"), stripeSubscriptionId: "sub_ours",
      billingPeriodStart: new Date(START * 1000), billingPeriodEnd: new Date(END * 1000),
    },
    agreement: { currency: "USD", fullRateCents: 400, reducedRateCents: 250 },
    customer: {
      id: CUSTOMER, name: "Synthetic Retail Co", stripeCustomerId: "cus_ours", stripeTestClockId: "clock_ours",
      paymentMethodSavedAt: new Date("2026-12-12T09:50:00Z"), shipmentCount: 1,
    },
    rated: { full: 5, reduced: 2, review: 1 },
    outbox: [...[0, 1, 2, 3, 4].map((i) => sentRow(i, "FULL")), ...[5, 6].map((i) => sentRow(i, "REDUCED"))],
    invoice: w.invoiceRow,
  };
}

const store = {
  loadContext: async () => context(),
  createInvoiceRow: async (row: NewInvoiceRow) => {
    created.push(row);
    w.status = "INVOICED";
    return { stripeInvoiceId: w.storedInvoiceIdOverride ?? row.stripeInvoiceId };
  },
  updateInvoiceForward: async (...args: unknown[]) => {
    forwards.push(args);
  },
} as unknown as BillingStore;

const meter = (kind: "FULL" | "REDUCED") => ({
  id: `mtr_${kind}`, status: "active", event_name: DEMO_PRICES[kind].meterEventName, display_name: DEMO_PRICES[kind].meterDisplayName,
  default_aggregation: { formula: "sum" }, customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" }, value_settings: { event_payload_key: "value" },
});
const price = (kind: "FULL" | "REDUCED") => ({
  id: `price_${kind}`, active: true, currency: "usd", unit_amount: DEMO_PRICES[kind].unitAmountCents, type: "recurring", billing_scheme: "per_unit",
  lookup_key: DEMO_PRICES[kind].lookupKey, metadata: { app: "arrivewhole" }, product: DEMO_PRICES[kind].productId,
  recurring: { interval: "month", interval_count: 1, usage_type: "metered", meter: `mtr_${kind}` },
});
const stripeInvoice = (inv: Inv) => ({
  id: inv.id, customer: inv.customer, status: inv.status, billing_reason: inv.billing_reason, currency: "usd",
  subtotal: inv.subtotal, total: inv.total, amount_due: inv.total, amount_paid: inv.amount_paid, amount_remaining: inv.amount_remaining,
  attempt_count: inv.attempt_count, automatically_finalizes_at: inv.automatically_finalizes_at, hosted_invoice_url: inv.hosted_invoice_url,
  parent: { subscription_details: { subscription: inv.subscription } },
});
const line = (id: string, priceId: string | null, quantity: number, amount: number) => ({
  id, amount, currency: "usd", quantity, pricing: priceId ? { price_details: { price: priceId } } : null, period: { start: START, end: END },
});

const stripe = {
  listAllMeters: async () => [meter("FULL"), meter("REDUCED")],
  retrieveProductOrNull: async (id: string) => ({ id, name: id === DEMO_PRICES.FULL.productId ? DEMO_PRICES.FULL.productName : DEMO_PRICES.REDUCED.productName, active: true, metadata: { app: "arrivewhole" } }),
  listPricesByLookupKey: async (key: string) => [key === DEMO_PRICES.FULL.lookupKey ? price("FULL") : price("REDUCED")],
  listCustomersOnTestClock: async () => w.customersOnClock.map((id) => ({ id, metadata: { arrivewhole_customer_id: CUSTOMER } })),
  sumMeterUsage: async (p: { meterId: string }) => (p.meterId === "mtr_FULL" ? w.totals.FULL : w.totals.REDUCED),
  retrieveTestClock: async () => w.clock,
  advanceTestClock: async (...args: unknown[]) => {
    calls.push({ method: "advanceTestClock", args });
    return {};
  },
  listInvoicesForCustomer: async () => w.invoices.map(stripeInvoice),
  retrieveInvoice: async (id: string) => stripeInvoice(w.invoices.find((i) => i.id === id) as Inv),
  listInvoiceLines: async () => [
    line("il_full", "price_FULL", w.lines.full, w.lines.full * 400),
    line("il_reduced", "price_REDUCED", w.lines.reduced, w.lines.reduced * 250),
    ...(w.lines.extra ? [line("il_extra", null, 1, w.lines.extra)] : []),
  ],
} as unknown as StripePort;

const deps = (env: Record<string, string> = ENV): BillingDeps => ({ store, stripe, env, now: () => new Date("2026-12-12T11:00:00Z") });
const advances = () => calls.filter((c) => c.method === "advanceTestClock");
const draft = (overrides: Partial<Inv> = {}): Inv => ({
  id: "in_cycle", customer: "cus_ours", status: "draft", billing_reason: "subscription_cycle", subscription: "sub_ours", total: 2500, subtotal: 2500,
  amount_paid: 0, amount_remaining: 2500, attempt_count: 0, automatically_finalizes_at: END + 3600, hosted_invoice_url: null, ...overrides,
});

beforeEach(() => {
  calls.length = 0;
  created.length = 0;
  forwards.length = 0;
  w = {
    status: "METERED", invoiceRow: null, clock: { id: "clock_ours", name: `arrivewhole-${CUSTOMER}`, status: "ready", frozen_time: START },
    invoices: [], lines: { full: 5, reduced: 2 }, totals: { FULL: 5, REDUCED: 2 }, customersOnClock: ["cus_ours"],
  };
});

// ---------------------------------------------------------------------------
// close-period
// ---------------------------------------------------------------------------

describe("closePeriod", () => {
  it("needs METERED and simulated time", async () => {
    w.status = "RATED";
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ status: 409, code: "INVALID_STATE" });
    w.status = "METERED";
    expect(await closePeriod(SHIPMENT, deps({ BILLING_SIMULATED_TIME: "false" }))).toMatchObject({ code: "SIMULATED_TIME_REQUIRED" });
  });

  it("waits for usage (T < S) without advancing the clock", async () => {
    w.totals = { FULL: 4, REDUCED: 2 };
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ status: 202, body: { state: "WAITING_FOR_USAGE", retryAfterSeconds: 15 } });
    expect(advances()).toHaveLength(0);
  });

  it("an overcount needs review and never advances", async () => {
    w.totals = { FULL: 6, REDUCED: 2 };
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ code: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_OVERCOUNT" });
    expect(advances()).toHaveLength(0);
  });

  it("an ambiguous customer association stops before the clock", async () => {
    w.customersOnClock = ["cus_ours", "cus_extra"];
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ reason: "AMBIGUOUS_OBJECTS" });
    expect(advances()).toHaveLength(0);
  });

  it("advances a ready clock once, with aw-adv-close-<id>, to period end + 60", async () => {
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ status: 202, body: { state: "ADVANCING" } });
    expect(advances()[0].args).toEqual(["clock_ours", CLOSE_TARGET, { idempotencyKey: `aw-adv-close-${SHIPMENT}` }]);
  });

  it("waits while the clock is advancing, and stops on internal_failure or a foreign clock", async () => {
    w.clock.status = "advancing";
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ status: 202, body: { state: "ADVANCING" } });
    w.clock.status = "internal_failure";
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ reason: "CLOCK_FAILED" });
    w.clock = { ...w.clock, status: "ready", name: "arrivewhole-someone-else" };
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ reason: "CLOCK_REFUSED" });
    expect(advances()).toHaveLength(0);
  });

  it("at the target with no invoice yet: WAITING_FOR_INVOICE", async () => {
    w.clock.frozen_time = CLOSE_TARGET;
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ status: 202, body: { state: "WAITING_FOR_INVOICE" } });
  });

  it("two cycle invoices, or another collectible invoice: UNEXPECTED_INVOICE", async () => {
    w.clock.frozen_time = CLOSE_TARGET;
    w.invoices = [draft(), draft({ id: "in_cycle2" })];
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ reason: "UNEXPECTED_INVOICE" });
    w.invoices = [draft(), draft({ id: "in_manual", billing_reason: "manual", subscription: "" })];
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ reason: "UNEXPECTED_INVOICE" });
    expect(created).toHaveLength(0);
  });

  it("a reconciling draft creates exactly one Invoice row and answers INVOICE_RECONCILED", async () => {
    w.clock.frozen_time = CLOSE_TARGET;
    w.invoices = [draft()];
    const result = await closePeriod(SHIPMENT, deps());
    expect(result).toMatchObject({ ok: true, status: 200, body: { state: "INVOICE_RECONCILED", invoice: { stripeInvoiceId: "in_cycle", status: "draft", totalCents: 2500, amountPaidCents: 0, amountRemainingCents: 2500 } } });
    expect(created).toEqual([
      { shipmentId: SHIPMENT, stripeInvoiceId: "in_cycle", status: "draft", totalCents: 2500, amountRemainingCents: 2500, hostedUrl: null, reconciledAt: new Date("2026-12-12T11:00:00Z") },
    ]);
  });

  it("content or draft-time problems: INVOICE_MISMATCH, no row", async () => {
    w.clock.frozen_time = CLOSE_TARGET;
    w.invoices = [draft({ total: 2750, subtotal: 2750 })];
    w.lines = { full: 5, reduced: 2, extra: 250 };
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ reason: "INVOICE_MISMATCH" });
    w.invoices = [draft({ automatically_finalizes_at: COLLECT_TARGET })];
    w.lines = { full: 5, reduced: 2 };
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ reason: "INVOICE_MISMATCH" });
    expect(created).toHaveLength(0);
  });

  it("another request already stored a different invoice: UNEXPECTED_INVOICE", async () => {
    w.clock.frozen_time = CLOSE_TARGET;
    w.invoices = [draft()];
    w.storedInvoiceIdOverride = "in_other";
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ reason: "UNEXPECTED_INVOICE" });
  });

  it("a row that exists is re-checked against Stripe", async () => {
    w.status = "INVOICED";
    w.invoices = [draft()];
    w.invoiceRow = { stripeInvoiceId: "in_cycle", status: "draft", totalCents: 2500, amountPaidCents: 0, amountRemainingCents: 2500, hostedUrl: null, reconciledAt: new Date("2026-12-12T10:30:00Z") };
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ status: 200, body: { state: "INVOICE_RECONCILED" } });
    w.lines = { full: 4, reduced: 2 };
    expect(await closePeriod(SHIPMENT, deps())).toMatchObject({ reason: "INVOICE_MISMATCH" });
    expect(advances()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// collect
// ---------------------------------------------------------------------------

describe("collect", () => {
  beforeEach(() => {
    w.status = "INVOICED";
    w.clock.frozen_time = CLOSE_TARGET;
    w.invoiceRow = { stripeInvoiceId: "in_cycle", status: "draft", totalCents: 2500, amountPaidCents: 0, amountRemainingCents: 2500, hostedUrl: null, reconciledAt: new Date("2026-12-12T10:30:00Z") };
    w.invoices = [draft()];
  });

  it("PAID and FAILED answer the local status and do nothing", async () => {
    for (const status of ["PAID", "FAILED"] as const) {
      w.status = status;
      expect(await collect(SHIPMENT, deps())).toEqual({ ok: true, status: 200, body: { state: status } });
    }
    expect(advances()).toHaveLength(0);
  });

  it("needs a reconciled invoice", async () => {
    w.status = "METERED";
    w.invoiceRow = null;
    expect(await collect(SHIPMENT, deps())).toMatchObject({ status: 409, code: "INVALID_STATE" });
  });

  it("advances once, with aw-adv-collect-<id>, to period end + 3900", async () => {
    expect(await collect(SHIPMENT, deps())).toMatchObject({ status: 202, body: { state: "ADVANCING" } });
    expect(advances()[0].args).toEqual(["clock_ours", COLLECT_TARGET, { idempotencyKey: `aw-adv-collect-${SHIPMENT}` }]);
  });

  it("never advances after a payment attempt, on every repeated call", async () => {
    w.invoices = [draft({ status: "open", attempt_count: 1, automatically_finalizes_at: null })];
    for (let i = 0; i < 3; i += 1) {
      expect(await collect(SHIPMENT, deps())).toEqual({ ok: true, status: 200, body: { state: "AWAITING_PAYMENT_WEBHOOK" } });
    }
    expect(advances()).toHaveLength(0);
  });

  it("never sets PAID itself, even when Stripe already shows paid", async () => {
    w.invoices = [draft({ status: "paid", amount_paid: 2500, amount_remaining: 0, attempt_count: 1, automatically_finalizes_at: null })];
    expect(await collect(SHIPMENT, deps())).toMatchObject({ body: { state: "AWAITING_PAYMENT_WEBHOOK" } });
    expect(w.status).toBe("INVOICED");
    expect(forwards[0]).toEqual(["in_cycle", null, null]);
  });

  it("at the target: moves the row forward to open with the hosted URL", async () => {
    w.clock.frozen_time = COLLECT_TARGET;
    w.invoices = [draft({ status: "open", automatically_finalizes_at: null, hosted_invoice_url: "https://invoice.stripe.example.test/i/x" })];
    expect(await collect(SHIPMENT, deps())).toMatchObject({ body: { state: "AWAITING_PAYMENT_WEBHOOK" } });
    expect(forwards[0]).toEqual(["in_cycle", "open", "https://invoice.stripe.example.test/i/x"]);
    expect(advances()).toHaveLength(0);
  });

  it("an invoice that no longer reconciles: INVOICE_MISMATCH, no advance", async () => {
    w.lines = { full: 5, reduced: 3 };
    expect(await collect(SHIPMENT, deps())).toMatchObject({ reason: "INVOICE_MISMATCH" });
    expect(advances()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// invoices service (section 13.1)
// ---------------------------------------------------------------------------

describe("applyInvoiceEvent", () => {
  const retrievedInvoice = (overrides: Record<string, unknown> = {}) => ({
    id: "in_cycle", customer: "cus_ours", subscriptionId: "sub_ours", billing_reason: "subscription_cycle", status: "paid", currency: "usd",
    subtotal: 2500, total: 2500, amount_due: 2500, amount_paid: 2500, amount_remaining: 0, attempt_count: 1, automatically_finalizes_at: null,
    hosted_invoice_url: null, ...overrides,
  });
  const lines = [
    { id: "il_full", amount: 2000, currency: "usd", quantity: 5, priceId: "price_FULL", period: { start: START, end: END } },
    { id: "il_reduced", amount: 500, currency: "usd", quantity: 2, priceId: "price_REDUCED", period: { start: START, end: END } },
  ];
  const input = (overrides: Partial<InvoiceEventInput> = {}): InvoiceEventInput => ({
    event: { id: "evt_synthetic", type: "invoice.paid" },
    shipmentId: SHIPMENT,
    shipmentStatus: "INVOICED",
    localInvoice: { stripeInvoiceId: "in_cycle", status: "open", totalCents: 2500 },
    expected: { stripeCustomerId: "cus_ours", stripeSubscriptionId: "sub_ours", period: { start: START, end: END }, counts: { full: 5, reduced: 2 }, priceIds: { full: "price_FULL", reduced: "price_REDUCED" } },
    retrieved: { invoice: retrievedInvoice() as never, lines },
    ...overrides,
  });
  const fakeStore = () => {
    const applied: { kind: string }[] = [];
    const s: InvoiceStore = {
      applyInTransaction: async (_e, _s, _i, decision) => {
        applied.push(decision);
        return true;
      },
    };
    return { s, applied };
  };

  it("a verified paid event with every check passing applies PAID in one transaction", async () => {
    const { s, applied } = fakeStore();
    expect(await applyInvoiceEvent(input(), s)).toEqual({ status: 200, body: { received: true } });
    expect(applied).toMatchObject([{ kind: "APPLY_PAID", invoice: { amountPaidCents: 2500, amountRemainingCents: 0 } }]);
  });

  it("an early payment event (no reconciled row) is not recorded: 503 INVOICE_NOT_RECONCILED", async () => {
    const { s, applied } = fakeStore();
    expect(await applyInvoiceEvent(input({ localInvoice: null, shipmentStatus: "METERED" }), s)).toMatchObject({ status: 503, body: { code: "INVOICE_NOT_RECONCILED" } });
    expect(applied).toHaveLength(0);
  });

  it("a mismatching payment event is not recorded: 503 INVOICE_MISMATCH", async () => {
    const { s, applied } = fakeStore();
    expect(await applyInvoiceEvent(input({ retrieved: { invoice: retrievedInvoice({ amount_paid: 2400, amount_remaining: 100 }) as never, lines } }), s)).toMatchObject({
      status: 503,
      body: { code: "INVOICE_MISMATCH" },
    });
    expect(applied).toHaveLength(0);
  });

  it("a verified failure applies FAILED; a later paid event for the same invoice applies PAID", async () => {
    const { s, applied } = fakeStore();
    const failed = retrievedInvoice({ status: "open", amount_paid: 0, amount_remaining: 2500 });
    await applyInvoiceEvent(input({ event: { id: "evt_f", type: "invoice.payment_failed" }, retrieved: { invoice: failed as never, lines } }), s);
    await applyInvoiceEvent(input({ event: { id: "evt_p", type: "invoice.paid" }, shipmentStatus: "FAILED" }), s);
    expect(applied.map((d) => d.kind)).toEqual(["APPLY_FAILED", "APPLY_PAID"]);
  });

  it("a stale failure after PAID changes nothing (recorded only)", async () => {
    const { s, applied } = fakeStore();
    const failed = retrievedInvoice({ status: "open", amount_paid: 0, amount_remaining: 2500 });
    await applyInvoiceEvent(input({ event: { id: "evt_f2", type: "invoice.payment_failed" }, shipmentStatus: "PAID", localInvoice: { stripeInvoiceId: "in_cycle", status: "paid", totalCents: 2500 }, retrieved: { invoice: failed as never, lines } }), s);
    expect(applied.map((d) => d.kind)).toEqual(["RECORD_ONLY"]);
  });
});
