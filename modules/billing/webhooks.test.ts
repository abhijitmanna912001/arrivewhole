// Offline dispatcher tests. Signature verification is replaced by a fake that
// accepts only the literal "valid" signature; every event is synthetic and is
// not evidence of a real Stripe webhook.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/stripe", () => ({}));

import { handleStripeWebhook, type WebhookDeps } from "@/modules/billing/webhooks";
import type { BillingStore, StripePort } from "@/modules/billing/service";
import type { InvoiceEventInput } from "@/modules/invoices/service";

const SECRET = ["whsec", "syntheticwebhooktest"].join("_");
const SHIPMENT = "22222222-2222-4222-8222-222222222222";

type Event = { id: string; type: string; livemode: boolean; data: { object: { id?: unknown } } };

function setup(opts: { event?: Partial<Event>; processed?: boolean; subscriptionShipment?: string | null; env?: Record<string, string | undefined>; failRetrieve?: boolean; invoiceCustomer?: string; contextNull?: boolean } = {}) {
  const event: Event = { id: "evt_synthetic", type: "checkout.session.completed", livemode: false, data: { object: { id: "cs_synthetic" } }, ...opts.event };
  const recorded: string[] = [];
  const applied: InvoiceEventInput[] = [];
  const sessionRetrieved: string[] = [];
  const store = {
    isEventProcessed: async () => opts.processed ?? false,
    // Only cus_ours is a local customer.
    findCustomerByStripeId: async (cus: string) => (cus === "cus_ours" ? { id: "c", paymentMethodSavedAt: new Date(), shipmentIds: [SHIPMENT] } : null),
    recordEventOnly: async (id: string) => {
      recorded.push(id);
      return true;
    },
    findShipmentIdBySubscription: async () => opts.subscriptionShipment ?? null,
  } as unknown as BillingStore;
  const stripe = {
    retrieveCheckoutSessionWithSetupIntent: async (id: string) => {
      if (opts.failRetrieve) throw { type: "StripeAPIError", statusCode: 500, message: "down" };
      sessionRetrieved.push(id);
      return { id, mode: "setup", status: "complete", customer: "cus_ours", metadata: { arrivewhole_shipment_id: SHIPMENT }, setup_intent: null };
    },
  } as unknown as StripePort;
  const deps: WebhookDeps = {
    store,
    stripe,
    now: () => new Date("2026-12-12T10:00:00Z"),
    env: opts.env ?? { STRIPE_WEBHOOK_SECRET: SECRET },
    verify: (_raw, signature) => {
      if (signature !== "valid") throw new Error("bad signature");
      return event;
    },
    retrieveInvoice: (async (id: string) => ({
      id, customer: opts.invoiceCustomer ?? "cus_ours", parent: { subscription_details: { subscription: "sub_synthetic" } },
      billing_reason: "subscription_cycle", status: "paid", currency: "usd", subtotal: 2500, total: 2500, amount_due: 2500,
      amount_paid: 2500, amount_remaining: 0, attempt_count: 1, automatically_finalizes_at: null, hosted_invoice_url: null,
    })) as unknown as WebhookDeps["retrieveInvoice"],
    listInvoiceLines: async () => [],
    loadInvoiceEventContext: async (shipmentId) => opts.contextNull ? null : ({
      shipmentId, shipmentStatus: "INVOICED", stripeCustomerId: "cus_ours",
      localInvoice: { stripeInvoiceId: "in_synthetic", status: "open", totalCents: 2500 },
      expected: { stripeCustomerId: "cus_ours", stripeSubscriptionId: "sub_synthetic", period: { start: 1, end: 2 }, counts: { full: 5, reduced: 2 }, priceIds: { full: "price_f", reduced: "price_r" } },
    }),
    applyInvoiceEvent: async (input) => {
      applied.push(input);
      return { status: 200, body: { received: true } };
    },
  };
  return { deps, recorded, sessionRetrieved, applied };
}

