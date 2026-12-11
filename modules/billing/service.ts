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
import { randomUUID } from "node:crypto";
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
import {
  checkPeriod,
  clockTargets,
  decideClockAdvance,
  meterTimestampFor,
  shipmentAgeProblem,
  storedPeriod,
  toUnixSeconds,
  type Period,
} from "./clock-targets.ts";
import {
  checkoutSessionCreate,
  closeClockAdvance,
  collectClockAdvance,
  customerCreate,
  decideAfterLookup,
  lookupMatchers,
  meterEventSend,
  resolveLookup,
  subscriptionCreate,
  testClockCreate,
} from "./keys.ts";
import { ceilToMinute, floorToMinute } from "./meter-events.ts";
import {
  SUBMISSION_WINDOW_SECONDS,
  adoptedError,
  claimValues,
  deriveOutboxState,
  isUnresolved,
  meterCounts,
  rejectedOrDuplicateError,
  sendEligibility,
  summarizeOutbox,
  uncertainError,
  type OutboxRow,
} from "./outbox-state.ts";
import { resolveUsage } from "./usage-resolution.ts";
import { compareUsage } from "./reconcile.ts";
import {
  checkInvoiceContent,
  checkPreCollection,
  decideCollect,
  forwardInvoiceStatus,
  selectCycleInvoice,
  type InvoiceExpectation,
  type LocalInvoiceRow,
} from "../invoices/invoice-checks.ts";
import { toListedInvoice, toRetrievedInvoice, toRetrievedLine } from "../invoices/snapshots.ts";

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
  | "listSubscriptionsForCustomer"
  | "createMeteredSubscription"
  | "retrieveSubscription"
  | "createMeterEvent"
  | "sumMeterUsage"
  | "advanceTestClock"
  | "listInvoicesForCustomer"
  | "retrieveInvoice"
  | "listInvoiceLines"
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
    stripeInvoiceId: string;
    status: string;
    totalCents: number;
    amountPaidCents: number | null;
    amountRemainingCents: number | null;
    hostedUrl: string | null;
    reconciledAt: Date | null;
  } | null;
};

export type NewInvoiceRow = {
  shipmentId: string;
  stripeInvoiceId: string;
  status: string;
  totalCents: number;
  amountRemainingCents: number;
  hostedUrl: string | null;
  reconciledAt: Date;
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

  // Usage (R6)
  setSubscription(shipmentId: string, stripeSubscriptionId: string): Promise<CasResult>;
  /** Stores both bounds once, only while both are null. */
  setBillingPeriod(shipmentId: string, start: Date, end: Date): Promise<CasResult>;
  listOutboxRows(shipmentId: string): Promise<OutboxRecord[]>;
  /**
   * Section 8 step 4 claim (one conditional UPDATE). Null when 0 rows matched.
   * `firstAttempt` is true when this claim set firstAttemptAt.
   */
  claimOutboxRow(id: string, claimToken: string, meterTimestamp: Date): Promise<OutboxClaim | null>;
  /** Writes only where id, sentAt IS NULL and error = 'SENDING: <token>'. False when the claim was taken over. */
  recordSendResult(id: string, claimToken: string, result: { sentAt: Date; error: null } | { sentAt: null; error: string }): Promise<boolean>;
  /**
   * Section 9: only where id, sentAt IS NULL, and error AND updatedAt equal the snapshot's.
   * The error text alone is not enough: a row claimed again after the snapshot can fail again
   * with the identical text (for example "UNCERTAIN: 500 "), and must not be adopted by it.
   */
  adoptOutboxRow(id: string, snapshot: { error: string; updatedAt: Date }, sentAt: Date, error: string): Promise<boolean>;
  /** RATED -> METERED, conditional on RATED. */
  markMetered(shipmentId: string): Promise<boolean>;

  // Invoice (R7)
  /**
   * Section 10 step 7, one transaction: insert the reconciled Invoice row
   * (skipDuplicates on the unique shipmentId and stripeInvoiceId), then
   * METERED -> INVOICED. Returns the stored stripeInvoiceId (this one, or the
   * one another request stored first).
   */
  createInvoiceRow(row: NewInvoiceRow): Promise<{ stripeInvoiceId: string }>;
  /** Forward-only status (never to paid) and hostedUrl, on the row with this Stripe id. */
  updateInvoiceForward(stripeInvoiceId: string, status: string | null, hostedUrl: string | null): Promise<void>;
};

export type OutboxRecord = OutboxRow & { id: string; ratedLineId: string };
export type OutboxClaim = { claimedAt: Date; firstAttempt: boolean; firstAttemptAt: Date; meterTimestamp: Date };

export type BillingDeps = {
  store: BillingStore;
  stripe: StripePort;
  now: () => Date;
  env: Readonly<Record<string, string | undefined>>;
  /** A fresh random UUID per claim (section 8). Defaults to crypto.randomUUID. */
  newToken?: () => string;
};

