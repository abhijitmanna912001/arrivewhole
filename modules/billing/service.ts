// Billing service (FR5 in R5): checkout, the billing view and the
// checkout.session.completed effect. The only billing file that touches the
// database (docs/LLD-billing.md section 3). Expected failures are typed results;
// unexpected errors are thrown and the route answers 500.
//
// Dependencies are injected (store, Stripe adapter functions, clock, env) so
// every rule is tested offline with fakes. Production uses the Prisma store and
// lib/stripe.ts, still the only Stripe SDK import.
//
// Every Stripe write follows section 6.1: stored id, then lookup, then a
// create only when section 6.3 allows it, with a deterministic key and
// immutable parameters, then a compare-and-set write. No transaction is held
// open across a Stripe call.
import { prisma } from "@/lib/db";
import * as stripeAdapter from "@/lib/stripe";
import { classifyStripeError, isStripeSdkError } from "@/lib/stripe-safety";
import {
  BILLABLE_KINDS,
  DEMO_PRICES,
  checkAgreementMatchesDemoPricing,
  checkMeter,
  checkPrice,
  checkProduct,
} from "./demo-pricing.ts";
import { buildBillingView, type BillingView, type ShipmentStatus } from "./billing-view.ts";
import { shipmentAgeProblem, toUnixSeconds } from "./clock-targets.ts";
import {
  checkoutSessionCreate,
  customerCreate,
  decideAfterLookup,
  lookupMatchers,
  resolveLookup,
  testClockCreate,
} from "./keys.ts";
import type { OutboxRow } from "./outbox-state.ts";

/** Section 6.3: an open session with 2 minutes or less left is expired before a new one. */
export const SESSION_MIN_REMAINING_SECONDS = 120;
/** Section 6.3: at most 6 Checkout Sessions per shipment. */
export const MAX_SESSIONS_PER_SHIPMENT = 6;

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export type StripePort = Pick<
  typeof stripeAdapter,
  | "listAllMeters"
  | "retrieveProductOrNull"
  | "listPricesByLookupKey"
  | "listAllTestClocks"
  | "retrieveTestClock"
  | "createTestClock"
  | "listCustomersOnTestClock"
  | "createCustomerOnTestClock"
  | "listCheckoutSessionsForCustomer"
  | "expireCheckoutSession"
  | "createCardSetupCheckoutSession"
  | "retrieveCheckoutSessionWithSetupIntent"
  | "retrieveCustomerOrNull"
  | "setCustomerDefaultPaymentMethod"
>;

export type BillingContext = {
  shipment: {
    id: string;
    status: ShipmentStatus;
    createdAt: Date;
    stripeSubscriptionId: string | null;
    billingPeriodStart: Date | null;
    billingPeriodEnd: Date | null;
  };
  agreement: { currency: string | null; fullRateCents: number | null; reducedRateCents: number | null };
  customer: {
    id: string;
    name: string;
    stripeCustomerId: string | null;
    stripeTestClockId: string | null;
    paymentMethodSavedAt: Date | null;
    shipmentCount: number;
  };
  rated: { full: number; reduced: number; review: number };
  outbox: OutboxRow[];
  invoice: {
    status: string;
    totalCents: number;
    amountPaidCents: number | null;
    amountRemainingCents: number | null;
    hostedUrl: string | null;
    reconciledAt: Date | null;
  } | null;
};

/** SET: written now. SAME: already this value. DIFFERENT: another value is stored. */
export type CasResult = "SET" | "SAME" | "DIFFERENT";

