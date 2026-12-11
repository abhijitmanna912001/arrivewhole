// Stripe webhook dispatch (docs/LLD-billing.md section 13). Verifies the
// signature through the adapter against the raw body, filters, de-duplicates
// and routes. Raw payloads are never stored or logged; only ids are logged.
//
// checkout.session.completed goes to the billing service (R5). The four invoice
// event types go to the invoices service (R7): the invoice is retrieved, mapped
// to our shipment by its subscription AND its customer (section 13 step 5),
// and checked against the reconciled row. An invoice that maps to no shipment
// of ours is acknowledged and not stored.
import * as stripeAdapter from "@/lib/stripe";
import { checkWebhookSecret, isStripeSdkError } from "@/lib/stripe-safety";
import {
  applyCheckoutCompleted,
  defaultBillingDeps,
  loadInvoiceEventContext,
  type BillingDeps,
  type InvoiceEventContext,
  type WebhookOutcome,
} from "./service.ts";
import { applyInvoiceEvent, type InvoiceEventInput, type InvoiceEventOutcome } from "../invoices/service.ts";
import type { InvoiceEventType } from "../invoices/invoice-checks.ts";
import { subscriptionIdOf, toRetrievedInvoice, toRetrievedLine } from "../invoices/snapshots.ts";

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
  retrieveInvoice: (id: string) => Promise<stripeAdapter.StripeInvoice>;
  listInvoiceLines: (id: string) => Promise<stripeAdapter.StripeInvoiceLineItem[]>;
  loadInvoiceEventContext: (shipmentId: string) => Promise<InvoiceEventContext | null>;
  applyInvoiceEvent: (input: InvoiceEventInput) => Promise<InvoiceEventOutcome>;
};

export function defaultWebhookDeps(): WebhookDeps {
  const billing = defaultBillingDeps();
  return {
    ...billing,
    verify: (raw, signature, secret) => stripeAdapter.verifyWebhookEvent(raw, signature, secret) as unknown as VerifiedEvent,
    retrieveInvoice: (id) => stripeAdapter.retrieveInvoice(id),
    listInvoiceLines: (id) => stripeAdapter.listInvoiceLines(id),
    loadInvoiceEventContext: (shipmentId) => loadInvoiceEventContext(shipmentId, billing),
    applyInvoiceEvent: (input) => applyInvoiceEvent(input),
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
    const retrieved = toRetrievedInvoice(invoice);
    // Finding C. A relevant payment event that cannot be applied yet must never be
    // acknowledged (sections 13.1, 20.1): 503, not recorded, so Stripe delivers it again.
    // Informational events never move money, so they are acknowledged and not stored;
    // close-period and collect read the invoice themselves.
    const isPayment = event.type === "invoice.paid" || event.type === "invoice.payment_failed";
    const notYet = (code: "INVOICE_NOT_RECONCILED" | "INVOICE_MISMATCH"): WebhookOutcome => {
      if (!isPayment) return RECEIVED;
      console.error(`Invoice event ${event.id} (${event.type}) for one of our customers is not applicable yet: ${code}.`);
      return { status: 503, body: { error: "The event cannot be applied yet.", code } };
    };
    const subscriptionId = subscriptionIdOf(invoice);
    const shipmentId = subscriptionId ? await deps.store.findShipmentIdBySubscription(subscriptionId) : null;
    if (!shipmentId) {
      // Unrelated, unless the invoice's customer is ours: the customer id is stored before any
      // subscription exists, so this also covers a subscription that Stripe created but whose
      // id is not stored yet (the mapping race).
      const ours = retrieved.customer ? await deps.store.findCustomerByStripeId(retrieved.customer) : null;
      return ours ? notYet("INVOICE_NOT_RECONCILED") : RECEIVED;
    }
    const context = await deps.loadInvoiceEventContext(shipmentId);
    // Our subscription, but the period (or customer) is not stored yet, or is invalid.
    if (!context) return notYet("INVOICE_NOT_RECONCILED");
    // Our subscription with another customer contradicts our records: an identity failure.
    if (retrieved.customer !== context.stripeCustomerId) return notYet("INVOICE_MISMATCH");
    const lines = (await deps.listInvoiceLines(objectId)).map(toRetrievedLine);
    return await deps.applyInvoiceEvent({
      event: { id: event.id, type: event.type as InvoiceEventType },
      shipmentId,
      shipmentStatus: context.shipmentStatus,
      localInvoice: context.localInvoice,
      expected: context.expected,
      retrieved: { invoice: retrieved, lines },
    });
  } catch (error) {
    // Section 13.3: any error rolls back and answers 500, so Stripe retries.
    console.error(`Stripe webhook ${event.id} (${event.type}) failed${isStripeSdkError(error) ? " on a Stripe call" : ""}.`);
    return { status: 500, body: { error: "Processing failed.", code: "PROCESSING_FAILED" } };
  }
}