export function defaultBillingDeps(): BillingDeps {
  return {
    store: prismaBillingStore,
    stripe: stripeAdapter,
    now: () => new Date(),
    env: process.env,
    newToken: () => randomUUID(),
  };
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type ManualReviewReason =
  | "CUSTOMER_HAS_SEVERAL_SHIPMENTS"
  | "TOO_MANY_OBJECTS"
  | "AMBIGUOUS_OBJECTS"
  | "CUSTOMER_WINDOW_EXPIRED"
  | "SUBSCRIPTION_WINDOW_EXPIRED"
  | "SUBSCRIPTION_REJECTED"
  | "STALE_SUBMISSIONS"
  | "USAGE_OVERCOUNT"
  | "USAGE_NOT_AGGREGATED"
  | "UNEXPECTED_INVOICE"
  | "INVOICE_MISMATCH"
  | "CLOCK_FAILED"
  | "CLOCK_REFUSED"
  | "IDEMPOTENCY_CONFLICT";

export type BillingFailure =
  | { ok: false; status: 404; code: "NOT_FOUND"; error: string }
  | {
      ok: false;
      status: 409;
      code:
        | "INVALID_STATE"
        | "NOTHING_TO_BILL"
        | "CARD_ALREADY_SAVED"
        | "CARD_NOT_SAVED"
        | "CONCURRENT_REQUEST"
        | "SIMULATED_TIME_REQUIRED";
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

export type LivePricing =
  | { ok: true; priceIds: { full: string; reduced: string }; meterIds: { full: string; reduced: string } }
  | { ok: false; problems: string[] };

/** Read-only: the two meters, products and prices must match DEMO_PRICES exactly. */
export async function checkLivePricing(stripe: StripePort): Promise<LivePricing> {
  const problems: string[] = [];
  const priceIds: Partial<Record<"full" | "reduced", string>> = {};
  const meterIds: Partial<Record<"full" | "reduced", string>> = {};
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
    meterIds[kind === "FULL" ? "full" : "reduced"] = matching[0].id;
  }
  if (problems.length > 0 || !priceIds.full || !priceIds.reduced || !meterIds.full || !meterIds.reduced) {
    return { ok: false, problems };
  }
  return {
    ok: true,
    priceIds: { full: priceIds.full, reduced: priceIds.reduced },
    meterIds: { full: meterIds.full, reduced: meterIds.reduced },
  };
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
// Usage (R6): send-usage (section 8) and reconcile-usage (section 9)
// ---------------------------------------------------------------------------

/** Section 8: at most 25 meter events and a 20-second budget per call. */
export const MAX_EVENTS_PER_CALL = 25;
export const SEND_BUDGET_MS = 20_000;

type UsageCounts = { total: number; sent: number; pending: number; unresolved: number; stale: number };

export type SendUsageResult =
  | { ok: true; status: 200; body: { status: ShipmentStatus; counts: UsageCounts; done: boolean; retryAfterSeconds?: number } }
  | BillingFailure;

export type ReconcileUsageResult =
  | {
      ok: true;
      status: 200;
      body:
        | { state: "MATCH" | "RESOLVED"; local: { full: number; reduced: number }; stripe: { full: number; reduced: number } }
        | { state: "PENDING" | "SEND_AVAILABLE"; retryAfterSeconds?: number };
    }
  | BillingFailure;

function usageCounts(rows: readonly OutboxRow[], now: Date): UsageCounts {
  const summary = summarizeOutbox(rows, now);
  if (summary.FULL.inconsistent + summary.REDUCED.inconsistent > 0) {
    throw new Error("An Outbox row is in an undefined state.");
  }
  const full = meterCounts(summary.FULL);
  const reduced = meterCounts(summary.REDUCED);
  return {
    total: summary.FULL.total + summary.REDUCED.total,
    sent: full.S + reduced.S,
    pending: full.P + reduced.P,
    unresolved: full.U + reduced.U,
    stale: summary.FULL.stale + summary.REDUCED.stale,
  };
}

/**
 * Section 7 step 3: every money-bearing step uses only the stored canonical
 * customer and re-checks, by lookup, that it is still the only customer on the
 * clock with this customer's metadata.
 */
async function assertCanonicalCustomer(context: BillingContext, deps: BillingDeps): Promise<string> {
  const stored = context.customer.stripeCustomerId;
  const clock = context.customer.stripeTestClockId;
  if (!stored || !clock) throw new Error("A saved card without a stored Stripe customer and clock is inconsistent.");
  const matches = (await deps.stripe.listCustomersOnTestClock(clock)).filter(lookupMatchers.customer(context.customer.id));
  const lookup = resolveLookup(matches);
  if (lookup.kind !== "ONE" || lookup.id !== stored) {
    throw manualReview("AMBIGUOUS_OBJECTS", "The stored customer is not the only matching customer on the clock.");
  }
  return stored;
}

type SubscriptionLike = {
  id: string;
  customer: string | { id: string };
  metadata?: Record<string, string> | null;
  items: { data: { current_period_start: number; current_period_end: number }[] };
};

/** Section 8 step 2: the subscription (sections 6.1 and 6.3), then the period, stored once. */
async function ensureSubscriptionAndPeriod(
  context: BillingContext,
  stripeCustomerId: string,
  priceIds: { full: string; reduced: string },
  now: Date,
  deps: BillingDeps,
): Promise<Period> {
  const shipmentId = context.shipment.id;
  let subscriptionId = context.shipment.stripeSubscriptionId;
  if (!subscriptionId) {
    const matches = (await deps.stripe.listSubscriptionsForCustomer(stripeCustomerId)).filter(lookupMatchers.shipmentObject(shipmentId));
    const decision = decideAfterLookup({
      object: "SUBSCRIPTION",
      lookup: resolveLookup(matches),
      now,
      windowAnchor: context.customer.paymentMethodSavedAt,
    });
    if (decision.kind === "ADOPT") {
      subscriptionId = decision.id;
    } else if (decision.kind === "CREATE") {
      const create = subscriptionCreate({ shipmentId, stripeCustomerId, priceIds });
      try {
        subscriptionId = (await deps.stripe.createMeteredSubscription(create.params, { idempotencyKey: create.idempotencyKey })).id;
      } catch (error) {
        // Section 6.2: a rejected subscription create needs manual review.
        if (isStripeSdkError(error) && classifyStripeError(error).kind === "REJECTED") {
          throw manualReview("SUBSCRIPTION_REJECTED", "Stripe rejected the subscription.");
        }
        throw error;
      }
    } else {
      throw manualReview(decision.reason === "SUBSCRIPTION_WINDOW_EXPIRED" ? "SUBSCRIPTION_WINDOW_EXPIRED" : "AMBIGUOUS_OBJECTS", "The subscription cannot be created or adopted safely.");
    }
    await storeOnce(await deps.store.setSubscription(shipmentId, subscriptionId), "subscription");
  }

  if (context.shipment.billingPeriodStart !== null || context.shipment.billingPeriodEnd !== null) {
    const period = storedPeriod(context.shipment.billingPeriodStart, context.shipment.billingPeriodEnd);
    if (!period.ok) throw new Error(`The stored billing period is invalid: ${period.problem}`);
    return period.value;
  }

  const subscription = (await deps.stripe.retrieveSubscription(subscriptionId)) as unknown as SubscriptionLike;
  const customer = typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
  if (customer !== stripeCustomerId || subscription.metadata?.arrivewhole_shipment_id !== shipmentId) {
    throw manualReview("AMBIGUOUS_OBJECTS", "The stored subscription does not belong to this shipment's customer.");
  }
  const starts = new Set(subscription.items.data.map((item) => item.current_period_start));
  const ends = new Set(subscription.items.data.map((item) => item.current_period_end));
  if (subscription.items.data.length === 0 || starts.size !== 1 || ends.size !== 1) {
    throw new Error("The subscription items do not share one service period.");
  }
  const period = checkPeriod({ start: [...starts][0], end: [...ends][0] });
  if (!period.ok) throw new Error(`The subscription period is invalid: ${period.problem}`);
  const stored = await deps.store.setBillingPeriod(shipmentId, new Date(period.value.start * 1000), new Date(period.value.end * 1000));
  await storeOnce(stored, "billing period");
  return period.value;
}

async function usagePreconditions(context: BillingContext | null, deps: BillingDeps, allowed: readonly ShipmentStatus[]): Promise<BillingFailure | null> {
  if (!context) return { ok: false, status: 404, code: "NOT_FOUND", error: "Shipment not found." };
  if (deps.env.BILLING_SIMULATED_TIME !== "true") {
    return { ok: false, status: 409, code: "SIMULATED_TIME_REQUIRED", error: "Billing needs simulated time (BILLING_SIMULATED_TIME=true)." };
  }
  if (!allowed.includes(context.shipment.status)) {
    return { ok: false, status: 409, code: "INVALID_STATE", error: `The shipment is ${context.shipment.status}.` };
  }
  if (context.outbox.length === 0) return { ok: false, status: 409, code: "NOTHING_TO_BILL", error: "No billable cartons: nothing is billed." };
  if (context.customer.paymentMethodSavedAt === null) return { ok: false, status: 409, code: "CARD_NOT_SAVED", error: "No card is saved yet." };
  if (context.customer.shipmentCount !== 1) {
    return manualReview("CUSTOMER_HAS_SEVERAL_SHIPMENTS", "The customer has more than one shipment.").failure;
  }
  const agreementPricing = checkAgreementMatchesDemoPricing(context.agreement);
  if (!agreementPricing.ok) {
    return { ok: false, status: 422, code: "PRICING_MISMATCH", error: "The agreement does not match the sandbox prices.", problems: agreementPricing.problems };
  }
  return null;
}

async function livePricingOrStop(deps: BillingDeps) {
  const live = await checkLivePricing(deps.stripe);
  if (!live.ok) {
    throw new Stop({ ok: false, status: 422, code: "PRICING_MISMATCH", error: "The Stripe meters or prices do not match.", problems: live.problems });
  }
  return live;
}

/**
 * POST /api/shipments/:id/send-usage (section 8). Bounded: at most 25 events
 * and 20 seconds per call. Each row is claimed with a unique token, sent with
 * identifier = RatedLine.id and the stored meterTimestamp, and its result is
 * written only under the exact claim. Stale and REJECTED_OR_DUPLICATE rows are
 * never resent; firstAttemptAt and meterTimestamp are never reset.
 */
export async function sendUsage(shipmentId: string, deps: BillingDeps = defaultBillingDeps()): Promise<SendUsageResult> {
  const started = deps.now();
  const context = await deps.store.loadContext(shipmentId);
  if (context?.shipment.status === "METERED") {
    return { ok: true, status: 200, body: { status: "METERED", counts: usageCounts(context.outbox, started), done: true } };
  }
  const blocked = await usagePreconditions(context, deps, ["RATED"]);
  if (blocked) return blocked;
  const ctx = context as BillingContext;
  const newToken = deps.newToken ?? (() => randomUUID());

  return guarded(async () => {
    const live = await livePricingOrStop(deps);
    const stripeCustomerId = await assertCanonicalCustomer(ctx, deps);
    const period = await ensureSubscriptionAndPeriod(ctx, stripeCustomerId, live.priceIds, started, deps);
    const periodMeterTimestamp = meterTimestampFor(period);
    const meterTimestamp = new Date(periodMeterTimestamp * 1000);

    const rows = await deps.store.listOutboxRows(shipmentId);
    const candidates = rows.filter((row) => sendEligibility(row, started).eligible).slice(0, MAX_EVENTS_PER_CALL);
    let uncertain = false;
    let budgetLeft = true;
    for (const row of candidates) {
      if (deps.now().getTime() - started.getTime() >= SEND_BUDGET_MS) {
        budgetLeft = false;
        break;
      }
      const token = newToken();
      // Refuses a stored meterTimestamp that differs from the period's (never overwritten).
      claimValues({ row, claimedAt: started, periodMeterTimestamp, claimToken: token });
      const claim = await deps.store.claimOutboxRow(row.id, token, meterTimestamp);
      if (!claim) continue; // another request holds it, or it is no longer eligible
      if (claim.meterTimestamp.getTime() !== meterTimestamp.getTime()) {
        throw new Error("The claimed row's meterTimestamp differs from the period's.");
      }
      // Finding B: the claim SQL checked the 23-hour window when it ran, but the claim is
      // awaited. Re-check immediately before the Stripe request: a row whose window closed
      // meanwhile is not sent. It is recorded UNCERTAIN (stale), so it is never resent, and
      // firstAttemptAt and meterTimestamp stay as stored.
      if (deps.now().getTime() - claim.firstAttemptAt.getTime() >= SUBMISSION_WINDOW_SECONDS * 1000) {
        await deps.store.recordSendResult(row.id, token, {
          sentAt: null,
          error: uncertainError("submission window closed before the send; not sent"),
        });
        continue;
      }
      const send = meterEventSend({
        ratedLineId: row.ratedLineId,
        meter: row.meter,
        stripeCustomerId,
        meterTimestamp: claim.meterTimestamp,
        attempt: claim.firstAttempt ? { kind: "FIRST" } : { kind: "RE_ATTEMPT", claimedAt: claim.claimedAt },
      });
      try {
        const accepted = await deps.stripe.createMeterEvent(send.params, { idempotencyKey: send.idempotencyKey });
        // Finding A, section 8: SENT only for a 2xx with the same identifier.
        if (accepted?.identifier !== row.ratedLineId) {
          await deps.store.recordSendResult(row.id, token, {
            sentAt: null,
            error: uncertainError("2xx with an unexpected meter event identifier"),
          });
          uncertain = true;
          break;
        }
        await deps.store.recordSendResult(row.id, token, { sentAt: deps.now(), error: null });
      } catch (error) {
        if (!isStripeSdkError(error)) throw error;
        const failure = classifyStripeError(error);
        if (failure.kind === "AUTH") throw error; // configuration: record nothing; the claim expires into UNCERTAIN
        if (failure.kind === "UNCERTAIN") {
          await deps.store.recordSendResult(row.id, token, { sentAt: null, error: uncertainError(`${failure.httpStatus ?? "no response"} ${failure.code ?? ""}`) });
          uncertain = true;
          break;
        }
        // Any 4xx (REJECTED, IDEMPOTENCY_CONFLICT, NOT_FOUND): never resent automatically.
        await deps.store.recordSendResult(row.id, token, { sentAt: null, error: rejectedOrDuplicateError(failure.code ?? String(failure.httpStatus ?? "4xx")) });
      }
    }

    const after = await deps.store.listOutboxRows(shipmentId);
    const now = deps.now();
    const counts = usageCounts(after, now);
    let status: ShipmentStatus = "RATED";
    if (counts.sent === counts.total && (await deps.store.markMetered(shipmentId))) status = "METERED";
    if (uncertain) return stripeFailure({ type: "StripeConnectionError", message: "uncertain" });
    const done = status === "METERED";
    const moreEligible = after.some((row) => sendEligibility(row, now).eligible);
    const activeClaims = after.some((row) => {
      const derived = deriveOutboxState(row, now);
      return derived.state === "SENDING";
    });
    const retryAfterSeconds = done ? undefined : moreEligible || !budgetLeft ? 2 : activeClaims ? 15 : undefined;
    return { ok: true as const, status: 200 as const, body: { status, counts, done, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) } };
  });
}

function sameSnapshot(a: readonly OutboxRecord[], b: readonly OutboxRecord[]): boolean {
  if (a.length !== b.length) return false;
  const key = (row: OutboxRecord) =>
    `${row.id}|${row.sentAt?.getTime() ?? "-"}|${row.error ?? "-"}|${row.updatedAt.getTime()}`;
  const left = new Set(a.map(key));
  return b.every((row) => left.has(key(row)));
}

/**
 * POST /api/shipments/:id/reconcile-usage (section 9). One check per call; it
 * never waits, never sends a meter event, never creates an invoice and never
 * advances the clock. Adoption touches only rows from the snapshot read before
 * asking Stripe, each conditional on its snapshot error.
 */
export async function reconcileUsage(shipmentId: string, deps: BillingDeps = defaultBillingDeps()): Promise<ReconcileUsageResult> {
  const context = await deps.store.loadContext(shipmentId);
  const blocked = await usagePreconditions(context, deps, ["RATED", "METERED"]);
  if (blocked) return blocked;
  const ctx = context as BillingContext;
  if (!ctx.shipment.stripeSubscriptionId) {
    return { ok: false, status: 409, code: "INVALID_STATE", error: "Usage cannot be reconciled before the subscription exists." };
  }
  const period = storedPeriod(ctx.shipment.billingPeriodStart, ctx.shipment.billingPeriodEnd);
  if (!period.ok) return { ok: false, status: 409, code: "INVALID_STATE", error: period.problem };

  return guarded(async () => {
    const live = await livePricingOrStop(deps);
    const stripeCustomerId = await assertCanonicalCustomer(ctx, deps);

    const before = await deps.store.listOutboxRows(shipmentId);
    const window = { startTime: floorToMinute(period.value.start), endTime: ceilToMinute(period.value.end) };
    const totals = {
      FULL: await deps.stripe.sumMeterUsage({ meterId: live.meterIds.full, customerId: stripeCustomerId, ...window }),
      REDUCED: await deps.stripe.sumMeterUsage({ meterId: live.meterIds.reduced, customerId: stripeCustomerId, ...window }),
    };
    const after = await deps.store.listOutboxRows(shipmentId);
    const now = deps.now();
    const resolution = resolveUsage({
      summary: summarizeOutbox(before, now),
      totals,
      snapshotUnchanged: sameSnapshot(before, after),
      now,
    });

    for (const kind of BILLABLE_KINDS) {
      if (!resolution.adopt[kind]) continue;
      for (const row of before) {
        if (row.meter !== kind || row.error === null) continue;
        if (!isUnresolved(deriveOutboxState(row, now).state)) continue;
        await deps.store.adoptOutboxRow(row.id, { error: row.error, updatedAt: row.updatedAt }, now, adoptedError("Stripe meter totals matched"));
      }
    }
    if (ctx.shipment.status === "RATED" && resolution.allSentAfterAdoption) {
      const latest = await deps.store.listOutboxRows(shipmentId);
      const counts = usageCounts(latest, now);
      if (counts.sent === counts.total) await deps.store.markMetered(shipmentId);
    }

    switch (resolution.state) {
      case "MATCH":
      case "RESOLVED":
        return {
          ok: true as const,
          status: 200 as const,
          body: {
            state: resolution.state,
            local: {
              full: resolution.meters.FULL.S + (resolution.adopt.FULL ? resolution.meters.FULL.U : 0),
              reduced: resolution.meters.REDUCED.S + (resolution.adopt.REDUCED ? resolution.meters.REDUCED.U : 0),
            },
            stripe: { full: totals.FULL, reduced: totals.REDUCED },
          },
        };
      case "PENDING":
      case "SEND_AVAILABLE":
        return {
          ok: true as const,
          status: 200 as const,
          body: { state: resolution.state, ...(resolution.retryAfterSeconds ? { retryAfterSeconds: resolution.retryAfterSeconds } : {}) },
        };
      case "MANUAL_REVIEW_REQUIRED":
        throw manualReview(resolution.reason ?? "STALE_SUBMISSIONS", "Usage needs manual review.");
    }
  });
}

// ---------------------------------------------------------------------------
// Invoice (R7): close-period (section 10) and collect (section 11)
// ---------------------------------------------------------------------------

export const RETRY_WAITING_FOR_USAGE_SECONDS = 15;
export const RETRY_ADVANCING_SECONDS = 5;
export const RETRY_WAITING_FOR_INVOICE_SECONDS = 5;

type InvoiceSummary = {
  stripeInvoiceId: string;
  status: string;
  totalCents: number;
  amountPaidCents: number | null;
  amountRemainingCents: number | null;
  hostedUrl: string | null;
  reconciledAt: string | null;
};

export type ClosePeriodResult =
  | { ok: true; status: 200; body: { state: "INVOICE_RECONCILED"; invoice: InvoiceSummary } }
  | { ok: true; status: 202; body: { state: "WAITING_FOR_USAGE" | "ADVANCING" | "WAITING_FOR_INVOICE"; retryAfterSeconds: number } }
  | BillingFailure;

export type CollectResult =
  | { ok: true; status: 200; body: { state: "AWAITING_PAYMENT_WEBHOOK" | "PAID" | "FAILED" } }
  | { ok: true; status: 202; body: { state: "ADVANCING"; retryAfterSeconds: number } }
  | BillingFailure;

function sentCounts(rows: readonly OutboxRow[], now: Date): { full: number; reduced: number } {
  const summary = summarizeOutbox(rows, now);
  return { full: meterCounts(summary.FULL).S, reduced: meterCounts(summary.REDUCED).S };
}

async function invoicePreconditions(context: BillingContext | null, deps: BillingDeps): Promise<BillingFailure | null> {
  if (!context) return { ok: false, status: 404, code: "NOT_FOUND", error: "Shipment not found." };
  if (deps.env.BILLING_SIMULATED_TIME !== "true") {
    return { ok: false, status: 409, code: "SIMULATED_TIME_REQUIRED", error: "Billing needs simulated time (BILLING_SIMULATED_TIME=true)." };
  }
  if (context.customer.paymentMethodSavedAt === null || !context.customer.stripeCustomerId || !context.customer.stripeTestClockId) {
    return { ok: false, status: 409, code: "INVALID_STATE", error: "No card or Stripe customer is stored yet." };
  }
  if (!context.shipment.stripeSubscriptionId) return { ok: false, status: 409, code: "INVALID_STATE", error: "No subscription is stored yet." };
  const period = storedPeriod(context.shipment.billingPeriodStart, context.shipment.billingPeriodEnd);
  if (!period.ok) return { ok: false, status: 409, code: "INVALID_STATE", error: period.problem };
  if (context.customer.shipmentCount !== 1) {
    return manualReview("CUSTOMER_HAS_SEVERAL_SHIPMENTS", "The customer has more than one shipment.").failure;
  }
  return null;
}

function invoiceSummary(row: NonNullable<BillingContext["invoice"]>): InvoiceSummary {
  return { ...row, reconciledAt: row.reconciledAt ? row.reconciledAt.toISOString() : null };
}

/** The clock step shared by close and collect (section 12 safeguards through decideClockAdvance). */
async function advanceClockTo(
  context: BillingContext,
  target: number,
  key: string,
  deps: BillingDeps,
): Promise<"AT_TARGET" | "ADVANCING"> {
  const clockId = context.customer.stripeTestClockId as string;
  const clock = await deps.stripe.retrieveTestClock(clockId);
  const decision = decideClockAdvance({
    simulatedTime: deps.env.BILLING_SIMULATED_TIME === "true",
    clock: { id: clock.id, name: clock.name ?? "", status: clock.status, frozen_time: clock.frozen_time },
    expected: { clockId, customerId: context.customer.id },
    target,
  });
  switch (decision.kind) {
    case "AT_TARGET":
      return "AT_TARGET";
    case "ADVANCING":
      return "ADVANCING";
    case "CLOCK_FAILED":
      throw manualReview("CLOCK_FAILED", "The test clock reported internal_failure.");
    case "REFUSED":
      throw manualReview("CLOCK_REFUSED", `The clock was not advanced: ${decision.problem}`);
    case "ADVANCE":
      try {
        await deps.stripe.advanceTestClock(clockId, decision.target, { idempotencyKey: key });
      } catch (error) {
        // Section 6.2: a rejected clock advance needs manual review.
        if (isStripeSdkError(error) && classifyStripeError(error).kind === "REJECTED") {
          throw manualReview("CLOCK_REFUSED", "Stripe rejected the clock advance.");
        }
        throw error;
      }
      return "ADVANCING";
  }
}

/**
 * POST /api/shipments/:id/close-period (section 10). Resumable. The only code
 * that creates an Invoice row, and only after the live usage check and both
 * groups of invoice checks pass.
 */
export async function closePeriod(shipmentId: string, deps: BillingDeps = defaultBillingDeps()): Promise<ClosePeriodResult> {
  const context = await deps.store.loadContext(shipmentId);
  if (context?.invoice) {
    // Step 1: the row exists; re-check its identity against Stripe.
    const existing = context.invoice;
    const blocked = await invoicePreconditions(context, deps);
    if (blocked) return blocked;
    return guarded(async () => {
      const live = await livePricingOrStop(deps);
      const period = storedPeriod(context.shipment.billingPeriodStart, context.shipment.billingPeriodEnd);
      if (!period.ok) throw new Error(period.problem);
      const invoice = toRetrievedInvoice(await deps.stripe.retrieveInvoice(existing.stripeInvoiceId));
      const lines = (await deps.stripe.listInvoiceLines(existing.stripeInvoiceId)).map(toRetrievedLine);
      const problems = checkInvoiceContent(invoice, lines, {
        stripeCustomerId: context.customer.stripeCustomerId as string,
        stripeSubscriptionId: context.shipment.stripeSubscriptionId as string,
        period: period.value,
        counts: sentCounts(context.outbox, deps.now()),
        priceIds: live.priceIds,
        stripeInvoiceId: existing.stripeInvoiceId,
        totalCents: existing.totalCents,
      });
      if (problems.length > 0) throw manualReview("INVOICE_MISMATCH", "The reconciled invoice no longer matches.");
      return { ok: true as const, status: 200 as const, body: { state: "INVOICE_RECONCILED" as const, invoice: invoiceSummary(existing) } };
    });
  }

  const blocked = await invoicePreconditions(context, deps);
  if (blocked) return blocked;
  const ctx = context as BillingContext;
  if (ctx.shipment.status !== "METERED") {
    return { ok: false, status: 409, code: "INVALID_STATE", error: `The shipment is ${ctx.shipment.status}; close-period needs METERED.` };
  }
  const period = storedPeriod(ctx.shipment.billingPeriodStart, ctx.shipment.billingPeriodEnd);
  if (!period.ok) return { ok: false, status: 409, code: "INVALID_STATE", error: period.problem };

  return guarded(async () => {
    const live = await livePricingOrStop(deps);
    const stripeCustomerId = await assertCanonicalCustomer(ctx, deps);
    const subscriptionId = ctx.shipment.stripeSubscriptionId as string;
    const now = deps.now();

    // Step 3: live usage check, every call (no stored flag).
    const local = sentCounts(ctx.outbox, now);
    const window = { startTime: floorToMinute(period.value.start), endTime: ceilToMinute(period.value.end) };
    const stripeTotals = {
      full: await deps.stripe.sumMeterUsage({ meterId: live.meterIds.full, customerId: stripeCustomerId, ...window }),
      reduced: await deps.stripe.sumMeterUsage({ meterId: live.meterIds.reduced, customerId: stripeCustomerId, ...window }),
    };
    const usage = compareUsage(local, stripeTotals);
    if (usage.state === "OVERCOUNT") throw manualReview("USAGE_OVERCOUNT", "Stripe counts more usage than was sent.");
    if (usage.state === "PENDING") {
      return { ok: true as const, status: 202 as const, body: { state: "WAITING_FOR_USAGE" as const, retryAfterSeconds: RETRY_WAITING_FOR_USAGE_SECONDS } };
    }

    // Step 4: advance the clock to period end + 60.
    const targets = clockTargets(period.value);
    const advance = closeClockAdvance({ shipmentId, period: period.value });
    if ((await advanceClockTo(ctx, targets.close, advance.idempotencyKey, deps)) === "ADVANCING") {
      return { ok: true as const, status: 202 as const, body: { state: "ADVANCING" as const, retryAfterSeconds: RETRY_ADVANCING_SECONDS } };
    }

    // Step 5: exactly one non-void subscription_cycle invoice for our subscription.
    const listed = (await deps.stripe.listInvoicesForCustomer(stripeCustomerId)).map(toListedInvoice);
    const selection = selectCycleInvoice(listed, subscriptionId);
    if (selection.kind === "NONE") {
      return { ok: true as const, status: 202 as const, body: { state: "WAITING_FOR_INVOICE" as const, retryAfterSeconds: RETRY_WAITING_FOR_INVOICE_SECONDS } };
    }
    if (selection.kind === "UNEXPECTED") throw manualReview("UNEXPECTED_INVOICE", selection.problem);

    // Step 6: content checks and draft-time pre-collection checks.
    const invoice = toRetrievedInvoice(await deps.stripe.retrieveInvoice(selection.id));
    const lines = (await deps.stripe.listInvoiceLines(selection.id)).map(toRetrievedLine);
    const expected: InvoiceExpectation = {
      stripeCustomerId,
      stripeSubscriptionId: subscriptionId,
      period: period.value,
      counts: local,
      priceIds: live.priceIds,
    };
    const problems = [
      ...checkInvoiceContent(invoice, lines, expected),
      ...checkPreCollection(invoice, { mode: "CLOSE", latestFinalizeAt: targets.latestFinalizeAt }),
    ];
    if (problems.length > 0) throw manualReview("INVOICE_MISMATCH", "The invoice does not reconcile.");

    // Step 7: one transaction: the reconciled row, then METERED -> INVOICED.
    const reconciledAt = deps.now();
    const stored = await deps.store.createInvoiceRow({
      shipmentId,
      stripeInvoiceId: invoice.id,
      status: invoice.status as string,
      totalCents: invoice.total,
      amountRemainingCents: invoice.amount_remaining,
      hostedUrl: invoice.hosted_invoice_url,
      reconciledAt,
    });
    if (stored.stripeInvoiceId !== invoice.id) throw manualReview("UNEXPECTED_INVOICE", "A different invoice is already stored.");
    return {
      ok: true as const,
      status: 200 as const,
      body: {
        state: "INVOICE_RECONCILED" as const,
        invoice: invoiceSummary({
          stripeInvoiceId: invoice.id,
          status: invoice.status as string,
          totalCents: invoice.total,
          amountPaidCents: 0,
          amountRemainingCents: invoice.amount_remaining,
          hostedUrl: invoice.hosted_invoice_url,
          reconciledAt,
        }),
      },
    };
  });
}

/**
 * POST /api/shipments/:id/collect (section 11). Resumable. It never sets PAID
 * or FAILED, and never advances the clock after a payment attempt.
 */
export async function collect(shipmentId: string, deps: BillingDeps = defaultBillingDeps()): Promise<CollectResult> {
  const context = await deps.store.loadContext(shipmentId);
  if (context && (context.shipment.status === "PAID" || context.shipment.status === "FAILED")) {
    return { ok: true, status: 200, body: { state: context.shipment.status } };
  }
  const blocked = await invoicePreconditions(context, deps);
  if (blocked) return blocked;
  const ctx = context as BillingContext;
  if (ctx.shipment.status !== "INVOICED" || !ctx.invoice) {
    return { ok: false, status: 409, code: "INVALID_STATE", error: "Collect needs a reconciled invoice (INVOICED)." };
  }
  const row = ctx.invoice;
  const period = storedPeriod(ctx.shipment.billingPeriodStart, ctx.shipment.billingPeriodEnd);
  if (!period.ok) return { ok: false, status: 409, code: "INVALID_STATE", error: period.problem };
  const awaiting = { ok: true as const, status: 200 as const, body: { state: "AWAITING_PAYMENT_WEBHOOK" as const } };

  return guarded(async () => {
    const live = await livePricingOrStop(deps);
    const stripeCustomerId = await assertCanonicalCustomer(ctx, deps);
    const targets = clockTargets(period.value);
    const invoice = toRetrievedInvoice(await deps.stripe.retrieveInvoice(row.stripeInvoiceId));
    const lines = (await deps.stripe.listInvoiceLines(row.stripeInvoiceId)).map(toRetrievedLine);
    const decision = decideCollect({
      invoice,
      lines,
      expected: {
        stripeCustomerId,
        stripeSubscriptionId: ctx.shipment.stripeSubscriptionId as string,
        period: period.value,
        counts: sentCounts(ctx.outbox, deps.now()),
        priceIds: live.priceIds,
        stripeInvoiceId: row.stripeInvoiceId,
        totalCents: row.totalCents,
      },
      latestFinalizeAt: targets.latestFinalizeAt,
    });
    const forward = () =>
      deps.store.updateInvoiceForward(row.stripeInvoiceId, forwardInvoiceStatus(row.status, invoice.status, { allowPaid: false }), invoice.hosted_invoice_url);
    if (decision.kind === "INVOICE_MISMATCH") throw manualReview("INVOICE_MISMATCH", "The reconciled invoice no longer matches.");
    if (decision.kind === "AWAITING_PAYMENT_WEBHOOK") {
      await forward();
      return awaiting;
    }
    const advance = collectClockAdvance({ shipmentId, period: period.value });
    if ((await advanceClockTo(ctx, targets.collect, advance.idempotencyKey, deps)) === "ADVANCING") {
      return { ok: true as const, status: 202 as const, body: { state: "ADVANCING" as const, retryAfterSeconds: RETRY_ADVANCING_SECONDS } };
    }
    await forward();
    return awaiting;
  });
}

// ---------------------------------------------------------------------------
// Invoice events: the facts the invoices service checks against (section 13.2)
// ---------------------------------------------------------------------------

export type InvoiceEventContext = {
  shipmentId: string;
  shipmentStatus: ShipmentStatus;
  stripeCustomerId: string;
  localInvoice: LocalInvoiceRow | null;
  expected: Omit<InvoiceExpectation, "stripeInvoiceId" | "totalCents">;
};

/** Null when the shipment has no Stripe customer, subscription or period (not billable through Stripe yet). */
export async function loadInvoiceEventContext(shipmentId: string, deps: BillingDeps = defaultBillingDeps()): Promise<InvoiceEventContext | null> {
  const context = await deps.store.loadContext(shipmentId);
  if (!context || !context.customer.stripeCustomerId || !context.shipment.stripeSubscriptionId) return null;
  const period = storedPeriod(context.shipment.billingPeriodStart, context.shipment.billingPeriodEnd);
  if (!period.ok) return null;
  const live = await checkLivePricing(deps.stripe);
  if (!live.ok) throw new Error("The Stripe meters or prices do not match; the event cannot be checked.");
  return {
    shipmentId,
    shipmentStatus: context.shipment.status,
    stripeCustomerId: context.customer.stripeCustomerId,
    localInvoice: context.invoice
      ? { stripeInvoiceId: context.invoice.stripeInvoiceId, status: context.invoice.status, totalCents: context.invoice.totalCents }
      : null,
    expected: {
      stripeCustomerId: context.customer.stripeCustomerId,
      stripeSubscriptionId: context.shipment.stripeSubscriptionId,
      period: period.value,
      counts: sentCounts(context.outbox, deps.now()),
      priceIds: live.priceIds,
    },
  };
}

// ---------------------------------------------------------------------------
// Prisma store
// ---------------------------------------------------------------------------

/** Raw query timestamps: a Date, or a string without a zone that is UTC. */
function utcDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === "string") return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
  throw new Error("Unexpected timestamp value from the database.");
}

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
          select: {
            stripeInvoiceId: true,
            status: true,
            totalCents: true,
            amountPaidCents: true,
            amountRemainingCents: true,
            hostedUrl: true,
            reconciledAt: true,
          },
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

  async setSubscription(shipmentId, stripeSubscriptionId) {
    const updated = await prisma.shipment.updateMany({
      where: { id: shipmentId, stripeSubscriptionId: null },
      data: { stripeSubscriptionId },
    });
    if (updated.count === 1) return "SET";
    const row = await prisma.shipment.findUnique({ where: { id: shipmentId }, select: { stripeSubscriptionId: true } });
    return row?.stripeSubscriptionId === stripeSubscriptionId ? "SAME" : "DIFFERENT";
  },

  async setBillingPeriod(shipmentId, start, end) {
    const updated = await prisma.shipment.updateMany({
      where: { id: shipmentId, billingPeriodStart: null, billingPeriodEnd: null },
      data: { billingPeriodStart: start, billingPeriodEnd: end },
    });
    if (updated.count === 1) return "SET";
    const row = await prisma.shipment.findUnique({ where: { id: shipmentId }, select: { billingPeriodStart: true, billingPeriodEnd: true } });
    return row?.billingPeriodStart?.getTime() === start.getTime() && row?.billingPeriodEnd?.getTime() === end.getTime() ? "SAME" : "DIFFERENT";
  },

  async listOutboxRows(shipmentId) {
    return prisma.outbox.findMany({
      where: { ratedLine: { shipmentId } },
      select: { id: true, ratedLineId: true, meter: true, sentAt: true, firstAttemptAt: true, meterTimestamp: true, error: true, updatedAt: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  },

  async claimOutboxRow(id, claimToken, meterTimestamp) {
    // Section 8 step 4, one conditional UPDATE. now() is taken in UTC to match
    // the UTC values Prisma writes. firstAttemptAt and meterTimestamp are only
    // filled from null (COALESCE) and never reset. firstAttemptAt equals the
    // new updatedAt exactly when this claim set it, so that marks a first attempt.
    const rows = await prisma.$queryRaw<{ firstAttemptAt: unknown; meterTimestamp: unknown; updatedAt: unknown }[]>`
      UPDATE "Outbox"
         SET "error" = ${`SENDING: ${claimToken}`},
             "updatedAt" = (now() AT TIME ZONE 'UTC'),
             "meterTimestamp" = COALESCE("meterTimestamp", ${meterTimestamp}::timestamp(3)),
             "firstAttemptAt" = COALESCE("firstAttemptAt", (now() AT TIME ZONE 'UTC'))
       WHERE "id" = ${id} AND "sentAt" IS NULL
         AND ("firstAttemptAt" IS NULL OR "firstAttemptAt" > (now() AT TIME ZONE 'UTC') - interval '23 hours')
         AND ("error" IS NULL OR "error" LIKE 'UNCERTAIN:%'
              OR ("error" LIKE 'SENDING:%' AND "updatedAt" < (now() AT TIME ZONE 'UTC') - interval '90 seconds'))
      RETURNING "firstAttemptAt", "meterTimestamp", "updatedAt"`;
    if (rows.length !== 1) return null;
    const firstAttemptAt = utcDate(rows[0].firstAttemptAt);
    const claimedAt = utcDate(rows[0].updatedAt);
    return {
      claimedAt,
      firstAttempt: firstAttemptAt.getTime() === claimedAt.getTime(),
      firstAttemptAt,
      meterTimestamp: utcDate(rows[0].meterTimestamp),
    };
  },

  async recordSendResult(id, claimToken, result) {
    const updated = await prisma.outbox.updateMany({
      where: { id, sentAt: null, error: `SENDING: ${claimToken}` },
      data: { sentAt: result.sentAt, error: result.error },
    });
    return updated.count === 1;
  },

  async adoptOutboxRow(id, snapshot, sentAt, error) {
    const updated = await prisma.outbox.updateMany({
      where: { id, sentAt: null, error: snapshot.error, updatedAt: snapshot.updatedAt },
      data: { sentAt, error },
    });
    return updated.count === 1;
  },

  async markMetered(shipmentId) {
    const updated = await prisma.shipment.updateMany({ where: { id: shipmentId, status: "RATED" }, data: { status: "METERED" } });
    return updated.count === 1;
  },

  async createInvoiceRow(row) {
    return prisma.$transaction(async (tx) => {
      const inserted = await tx.invoice.createMany({
        data: [
          {
            shipmentId: row.shipmentId,
            stripeInvoiceId: row.stripeInvoiceId,
            status: row.status,
            totalCents: row.totalCents,
            currency: "USD",
            amountPaidCents: 0,
            amountRemainingCents: row.amountRemainingCents,
            hostedUrl: row.hostedUrl,
            reconciledAt: row.reconciledAt,
          },
        ],
        skipDuplicates: true,
      });
      if (inserted.count === 1) {
        const moved = await tx.shipment.updateMany({ where: { id: row.shipmentId, status: "METERED" }, data: { status: "INVOICED" } });
        // Inserted but not METERED any more: roll back rather than store a row for another state.
        if (moved.count !== 1) throw new Error("The shipment left METERED while its invoice was being stored.");
        return { stripeInvoiceId: row.stripeInvoiceId };
      }
      const existing = await tx.invoice.findUnique({ where: { shipmentId: row.shipmentId }, select: { stripeInvoiceId: true } });
      if (!existing) throw new Error("The invoice insert was skipped but no row exists for the shipment.");
      return existing;
    });
  },

  async updateInvoiceForward(stripeInvoiceId, status, hostedUrl) {
    if (status !== null) {
      const lower = status === "open" ? ["draft"] : [];
      if (lower.length > 0) await prisma.invoice.updateMany({ where: { stripeInvoiceId, status: { in: lower } }, data: { status } });
    }
    if (hostedUrl !== null) await prisma.invoice.updateMany({ where: { stripeInvoiceId, hostedUrl: null }, data: { hostedUrl } });
  },
};
