// The only file that imports the "stripe" package (AGENTS.md: Stripe is called
// from one adapter file only). Every Stripe API call in this repository goes
// through a named function below. Callers pass plain values and get Stripe
// objects back; they never hold the client or the key.
//
// Sandbox only: the client refuses any key that is not sk_test_ or rk_test_.
// It is created on first use, not at import time, so tests, `next build` and
// the webhook receiver (which only verifies signatures) need no secret key.
//
// Relative imports with .ts extensions so Node can run scripts that import
// this file directly with its built-in type stripping.
import Stripe from "stripe";
import { checkTestModeSecretKey, checkWebhookSecret } from "./stripe-safety.ts";

export type StripeMeter = Stripe.Billing.Meter;
export type StripeMeterEvent = Stripe.Billing.MeterEvent;
export type StripeProduct = Stripe.Product;
export type StripePrice = Stripe.Price;
export type StripeTestClock = Stripe.TestHelpers.TestClock;
export type StripeCustomer = Stripe.Customer;
export type StripeCheckoutSession = Stripe.Checkout.Session;
export type StripeSubscription = Stripe.Subscription;
export type StripeInvoice = Stripe.Invoice;
export type StripeInvoiceLineItem = Stripe.InvoiceLineItem;
export type StripeInvoicePayment = Stripe.InvoicePayment;
export type StripeInvoiceItem = Stripe.InvoiceItem;
export type StripeCharge = Stripe.Charge;
export type StripeEvent = Stripe.Event;

/** The API version this SDK release is pinned to (sent on every request). */
export const STRIPE_API_VERSION: string = Stripe.API_VERSION;

/**
 * Stripe's own HTTP retries for network errors, 409, 429 and 5xx. Bounded.
 * They reuse the caller's idempotency key, so they never create twice. Any
 * error that survives them, 429 included, is classified UNCERTAIN by
 * lib/stripe-safety.ts and is never retried automatically with a new key.
 */
const MAX_NETWORK_RETRIES = 2;
const REQUEST_TIMEOUT_MS = 20_000;

/** Every create call carries an idempotency key chosen by the caller. */
export type CreateOptions = { idempotencyKey: string };

let client: Stripe | undefined;

function getClient(): Stripe {
  if (client) return client;
  const key = process.env.STRIPE_SECRET_KEY;
  const check = checkTestModeSecretKey(key);
  if (!check.ok) throw new Error(check.reason);
  client = new Stripe((key as string).trim(), {
    maxNetworkRetries: MAX_NETWORK_RETRIES,
    timeout: REQUEST_TIMEOUT_MS,
    appInfo: { name: "arrivewhole" },
  });
  return client;
}

function requestOptions(options: CreateOptions): Stripe.RequestOptions {
  if (options.idempotencyKey.length === 0 || options.idempotencyKey.length > 255) {
    throw new Error("Idempotency keys must be 1 to 255 characters.");
  }
  return { idempotencyKey: options.idempotencyKey };
}

async function collect<T>(list: AsyncIterable<T>, max = 1000): Promise<T[]> {
  const out: T[] = [];
  for await (const item of list) {
    out.push(item);
    if (out.length >= max) {
      throw new Error(`Listing stopped at ${max} items; refusing to guess about the rest.`);
    }
  }
  return out;
}

function isResourceMissing(error: unknown): boolean {
  const e = error as { statusCode?: unknown; code?: unknown };
  return e?.statusCode === 404 || e?.code === "resource_missing";
}

// ---------------------------------------------------------------------------
// Meters, products, prices (sandbox setup)
// ---------------------------------------------------------------------------

/** All meters on the account, active and inactive (meters are account-wide). */
export async function listAllMeters(): Promise<StripeMeter[]> {
  const stripe = getClient();
  const active = await collect(stripe.billing.meters.list({ status: "active", limit: 100 }));
  const inactive = await collect(stripe.billing.meters.list({ status: "inactive", limit: 100 }));
  return [...active, ...inactive];
}

export async function createSumMeter(
  params: { displayName: string; eventName: string },
  options: CreateOptions,
): Promise<StripeMeter> {
  return getClient().billing.meters.create(
    {
      display_name: params.displayName,
      event_name: params.eventName,
      default_aggregation: { formula: "sum" },
      customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" },
      value_settings: { event_payload_key: "value" },
    },
    requestOptions(options),
  );
}

export async function retrieveProductOrNull(id: string): Promise<StripeProduct | null> {
  try {
    return await getClient().products.retrieve(id);
  } catch (error) {
    if (isResourceMissing(error)) return null;
    throw error;
  }
}

export async function createProduct(
  params: { id: string; name: string; metadata: Record<string, string> },
  options: CreateOptions,
): Promise<StripeProduct> {
  return getClient().products.create(
    { id: params.id, name: params.name, metadata: params.metadata },
    requestOptions(options),
  );
}