describe("handleStripeWebhook", () => {
  it("fails closed (500) without a whsec_ secret, before reading anything", async () => {
    for (const env of [{}, { STRIPE_WEBHOOK_SECRET: "not-a-secret" }]) {
      const { deps, sessionRetrieved } = setup({ env });
      expect(await handleStripeWebhook("{}", "valid", deps)).toMatchObject({ status: 500, body: { code: "WEBHOOK_NOT_CONFIGURED" } });
      expect(sessionRetrieved).toHaveLength(0);
    }
  });

  it("400 for a missing or invalid signature", async () => {
    expect(await handleStripeWebhook("{}", null, setup().deps)).toMatchObject({ status: 400, body: { code: "SIGNATURE_MISSING" } });
    expect(await handleStripeWebhook("{}", "tampered", setup().deps)).toMatchObject({ status: 400, body: { code: "SIGNATURE_INVALID" } });
  });

  it("acknowledges live-mode and unhandled event types without reading or storing", async () => {
    for (const event of [{ livemode: true }, { type: "customer.created" }]) {
      const { deps, recorded, sessionRetrieved } = setup({ event });
      expect(await handleStripeWebhook("{}", "valid", deps)).toEqual({ status: 200, body: { received: true } });
      expect([...recorded, ...sessionRetrieved]).toHaveLength(0);
    }
  });

  it("a duplicate event changes nothing", async () => {
    const { deps, sessionRetrieved } = setup({ processed: true });
    expect((await handleStripeWebhook("{}", "valid", deps)).status).toBe(200);
    expect(sessionRetrieved).toHaveLength(0);
  });

  it("routes checkout.session.completed to the billing service, which retrieves the session itself", async () => {
    const { deps, sessionRetrieved, recorded } = setup();
    expect((await handleStripeWebhook("{}", "valid", deps)).status).toBe(200);
    expect(sessionRetrieved).toEqual(["cs_synthetic"]);
    expect(recorded).toEqual(["evt_synthetic"]); // card already saved in this fake: record only
  });

  it("an invoice for another customer and no subscription of ours is unrelated: acknowledged, not stored", async () => {
    const { deps, recorded, applied } = setup({ event: { type: "invoice.paid", data: { object: { id: "in_synthetic" } } }, subscriptionShipment: null, invoiceCustomer: "cus_unrelated" });
    expect(await handleStripeWebhook("{}", "valid", deps)).toEqual({ status: 200, body: { received: true } });
    expect([...recorded, ...applied]).toHaveLength(0);
  });

  it("finding C, mapping race: our customer but a subscription not stored yet; payment events are not acknowledged", async () => {
    for (const type of ["invoice.paid", "invoice.payment_failed"]) {
      const { deps, recorded, applied } = setup({ event: { type, data: { object: { id: "in_synthetic" } } }, subscriptionShipment: null });
      expect(await handleStripeWebhook("{}", "valid", deps)).toMatchObject({ status: 503, body: { code: "INVOICE_NOT_RECONCILED" } });
      expect([...recorded, ...applied]).toHaveLength(0);
    }
  });

  it("finding C, mapping race: informational events for our customer are acknowledged and not stored", async () => {
    for (const type of ["invoice.created", "invoice.finalized"]) {
      const { deps, recorded, applied } = setup({ event: { type, data: { object: { id: "in_synthetic" } } }, subscriptionShipment: null });
      expect(await handleStripeWebhook("{}", "valid", deps)).toEqual({ status: 200, body: { received: true } });
      expect([...recorded, ...applied]).toHaveLength(0);
    }
  });

  it("finding C: our subscription but the period is not stored or invalid; payment events are not acknowledged", async () => {
    for (const type of ["invoice.paid", "invoice.payment_failed"]) {
      const { deps, recorded, applied } = setup({ event: { type, data: { object: { id: "in_synthetic" } } }, subscriptionShipment: SHIPMENT, contextNull: true });
      expect(await handleStripeWebhook("{}", "valid", deps)).toMatchObject({ status: 503, body: { code: "INVOICE_NOT_RECONCILED" } });
      expect([...recorded, ...applied]).toHaveLength(0);
    }
    const informational = setup({ event: { type: "invoice.finalized", data: { object: { id: "in_synthetic" } } }, subscriptionShipment: SHIPMENT, contextNull: true });
    expect((await handleStripeWebhook("{}", "valid", informational.deps)).status).toBe(200);
  });

  it("an invoice event for our shipment and customer goes to the invoices service with the retrieved invoice", async () => {
    const { deps, applied } = setup({ event: { type: "invoice.paid", data: { object: { id: "in_synthetic" } } }, subscriptionShipment: SHIPMENT });
    expect((await handleStripeWebhook("{}", "valid", deps)).status).toBe(200);
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({
      event: { id: "evt_synthetic", type: "invoice.paid" },
      shipmentId: SHIPMENT,
      retrieved: { invoice: { id: "in_synthetic", customer: "cus_ours", subscriptionId: "sub_synthetic", status: "paid" } },
    });
  });

  it("finding C: our subscription with another customer is an identity failure; a payment event is not acknowledged", async () => {
    const { deps, applied, recorded } = setup({ event: { type: "invoice.paid", data: { object: { id: "in_synthetic" } } }, subscriptionShipment: SHIPMENT, invoiceCustomer: "cus_other" });
    expect(await handleStripeWebhook("{}", "valid", deps)).toMatchObject({ status: 503, body: { code: "INVOICE_MISMATCH" } });
    expect([...applied, ...recorded]).toHaveLength(0);
    const informational = setup({ event: { type: "invoice.created", data: { object: { id: "in_synthetic" } } }, subscriptionShipment: SHIPMENT, invoiceCustomer: "cus_other" });
    expect(await handleStripeWebhook("{}", "valid", informational.deps)).toEqual({ status: 200, body: { received: true } });
    expect(informational.applied).toHaveLength(0);
  });

  it("a Stripe failure while processing answers 500 so Stripe retries", async () => {
    const { deps } = setup({ failRetrieve: true });
    expect(await handleStripeWebhook("{}", "valid", deps)).toMatchObject({ status: 500, body: { code: "PROCESSING_FAILED" } });
  });
});
