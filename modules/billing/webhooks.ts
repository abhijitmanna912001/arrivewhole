// Stripe webhook dispatch (docs/LLD-billing.md section 13). Verifies the
// signature through the adapter against the raw body, filters, de-duplicates
// and routes. Raw payloads are never stored or logged; only ids are logged.
//
// R5 applies checkout.session.completed. The four invoice event types are
// applied in R7. Until then an invoice event that maps to one of our shipments
// answers 503 and is not recorded, so it is never silently consumed (section
// 13.1); an invoice event that maps to no shipment is acknowledged and not
// stored, exactly as section 13 step 5 says for objects that are not ours.
import * as stripeAdapter from "@/lib/stripe";
import { checkWebhookSecret, isStripeSdkError } from "@/lib/stripe-safety";
import { applyCheckoutCompleted, defaultBillingDeps, type BillingDeps, type WebhookOutcome } from "./service.ts";

export const HANDLED_EVENT_TYPES = [
  "checkout.session.completed",
  "invoice.created",
  "invoice.finalized",
  "invoice.paid",
  "invoice.payment_failed",
] as const;

type VerifiedEvent = { id: string; type: string; livemode: boolean; data: { object: { id?: unknown } } };

export type WebhookDeps = BillingDeps & {
  verify: (rawBody: string, signature: string, secret: string) => VerifiedEvent;
  retrieveInvoice: (id: string) => Promise<{ id: string; parent?: { subscription_details?: { subscription?: string | { id: string } | null } | null } | null }>;
};

export function defaultWebhookDeps(): WebhookDeps {
  return {
    ...defaultBillingDeps(),
    verify: (raw, signature, secret) => stripeAdapter.verifyWebhookEvent(raw, signature, secret) as unknown as VerifiedEvent,
    retrieveInvoice: (id) => stripeAdapter.retrieveInvoice(id),
  };
}

const RECEIVED: WebhookOutcome = { status: 200, body: { received: true } };

export async function handleStripeWebhook(
  rawBody: string,
  signature: string | null,
  deps: WebhookDeps = defaultWebhookDeps(),
): Promise<WebhookOutcome | { status: 400; body: { error: string; code: string } }> {
  // 1. Configuration: fail closed so Stripe retries.
  const secret = deps.env.STRIPE_WEBHOOK_SECRET;
  if (!checkWebhookSecret(secret).ok) {
    console.error("Stripe webhook secret is missing or not a whsec_ value.");
    return { status: 500, body: { error: "Webhook not configured.", code: "WEBHOOK_NOT_CONFIGURED" } };
  }
  // 2. Verify first, against the raw body.
  if (!signature) return { status: 400, body: { error: "Missing Stripe-Signature header.", code: "SIGNATURE_MISSING" } };
  let event: VerifiedEvent;
  try {
    event = deps.verify(rawBody, signature, secret as string);
  } catch {
    return { status: 400, body: { error: "Invalid signature.", code: "SIGNATURE_INVALID" } };
  }
  // 3. Filter.
  if (event.livemode) return RECEIVED;
  if (!(HANDLED_EVENT_TYPES as readonly string[]).includes(event.type)) return RECEIVED;
  const objectId = typeof event.data?.object?.id === "string" ? event.data.object.id : null;
  if (!objectId) return RECEIVED;

  try {
    // Duplicate delivery: nothing changes.
    if (await deps.store.isEventProcessed(event.id)) return RECEIVED;

    // 4-5. Use the payload thinly: retrieve the object and map it to our records.
    if (event.type === "checkout.session.completed") {
      return await applyCheckoutCompleted({ id: event.id, sessionId: objectId }, deps);
    }

    const invoice = await deps.retrieveInvoice(objectId);
    const subscription = invoice.parent?.subscription_details?.subscription ?? null;
    const subscriptionId = typeof subscription === "string" ? subscription : (subscription?.id ?? null);
    const shipmentId = subscriptionId ? await deps.store.findShipmentIdBySubscription(subscriptionId) : null;
    if (!shipmentId) return RECEIVED; // not ours: nothing stored
    console.error(`Invoice event ${event.id} for shipment ${shipmentId} is not applied before R7; not acknowledged.`);
    return { status: 503, body: { error: "Invoice events are not applied yet.", code: "INVOICE_NOT_RECONCILED" } };
  } catch (error) {
    // Section 13.3: any error rolls back and answers 500, so Stripe retries.
    console.error(`Stripe webhook ${event.id} (${event.type}) failed${isStripeSdkError(error) ? " on a Stripe call" : ""}.`);
    return { status: 500, body: { error: "Processing failed.", code: "PROCESSING_FAILED" } };
  }
}