/** A lookup key belongs to at most one price; this returns what Stripe lists for it. */
export async function listPricesByLookupKey(lookupKey: string): Promise<StripePrice[]> {
  const page = await getClient().prices.list({ lookup_keys: [lookupKey], limit: 10 });
  return page.data;
}

export async function createMeteredMonthlyPrice(
  params: {
    productId: string;
    meterId: string;
    unitAmountCents: number;
    currency: string;
    lookupKey: string;
    nickname: string;
    metadata: Record<string, string>;
  },
  options: CreateOptions,
): Promise<StripePrice> {
  return getClient().prices.create(
    {
      product: params.productId,
      currency: params.currency,
      unit_amount: params.unitAmountCents,
      billing_scheme: "per_unit",
      recurring: { interval: "month", usage_type: "metered", meter: params.meterId },
      lookup_key: params.lookupKey,
      // Never take a lookup key away from another price.
      transfer_lookup_key: false,
      nickname: params.nickname,
      metadata: params.metadata,
    },
    requestOptions(options),
  );
}

// ---------------------------------------------------------------------------
// Test clocks and customers
// ---------------------------------------------------------------------------

export async function createTestClock(
  params: { frozenTime: number; name: string },
  options: CreateOptions,
): Promise<StripeTestClock> {
  return getClient().testHelpers.testClocks.create(
    { frozen_time: params.frozenTime, name: params.name },
    requestOptions(options),
  );
}

export async function retrieveTestClock(id: string): Promise<StripeTestClock> {
  return getClient().testHelpers.testClocks.retrieve(id);
}

export async function listAllTestClocks(): Promise<StripeTestClock[]> {
  return collect(getClient().testHelpers.testClocks.list({ limit: 100 }));
}

export async function advanceTestClock(
  id: string,
  frozenTime: number,
  options: CreateOptions,
): Promise<StripeTestClock> {
  return getClient().testHelpers.testClocks.advance(
    id,
    { frozen_time: frozenTime },
    requestOptions(options),
  );
}

export async function createCustomerOnTestClock(
  params: { name: string; testClockId: string; metadata: Record<string, string> },
  options: CreateOptions,
): Promise<StripeCustomer> {
  return getClient().customers.create(
    { name: params.name, test_clock: params.testClockId, metadata: params.metadata },
    requestOptions(options),
  );
}

/** Returns null when the customer does not exist or was deleted. */
export async function retrieveCustomerOrNull(id: string): Promise<StripeCustomer | null> {
  try {
    const customer = await getClient().customers.retrieve(id);
    return "deleted" in customer && customer.deleted ? null : (customer as StripeCustomer);
  } catch (error) {
    if (isResourceMissing(error)) return null;
    throw error;
  }
}

export async function listCustomersOnTestClock(testClockId: string): Promise<StripeCustomer[]> {
  return collect(getClient().customers.list({ test_clock: testClockId, limit: 100 }));
}

export async function setCustomerDefaultPaymentMethod(
  customerId: string,
  paymentMethodId: string,
  options: CreateOptions,
): Promise<StripeCustomer> {
  return getClient().customers.update(
    customerId,
    { invoice_settings: { default_payment_method: paymentMethodId } },
    requestOptions(options),
  );
}

// ---------------------------------------------------------------------------
// Card setup (Checkout in setup mode)
// ---------------------------------------------------------------------------

/**
 * Hosted Checkout in setup mode. The application passes `expiresAt`
 * (docs/LLD-billing.md section 5: windowStart + 3600, built by
 * modules/billing/keys.ts) so every request in one 30-minute window is
 * identical; the gate omits it and gets Stripe's default expiry.
 */
export async function createCardSetupCheckoutSession(
  params: {
    customerId: string;
    successUrl: string;
    cancelUrl: string;
    metadata: Record<string, string>;
    expiresAt?: number;
  },
  options: CreateOptions,
): Promise<StripeCheckoutSession> {
  if (params.expiresAt !== undefined && (!Number.isSafeInteger(params.expiresAt) || params.expiresAt <= 0)) {
    throw new Error("expiresAt must be whole Unix seconds.");
  }
  return getClient().checkout.sessions.create(
    {
      mode: "setup",
      currency: "usd",
      // Cards only: test clocks do not support bank-debit collection.
      allowed_payment_method_types: ["card"],
      customer: params.customerId,
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      metadata: params.metadata,
      setup_intent_data: { metadata: params.metadata },
      ...(params.expiresAt !== undefined ? { expires_at: params.expiresAt } : {}),
    },
    requestOptions(options),
  );
}

