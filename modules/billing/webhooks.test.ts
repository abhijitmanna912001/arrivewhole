// Offline dispatcher tests. Signature verification is replaced by a fake that
// accepts only the literal "valid" signature; every event is synthetic and is
// not evidence of a real Stripe webhook.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/stripe", () => ({}));

import { handleStripeWebhook, type WebhookDeps } from "@/modules/billing/webhooks";
import type { BillingStore, StripePort } from "@/modules/billing/service";

const SECRET = ["whsec", "syntheticwebhooktest"].join("_");
const SHIPMENT = "22222222-2222-4222-8222-222222222222";

type Event = { id: string; type: string; livemode: boolean; data: { object: { id?: unknown } } };

function setup(opts: { event?: Partial<Event>; processed?: boolean; subscriptionShipment?: string | null; env?: Record<string, string | undefined>; failRetrieve?: boolean } = {}) {
  const event: Event = { id: "evt_synthetic", type: "checkout.session.completed", livemode: false, data: { object: { id: "cs_synthetic" } }, ...opts.event };
  const recorded: string[] = [];
  const sessionRetrieved: string[] = [];
  const store = {
    isEventProcessed: async () => opts.processed ?? false,
    findCustomerByStripeId: async () => ({ id: "c", paymentMethodSavedAt: new Date(), shipmentIds: [SHIPMENT] }),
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
    retrieveInvoice: async (id) => ({ id, parent: { subscription_details: { subscription: "sub_synthetic" } } }),
  };
  return { deps, recorded, sessionRetrieved };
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

  it("an invoice event for no shipment of ours is acknowledged and not stored", async () => {
    const { deps, recorded } = setup({ event: { type: "invoice.paid", data: { object: { id: "in_synthetic" } } }, subscriptionShipment: null });
    expect(await handleStripeWebhook("{}", "valid", deps)).toEqual({ status: 200, body: { received: true } });
    expect(recorded).toHaveLength(0);
  });

  it("before R7, an invoice event for our shipment is not acknowledged (503) and not recorded", async () => {
    const { deps, recorded } = setup({ event: { type: "invoice.paid", data: { object: { id: "in_synthetic" } } }, subscriptionShipment: SHIPMENT });
    expect(await handleStripeWebhook("{}", "valid", deps)).toMatchObject({ status: 503, body: { code: "INVOICE_NOT_RECONCILED" } });
    expect(recorded).toHaveLength(0);
  });

  it("a Stripe failure while processing answers 500 so Stripe retries", async () => {
    const { deps } = setup({ failRetrieve: true });
    expect(await handleStripeWebhook("{}", "valid", deps)).toMatchObject({ status: 500, body: { code: "PROCESSING_FAILED" } });
  });
});
