// Offline regression tests for the invoices service's own transaction
// (prismaInvoiceStore), run against an in-memory stand-in for Prisma. Every
// Stripe-shaped object is synthetic; none is evidence of a real invoice,
// payment or webhook.
//
// Defect covered: invoice.payment_failed can be delivered before
// invoice.finalized. The failure was applied to the Shipment (FAILED) but the
// reconciled Invoice row stayed `draft`, a pair the billing view rejects
// ("a FAILED shipment's invoice is not open").
import { beforeEach, describe, expect, it, vi } from "vitest";

type InvoiceRow = { stripeInvoiceId: string; status: string; hostedUrl: string | null; amountPaidCents: number | null; amountRemainingCents: number | null };
type ShipmentRow = { id: string; status: string };

const db = vi.hoisted(() => {
  const state = { events: new Set<string>(), invoices: [] as InvoiceRow[], shipments: [] as ShipmentRow[], failAfterRecord: false };

  // The subset of Prisma `where` this service uses: equality, { not }, { in }.
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([field, condition]) => {
      if (condition !== null && typeof condition === "object") {
        const c = condition as { not?: unknown; in?: unknown[] };
        if ("not" in c) return row[field] !== c.not;
        if (Array.isArray(c.in)) return c.in.includes(row[field]);
        throw new Error(`Unsupported where condition on ${field}.`);
      }
      return row[field] === condition;
    });
  const updateMany = (rows: Record<string, unknown>[]) => async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    const hit = rows.filter((row) => matches(row, args.where));
    for (const row of hit) Object.assign(row, args.data);
    return { count: hit.length };
  };

  const tx = {
    processedEvent: {
      createMany: async (args: { data: { stripeEventId: string }[]; skipDuplicates: boolean }) => {
        const id = args.data[0].stripeEventId;
        if (state.events.has(id)) return { count: 0 };
        state.events.add(id);
        return { count: 1 };
      },
    },
    invoice: { updateMany: (args: never) => updateMany(state.invoices)(args) },
    shipment: {
      updateMany: (args: never) => {
        if (state.failAfterRecord) throw new Error("synthetic failure inside the transaction");
        return updateMany(state.shipments)(args);
      },
    },
  };

  // One transaction: every write is undone when the callback throws.
  const prisma = {
    $transaction: async <T>(run: (client: typeof tx) => Promise<T>): Promise<T> => {
      const before = { events: new Set(state.events), invoices: state.invoices.map((r) => ({ ...r })), shipments: state.shipments.map((r) => ({ ...r })) };
      try {
        return await run(tx);
      } catch (error) {
        state.events = before.events;
        state.invoices = before.invoices;
        state.shipments = before.shipments;
        throw error;
      }
    },
  };
  return { state, prisma };
});

vi.mock("@/lib/db", () => ({ prisma: db.prisma }));

import { applyInvoiceEvent, type InvoiceEventInput } from "@/modules/invoices/service";
import type { InvoiceEventType, ShipmentStatus } from "@/modules/invoices/invoice-checks";

const SHIPMENT = "22222222-2222-4222-8222-222222222222";
const INVOICE = "in_synthetic_cycle";
const START = Date.parse("2026-12-12T09:30:00Z") / 1000;
const END = Date.parse("2027-01-12T09:30:00Z") / 1000;
const HOSTED = "https://invoice.stripe.example.test/i/synthetic";

const lines = [
  { id: "il_full", amount: 2000, currency: "usd", quantity: 5, priceId: "price_FULL", period: { start: START, end: END } },
  { id: "il_reduced", amount: 500, currency: "usd", quantity: 2, priceId: "price_REDUCED", period: { start: START, end: END } },
];
const stripeInvoice = (overrides: Record<string, unknown>) => ({
  id: INVOICE, customer: "cus_ours", subscriptionId: "sub_ours", billing_reason: "subscription_cycle", currency: "usd",
  subtotal: 2500, total: 2500, amount_due: 2500, automatically_finalizes_at: null, hosted_invoice_url: HOSTED, ...overrides,
});
const failedOpen = stripeInvoice({ status: "open", amount_paid: 0, amount_remaining: 2500, attempt_count: 1 });
const paid = stripeInvoice({ status: "paid", amount_paid: 2500, amount_remaining: 0, attempt_count: 2 });

const row = () => db.state.invoices[0];
const shipment = () => db.state.shipments[0];