export type BillingStore = {
  loadContext(shipmentId: string): Promise<BillingContext | null>;
  setCustomerTestClock(customerId: string, clockId: string): Promise<CasResult>;
  setStripeCustomer(customerId: string, stripeCustomerId: string): Promise<CasResult>;
  findCustomerByStripeId(stripeCustomerId: string): Promise<{
    id: string;
    paymentMethodSavedAt: Date | null;
    shipmentIds: string[];
  } | null>;
  isEventProcessed(stripeEventId: string): Promise<boolean>;
  /** One transaction: record the event, then set paymentMethodSavedAt only where null. */
  recordCheckoutCompleted(
    stripeEventId: string,
    customerId: string,
    savedAt: Date,
  ): Promise<"DUPLICATE" | "SET" | "ALREADY_SET">;
  /** Record the event id only. False if it was already recorded. */
  recordEventOnly(stripeEventId: string): Promise<boolean>;
  findShipmentIdBySubscription(stripeSubscriptionId: string): Promise<string | null>;
};

export type BillingDeps = {
  store: BillingStore;
  stripe: StripePort;
  now: () => Date;
  env: Readonly<Record<string, string | undefined>>;
};

export function defaultBillingDeps(): BillingDeps {
  return { store: prismaBillingStore, stripe: stripeAdapter, now: () => new Date(), env: process.env };
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type ManualReviewReason =
  | "CUSTOMER_HAS_SEVERAL_SHIPMENTS"
  | "TOO_MANY_OBJECTS"
  | "AMBIGUOUS_OBJECTS"
  | "CUSTOMER_WINDOW_EXPIRED"
  | "IDEMPOTENCY_CONFLICT";

export type BillingFailure =
  | { ok: false; status: 404; code: "NOT_FOUND"; error: string }
  | {
      ok: false;
      status: 409;
      code: "INVALID_STATE" | "NOTHING_TO_BILL" | "CARD_ALREADY_SAVED" | "CONCURRENT_REQUEST" | "SIMULATED_TIME_REQUIRED";
      error: string;
    }
  | { ok: false; status: 409; code: "MANUAL_REVIEW_REQUIRED"; reason: ManualReviewReason; error: string }
  | { ok: false; status: 422; code: "PRICING_MISMATCH"; error: string; problems: string[] }
  | { ok: false; status: 502; code: "STRIPE_REJECTED"; error: string }
  | { ok: false; status: 503; code: "STRIPE_UNCERTAIN"; error: string }
  | { ok: false; status: 500; code: "CONFIGURATION"; error: string };

export type CheckoutResult =
  | { ok: true; status: 200; body: { url: string; expiresAt: string } }
  | { ok: true; status: 202; body: { state: "WAITING_FOR_CARD_WEBHOOK" } }
  | BillingFailure;

class Stop extends Error {
  constructor(readonly failure: BillingFailure) {
    super(failure.code);
  }
}

function manualReview(reason: ManualReviewReason, error: string): Stop {
  return new Stop({ ok: false, status: 409, code: "MANUAL_REVIEW_REQUIRED", reason, error });
}

/** Section 6.2: map a Stripe SDK error to the response; anything else is unexpected. */
function stripeFailure(error: unknown): BillingFailure {
  const failure = classifyStripeError(error);
  switch (failure.kind) {
    case "UNCERTAIN":
      return { ok: false, status: 503, code: "STRIPE_UNCERTAIN", error: "Stripe did not confirm; safe to resume." };
    case "REJECTED":
      return { ok: false, status: 502, code: "STRIPE_REJECTED", error: "Stripe rejected the request." };
    case "IDEMPOTENCY_CONFLICT":
      // [To verify] AT-2: the exact code Stripe returns to a concurrent in-flight request.
      if (failure.code === "idempotency_key_in_use") {
        return { ok: false, status: 409, code: "CONCURRENT_REQUEST", error: "Another billing step is running." };
      }
      return {
        ok: false,
        status: 409,
        code: "MANUAL_REVIEW_REQUIRED",
        reason: "IDEMPOTENCY_CONFLICT",
        error: "An idempotency key was reused with different parameters.",
      };
    default:
      return { ok: false, status: 500, code: "CONFIGURATION", error: "Stripe refused the request; check the configuration." };
  }
}

async function guarded<T>(work: () => Promise<T>): Promise<T | BillingFailure> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Stop) return error.failure;
    if (isStripeSdkError(error)) {
      const failure = stripeFailure(error);
      console.error(`Billing Stripe call failed: ${classifyStripeError(error).kind}`);
      return failure;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Billing view (GET, database only)
// ---------------------------------------------------------------------------

export type BillingViewResult = { ok: true; view: BillingView } | { ok: false; status: 404; code: "NOT_FOUND"; error: string };

export async function getBillingView(shipmentId: string, deps: BillingDeps = defaultBillingDeps()): Promise<BillingViewResult> {
  const context = await deps.store.loadContext(shipmentId);
  if (!context) return { ok: false, status: 404, code: "NOT_FOUND", error: "Shipment not found." };
  const view = buildBillingView({
    shipment: context.shipment,
    agreement: context.agreement,
    rated: context.rated,
    outbox: context.outbox,
    customer: { paymentMethodSavedAt: context.customer.paymentMethodSavedAt, shipmentCount: context.customer.shipmentCount },
    invoice: context.invoice,
    simulatedTime: deps.env.BILLING_SIMULATED_TIME === "true",
    now: deps.now(),
  });
  return { ok: true, view };
}

// ---------------------------------------------------------------------------
// Live pricing (section 1 locked decision; section 7 step 2)
// ---------------------------------------------------------------------------

export type LivePricing = { ok: true; priceIds: { full: string; reduced: string } } | { ok: false; problems: string[] };

/** Read-only: the two meters, products and prices must match DEMO_PRICES exactly. */
export async function checkLivePricing(stripe: StripePort): Promise<LivePricing> {
  const problems: string[] = [];
  const priceIds: Partial<Record<"full" | "reduced", string>> = {};
  const meters = await stripe.listAllMeters();
  for (const kind of BILLABLE_KINDS) {
    const spec = DEMO_PRICES[kind];
    const matching = meters.filter((meter) => meter.event_name === spec.meterEventName);
    if (matching.length !== 1) {
      problems.push(`${matching.length} meters use event_name ${spec.meterEventName}; exactly one is required.`);
      continue;
    }
    const meterProblems = checkMeter(spec, matching[0]);
    const product = await stripe.retrieveProductOrNull(spec.productId);
    if (!product) {
      problems.push(`Product ${spec.productId} is missing.`);
      continue;
    }
    const productProblems = checkProduct(spec, product);
    const prices = await stripe.listPricesByLookupKey(spec.lookupKey);
    if (prices.length !== 1) {
      problems.push(`${prices.length} prices use lookup key ${spec.lookupKey}; exactly one is required.`);
      continue;
    }
    const priceProblems = checkPrice(spec, prices[0], { meterId: matching[0].id, productId: product.id });
    problems.push(...meterProblems, ...productProblems, ...priceProblems);
    priceIds[kind === "FULL" ? "full" : "reduced"] = prices[0].id;
  }
  if (problems.length > 0 || !priceIds.full || !priceIds.reduced) return { ok: false, problems };
  return { ok: true, priceIds: { full: priceIds.full, reduced: priceIds.reduced } };
}

// ---------------------------------------------------------------------------
// Checkout (section 7)
// ---------------------------------------------------------------------------

function baseUrl(env: BillingDeps["env"]): URL | null {
  const raw = env.APP_BASE_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    if (url.pathname !== "/" || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

export async function startCheckout(shipmentId: string, deps: BillingDeps = defaultBillingDeps()): Promise<CheckoutResult> {
  const now = deps.now();
  const context = await deps.store.loadContext(shipmentId);
  if (!context) return { ok: false, status: 404, code: "NOT_FOUND", error: "Shipment not found." };

  // Preconditions, re-derived on every call (section 7 step 2). No Stripe call before they pass.
  if (deps.env.BILLING_SIMULATED_TIME !== "true") {
    return { ok: false, status: 409, code: "SIMULATED_TIME_REQUIRED", error: "Billing needs simulated time (BILLING_SIMULATED_TIME=true)." };
  }
  if (context.shipment.status !== "RATED") {
    return { ok: false, status: 409, code: "INVALID_STATE", error: `The shipment is ${context.shipment.status}; checkout needs RATED.` };
  }
  if (context.outbox.length === 0) {
    return { ok: false, status: 409, code: "NOTHING_TO_BILL", error: "No billable cartons: nothing is billed." };
  }
  if (context.customer.shipmentCount !== 1) {
    return manualReview("CUSTOMER_HAS_SEVERAL_SHIPMENTS", "The customer has more than one shipment.").failure;
  }
  if (context.customer.paymentMethodSavedAt !== null) {
    return { ok: false, status: 409, code: "CARD_ALREADY_SAVED", error: "A card is already saved for this customer." };
  }
  const age = shipmentAgeProblem(context.shipment.createdAt, now);
  if (age) return { ok: false, status: 409, code: "INVALID_STATE", error: age };
  const agreementPricing = checkAgreementMatchesDemoPricing(context.agreement);
  if (!agreementPricing.ok) {
    return { ok: false, status: 422, code: "PRICING_MISMATCH", error: "The agreement does not match the sandbox prices.", problems: agreementPricing.problems };
  }
  const base = baseUrl(deps.env);
  if (!base) return { ok: false, status: 500, code: "CONFIGURATION", error: "APP_BASE_URL is missing or invalid." };

  return guarded(async () => {
    const live = await checkLivePricing(deps.stripe);
    if (!live.ok) {
      throw new Stop({ ok: false, status: 422, code: "PRICING_MISMATCH", error: "The Stripe meters or prices do not match.", problems: live.problems });
    }
    const clockId = await ensureTestClock(context, now, deps);
    const stripeCustomerId = await ensureCustomer(context, clockId, now, deps);
    return ensureSession(context, stripeCustomerId, base, now, deps);
  });
}

async function storeOnce(result: CasResult, what: string): Promise<void> {
  if (result === "DIFFERENT") throw manualReview("AMBIGUOUS_OBJECTS", `A different ${what} is already stored.`);
}

async function ensureTestClock(context: BillingContext, now: Date, deps: BillingDeps): Promise<string> {
  const stored = context.customer.stripeTestClockId;
  if (stored) return stored;
  const matches = (await deps.stripe.listAllTestClocks()).filter(lookupMatchers.testClock(context.customer.id));
  const decision = decideAfterLookup({ object: "TEST_CLOCK", lookup: resolveLookup(matches), now });
  let clockId: string;
  if (decision.kind === "ADOPT") {
    clockId = decision.id;
  } else if (decision.kind === "CREATE") {
    const create = testClockCreate({ customerId: context.customer.id, shipmentCreatedAt: context.shipment.createdAt });
    clockId = (await deps.stripe.createTestClock(create.params, { idempotencyKey: create.idempotencyKey })).id;
  } else {
    // For a test clock the only manual-review outcome is AMBIGUOUS_OBJECTS.
    throw manualReview("AMBIGUOUS_OBJECTS", "More than one test clock matches this customer.");
  }
  await storeOnce(await deps.store.setCustomerTestClock(context.customer.id, clockId), "test clock");
  return clockId;
}

async function ensureCustomer(context: BillingContext, clockId: string, now: Date, deps: BillingDeps): Promise<string> {
  const matches = (await deps.stripe.listCustomersOnTestClock(clockId)).filter(lookupMatchers.customer(context.customer.id));
  const lookup = resolveLookup(matches);
  const stored = context.customer.stripeCustomerId;
  if (stored) {
    // Section 7 step 3: the stored customer must still be the only one on the clock with our metadata.
    if (lookup.kind !== "ONE" || lookup.id !== stored) {
      throw manualReview("AMBIGUOUS_OBJECTS", "The stored customer is not the only matching customer on the clock.");
    }
    return stored;
  }
  let anchor: number | null = null;
  if (lookup.kind === "NONE") anchor = (await deps.stripe.retrieveTestClock(clockId)).created;
  const decision = decideAfterLookup({ object: "CUSTOMER", lookup, now, windowAnchor: anchor });
  let customerId: string;
  if (decision.kind === "ADOPT") {
    customerId = decision.id;
  } else if (decision.kind === "CREATE") {
    const create = customerCreate({
      customerId: context.customer.id,
      shipmentId: context.shipment.id,
      customerName: context.customer.name,
      testClockId: clockId,
    });
    customerId = (await deps.stripe.createCustomerOnTestClock(create.params, { idempotencyKey: create.idempotencyKey })).id;
  } else {
    throw manualReview(decision.reason === "CUSTOMER_WINDOW_EXPIRED" ? "CUSTOMER_WINDOW_EXPIRED" : "AMBIGUOUS_OBJECTS", "The customer cannot be created or adopted safely.");
  }
  await storeOnce(await deps.store.setStripeCustomer(context.customer.id, customerId), "Stripe customer");
  return customerId;
}

type SessionLike = { id: string; status: string | null; url: string | null; expires_at: number; metadata?: Record<string, string> | null };

async function listShipmentSessions(stripeCustomerId: string, shipmentId: string, deps: BillingDeps): Promise<SessionLike[]> {
  const sessions = (await deps.stripe.listCheckoutSessionsForCustomer(stripeCustomerId)) as SessionLike[];
  return sessions.filter(lookupMatchers.shipmentObject(shipmentId));
}

function sessionResponse(session: SessionLike): CheckoutResult {
  if (!session.url) throw new Error("The Checkout Session has no URL.");
  return { ok: true, status: 200, body: { url: session.url, expiresAt: new Date(session.expires_at * 1000).toISOString() } };
}

async function ensureSession(
  context: BillingContext,
  stripeCustomerId: string,
  base: URL,
  now: Date,
  deps: BillingDeps,
): Promise<CheckoutResult> {
  const shipmentId = context.shipment.id;
  let sessions = await listShipmentSessions(stripeCustomerId, shipmentId, deps);
  const waiting: CheckoutResult = { ok: true, status: 202, body: { state: "WAITING_FOR_CARD_WEBHOOK" } };
  if (sessions.some((session) => session.status === "complete")) return waiting;

  const open = sessions.filter((session) => session.status === "open");
  if (open.length > 1) throw manualReview("AMBIGUOUS_OBJECTS", "More than one Checkout Session is open for this shipment.");
  if (open.length === 1) {
    const remaining = open[0].expires_at - toUnixSeconds(now);
    if (remaining > SESSION_MIN_REMAINING_SECONDS) return sessionResponse(open[0]);
    try {
      await deps.stripe.expireCheckoutSession(open[0].id);
    } catch (error) {
      if (!isStripeSdkError(error) || classifyStripeError(error).kind !== "REJECTED") throw error;
      // Expiring failed: it may have completed meanwhile. Re-read before anything else.
      sessions = await listShipmentSessions(stripeCustomerId, shipmentId, deps);
      if (sessions.some((session) => session.status === "complete")) return waiting;
      throw error;
    }
  }

  if (sessions.length >= MAX_SESSIONS_PER_SHIPMENT) {
    throw manualReview("TOO_MANY_OBJECTS", "This shipment already has the maximum number of Checkout Sessions.");
  }
  const page = new URL(`/shipments/${shipmentId}`, base);
  const create = checkoutSessionCreate({
    shipmentId,
    stripeCustomerId,
    successUrl: `${page.href}?checkout=success`,
    cancelUrl: `${page.href}?checkout=cancel`,
    now,
  });
  const session = await deps.stripe.createCardSetupCheckoutSession(create.params, { idempotencyKey: create.idempotencyKey });
  return sessionResponse(session as SessionLike);
}

// ---------------------------------------------------------------------------
// checkout.session.completed (section 13.1), called by webhooks.ts after the
// signature was verified and the event was not yet processed.
// ---------------------------------------------------------------------------

export type WebhookOutcome = { status: 200 | 500 | 503; body: { received: true } | { error: string; code: string } };

const RECEIVED: WebhookOutcome = { status: 200, body: { received: true } };

function notApplied(code: string, error: string): WebhookOutcome {
  return { status: 503, body: { error, code } };
}

type ExpandedSession = {
  id: string;
  mode: string | null;
  status: string | null;
  customer: string | { id: string } | null;
  metadata?: Record<string, string> | null;
  setup_intent: string | { id: string; status: string; payment_method: string | { id: string } | null } | null;
};

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

export async function applyCheckoutCompleted(
  event: { id: string; sessionId: string },
  deps: BillingDeps = defaultBillingDeps(),
): Promise<WebhookOutcome> {
  const session = (await deps.stripe.retrieveCheckoutSessionWithSetupIntent(event.sessionId)) as unknown as ExpandedSession;
  const stripeCustomerId = idOf(session.customer);
  const shipmentId = session.metadata?.arrivewhole_shipment_id ?? null;
  if (session.mode !== "setup" || !stripeCustomerId || !shipmentId) return RECEIVED; // not ours: nothing stored

  const customer = await deps.store.findCustomerByStripeId(stripeCustomerId);
  if (!customer || !customer.shipmentIds.includes(shipmentId)) return RECEIVED; // not ours: nothing stored

  if (customer.paymentMethodSavedAt !== null) {
    // A delayed or duplicate completion: record it, change nothing (section 20.1, R5).
    await deps.store.recordEventOnly(event.id);
    return RECEIVED;
  }

  const intent = typeof session.setup_intent === "object" ? session.setup_intent : null;
  const paymentMethodId = idOf(intent?.payment_method ?? null);
  if (session.status !== "complete" || !intent || intent.status !== "succeeded" || !paymentMethodId) {
    console.error(`Checkout Session ${session.id} completed without a succeeded SetupIntent; not applied.`);
    return notApplied("SETUP_NOT_SUCCEEDED", "The card setup has not succeeded.");
  }

  // Never replace a canonical default payment method that differs.
  const current = await deps.stripe.retrieveCustomerOrNull(stripeCustomerId);
  if (!current) return notApplied("CUSTOMER_MISSING", "The Stripe customer could not be read.");
  const currentDefault = idOf(current.invoice_settings?.default_payment_method ?? null);
  if (currentDefault !== null && currentDefault !== paymentMethodId) {
    console.error(`Customer ${customer.id} already has a different default payment method; not replaced.`);
    return notApplied("PAYMENT_METHOD_CONFLICT", "A different default payment method is already set.");
  }
  if (currentDefault === null) {
    // One deterministic key per customer, with the payment method as its parameter. Two
    // completions that both read "no default" race here: Stripe applies the first and answers
    // the second (same key, different parameters) with an idempotency error, so the second
    // can never replace the first while the key is retained (at least 24 hours). By then the
    // first completion has set paymentMethodSavedAt, and any later completion is record-only.
    let updated: Awaited<ReturnType<StripePort["setCustomerDefaultPaymentMethod"]>>;
    try {
      updated = await deps.stripe.setCustomerDefaultPaymentMethod(stripeCustomerId, paymentMethodId, {
        idempotencyKey: `aw-pm-${customer.id}`,
      });
    } catch (error) {
      if (isStripeSdkError(error) && classifyStripeError(error).kind === "IDEMPOTENCY_CONFLICT") {
        console.error(`Customer ${customer.id}: another completion set the default payment method first; not replaced.`);
        return notApplied("PAYMENT_METHOD_CONFLICT", "Another completion set the default payment method.");
      }
      throw error;
    }
    if (idOf(updated.invoice_settings?.default_payment_method ?? null) !== paymentMethodId) {
      return notApplied("PAYMENT_METHOD_NOT_CONFIRMED", "Stripe did not confirm the default payment method.");
    }
  }

  await deps.store.recordCheckoutCompleted(event.id, customer.id, deps.now());
  return RECEIVED;
}

// ---------------------------------------------------------------------------
// Prisma store
// ---------------------------------------------------------------------------

async function casCustomerField(
  customerId: string,
  field: "stripeTestClockId" | "stripeCustomerId",
  value: string,
): Promise<CasResult> {
  const updated = await prisma.customer.updateMany({ where: { id: customerId, [field]: null }, data: { [field]: value } });
  if (updated.count === 1) return "SET";
  const row = await prisma.customer.findUnique({ where: { id: customerId }, select: { [field]: true } });
  return row && (row as Record<string, unknown>)[field] === value ? "SAME" : "DIFFERENT";
}

export const prismaBillingStore: BillingStore = {
  async loadContext(shipmentId) {
    const row = await prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: {
        id: true,
        status: true,
        createdAt: true,
        stripeSubscriptionId: true,
        billingPeriodStart: true,
        billingPeriodEnd: true,
        agreement: { select: { currency: true, fullRateCents: true, reducedRateCents: true } },
        customer: {
          select: {
            id: true,
            name: true,
            stripeCustomerId: true,
            stripeTestClockId: true,
            paymentMethodSavedAt: true,
            _count: { select: { shipments: true } },
          },
        },
        ratedLines: {
          select: {
            result: true,
            outbox: { select: { meter: true, sentAt: true, firstAttemptAt: true, meterTimestamp: true, error: true, updatedAt: true } },
          },
        },
        invoice: {
          select: { status: true, totalCents: true, amountPaidCents: true, amountRemainingCents: true, hostedUrl: true, reconciledAt: true },
        },
      },
    });
    if (!row) return null;
    const rated = { full: 0, reduced: 0, review: 0 };
    const outbox: OutboxRow[] = [];
    for (const line of row.ratedLines) {
      if (line.result === "FULL") rated.full += 1;
      else if (line.result === "REDUCED") rated.reduced += 1;
      else rated.review += 1;
      if (line.outbox) outbox.push(line.outbox);
    }
    const { _count, ...customer } = row.customer;
    return {
      shipment: {
        id: row.id,
        status: row.status,
        createdAt: row.createdAt,
        stripeSubscriptionId: row.stripeSubscriptionId,
        billingPeriodStart: row.billingPeriodStart,
        billingPeriodEnd: row.billingPeriodEnd,
      },
      agreement: row.agreement,
      customer: { ...customer, shipmentCount: _count.shipments },
      rated,
      outbox,
      invoice: row.invoice,
    };
  },

  setCustomerTestClock: (customerId, clockId) => casCustomerField(customerId, "stripeTestClockId", clockId),
  setStripeCustomer: (customerId, stripeCustomerId) => casCustomerField(customerId, "stripeCustomerId", stripeCustomerId),

  async findCustomerByStripeId(stripeCustomerId) {
    const row = await prisma.customer.findUnique({
      where: { stripeCustomerId },
      select: { id: true, paymentMethodSavedAt: true, shipments: { select: { id: true } } },
    });
    if (!row) return null;
    return { id: row.id, paymentMethodSavedAt: row.paymentMethodSavedAt, shipmentIds: row.shipments.map((s) => s.id) };
  },

  async isEventProcessed(stripeEventId) {
    return (await prisma.processedEvent.count({ where: { stripeEventId } })) > 0;
  },

  async recordCheckoutCompleted(stripeEventId, customerId, savedAt) {
    return prisma.$transaction(async (tx) => {
      const recorded = await tx.processedEvent.createMany({ data: [{ stripeEventId }], skipDuplicates: true });
      if (recorded.count === 0) return "DUPLICATE" as const;
      const updated = await tx.customer.updateMany({
        where: { id: customerId, paymentMethodSavedAt: null },
        data: { paymentMethodSavedAt: savedAt },
      });
      return updated.count === 1 ? ("SET" as const) : ("ALREADY_SET" as const);
    });
  },

  async recordEventOnly(stripeEventId) {
    const recorded = await prisma.processedEvent.createMany({ data: [{ stripeEventId }], skipDuplicates: true });
    return recorded.count === 1;
  },

  async findShipmentIdBySubscription(stripeSubscriptionId) {
    const row = await prisma.shipment.findUnique({ where: { stripeSubscriptionId }, select: { id: true } });
    return row?.id ?? null;
  },
};