/**
 * Every Checkout Session of the customer, all statuses (section 6.3 lookup:
 * the caller matches metadata.arrivewhole_shipment_id). Paged to the
 * collect() limit; more than that refuses rather than guesses.
 */
export async function listCheckoutSessionsForCustomer(customerId: string): Promise<StripeCheckoutSession[]> {
  return collect(getClient().checkout.sessions.list({ customer: customerId, limit: 100 }));
}

/**
 * Expires an open session (section 6.3: an open session with 2 minutes or less
 * left is expired before a new one is created). Expiring is not a create and
 * cannot charge; a session that already completed or expired makes Stripe
 * answer with an error, which the caller classifies and re-reads.
 */
export async function expireCheckoutSession(id: string): Promise<StripeCheckoutSession> {
  return getClient().checkout.sessions.expire(id);
}

export async function retrieveCheckoutSessionWithSetupIntent(
  id: string,
): Promise<StripeCheckoutSession> {
  return getClient().checkout.sessions.retrieve(id, { expand: ["setup_intent"] });
}

// ---------------------------------------------------------------------------
// Subscriptions and usage
// ---------------------------------------------------------------------------

export async function createMeteredSubscription(
  params: { customerId: string; priceIds: string[]; metadata: Record<string, string> },
  options: CreateOptions,
): Promise<StripeSubscription> {
  return getClient().subscriptions.create(
    {
      customer: params.customerId,
      items: params.priceIds.map((price) => ({ price })),
      billing_mode: { type: "flexible" },
      collection_method: "charge_automatically",
      metadata: params.metadata,
    },
    requestOptions(options),
  );
}

export async function listSubscriptionsForCustomer(
  customerId: string,
): Promise<StripeSubscription[]> {
  return collect(
    getClient().subscriptions.list({ customer: customerId, status: "all", limit: 100 }),
  );
}

export async function retrieveSubscription(id: string): Promise<StripeSubscription> {
  return getClient().subscriptions.retrieve(id);
}

export async function createMeterEvent(
  params: {
    eventName: string;
    payload: Record<string, string>;
    identifier: string;
    timestamp: number;
  },
  options: CreateOptions,
): Promise<StripeMeterEvent> {
  return getClient().billing.meterEvents.create(
    {
      event_name: params.eventName,
      payload: params.payload,
      identifier: params.identifier,
      timestamp: params.timestamp,
    },
    requestOptions(options),
  );
}

/** Sum of aggregated values for one customer on one meter over [start, end). */
export async function sumMeterUsage(params: {
  meterId: string;
  customerId: string;
  startTime: number;
  endTime: number;
}): Promise<number> {
  const summaries = await collect(
    getClient().billing.meters.listEventSummaries(params.meterId, {
      customer: params.customerId,
      start_time: params.startTime,
      end_time: params.endTime,
      limit: 100,
    }),
  );
  return summaries.reduce((total, summary) => total + summary.aggregated_value, 0);
}

// ---------------------------------------------------------------------------
// Invoices, payments, charges (read-only here)
// ---------------------------------------------------------------------------

/**
 * Every invoice for the customer, all statuses. Filtering by customer matters:
 * Stripe's list calls skip test-clock objects unless a query clause is given.
 */
export async function listInvoicesForCustomer(customerId: string): Promise<StripeInvoice[]> {
  return collect(getClient().invoices.list({ customer: customerId, limit: 100 }));
}

export async function retrieveInvoice(id: string): Promise<StripeInvoice> {
  return getClient().invoices.retrieve(id);
}

export async function listInvoiceLines(invoiceId: string): Promise<StripeInvoiceLineItem[]> {
  return collect(getClient().invoices.listLineItems(invoiceId, { limit: 100 }));
}

export async function listInvoicePayments(invoiceId: string): Promise<StripeInvoicePayment[]> {
  return collect(getClient().invoicePayments.list({ invoice: invoiceId, limit: 100 }));
}

export async function listChargesForCustomer(customerId: string): Promise<StripeCharge[]> {
  return collect(getClient().charges.list({ customer: customerId, limit: 100 }));
}

export async function listPendingInvoiceItems(customerId: string): Promise<StripeInvoiceItem[]> {
  return collect(
    getClient().invoiceItems.list({ customer: customerId, pending: true, limit: 100 }),
  );
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

/**
 * Verifies the Stripe-Signature header against the raw request body and
 * returns the event. Throws if the signature, timestamp or secret is wrong.
 * Needs only the whsec_ secret, not an API key.
 */
export function verifyWebhookEvent(
  rawBody: string | Buffer,
  signatureHeader: string,
  secret: string,
): StripeEvent {
  const check = checkWebhookSecret(secret);
  if (!check.ok) throw new Error(check.reason);
  return Stripe.webhooks.constructEvent(rawBody, signatureHeader, secret.trim());
}