/** Delivers one verified event the way the dispatcher does: local state is read first, then applied. */
function deliver(id: string, type: InvoiceEventType, retrieved: Record<string, unknown>) {
  const input: InvoiceEventInput = {
    event: { id, type },
    shipmentId: SHIPMENT,
    shipmentStatus: shipment().status as ShipmentStatus,
    localInvoice: { stripeInvoiceId: row().stripeInvoiceId, status: row().status, totalCents: 2500 },
    expected: { stripeCustomerId: "cus_ours", stripeSubscriptionId: "sub_ours", period: { start: START, end: END }, counts: { full: 5, reduced: 2 }, priceIds: { full: "price_FULL", reduced: "price_REDUCED" } },
    retrieved: { invoice: retrieved as never, lines },
  };
  return applyInvoiceEvent(input);
}

beforeEach(() => {
  db.state.events = new Set();
  // close-period created the row from the draft invoice; nothing has finalized it locally yet.
  db.state.invoices = [{ stripeInvoiceId: INVOICE, status: "draft", hostedUrl: null, amountPaidCents: 0, amountRemainingCents: 2500 }];
  db.state.shipments = [{ id: SHIPMENT, status: "INVOICED" }];
  db.state.failAfterRecord = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("prismaInvoiceStore: invoice.payment_failed before invoice.finalized", () => {
  it("a verified failure on a still-draft row moves the row to open together with FAILED", async () => {
    expect(await deliver("evt_failed", "invoice.payment_failed", failedOpen)).toEqual({ status: 200, body: { received: true } });
    expect(shipment().status).toBe("FAILED");
    // The billing view requires a FAILED shipment's invoice to be open.
    expect(row()).toMatchObject({ status: "open", amountPaidCents: 0, amountRemainingCents: 2500 });
    expect(db.state.events.has("evt_failed")).toBe(true);
  });

  it("the late invoice.finalized then changes nothing but the hosted URL", async () => {
    await deliver("evt_failed", "invoice.payment_failed", failedOpen);
    expect(await deliver("evt_finalized", "invoice.finalized", failedOpen)).toMatchObject({ status: 200 });
    expect(shipment().status).toBe("FAILED");
    expect(row()).toMatchObject({ status: "open", hostedUrl: HOSTED, amountPaidCents: 0, amountRemainingCents: 2500 });
  });

  it("FAILED then PAID for the same invoice still ends PAID and paid", async () => {
    await deliver("evt_failed", "invoice.payment_failed", failedOpen);
    expect(await deliver("evt_paid", "invoice.paid", paid)).toMatchObject({ status: 200 });
    expect(shipment().status).toBe("PAID");
    expect(row()).toMatchObject({ status: "paid", amountPaidCents: 2500, amountRemainingCents: 0 });
  });

  it("PAID never regresses: a failure applied after paid leaves the row paid", async () => {
    await deliver("evt_paid", "invoice.paid", paid);
    await deliver("evt_failed_late", "invoice.payment_failed", failedOpen);
    expect(shipment().status).toBe("PAID");
    expect(row()).toMatchObject({ status: "paid", amountPaidCents: 2500, amountRemainingCents: 0 });
    expect(db.state.events.has("evt_failed_late")).toBe(true);
  });

  it("a duplicate delivery of the failure is recorded once and changes nothing more", async () => {
    await deliver("evt_failed", "invoice.payment_failed", failedOpen);
    const after = { ...row() };
    await deliver("evt_failed", "invoice.payment_failed", failedOpen);
    expect(row()).toEqual(after);
    expect(db.state.events.size).toBe(1);
  });

  it("an error inside the transaction rolls back the row, the shipment and the event record", async () => {
    db.state.failAfterRecord = true;
    await expect(deliver("evt_failed", "invoice.payment_failed", failedOpen)).rejects.toThrow("synthetic failure");
    expect(row().status).toBe("draft");
    expect(shipment().status).toBe("INVOICED");
    expect(db.state.events.has("evt_failed")).toBe(false);
  });

  it("an early failure with no reconciled row is still refused and not recorded", async () => {
    const outcome = await applyInvoiceEvent({
      event: { id: "evt_early", type: "invoice.payment_failed" },
      shipmentId: SHIPMENT,
      shipmentStatus: "METERED",
      localInvoice: null,
      expected: { stripeCustomerId: "cus_ours", stripeSubscriptionId: "sub_ours", period: { start: START, end: END }, counts: { full: 5, reduced: 2 }, priceIds: { full: "price_FULL", reduced: "price_REDUCED" } },
      retrieved: { invoice: failedOpen as never, lines },
    });
    expect(outcome).toMatchObject({ status: 503, body: { code: "INVOICE_NOT_RECONCILED" } });
    expect(db.state.events.size).toBe(0);
    expect(row().status).toBe("draft");
  });
});
