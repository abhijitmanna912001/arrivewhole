// Invoice identity, content and payment-event decisions (docs/LLD-billing.md
// sections 10, 11, 13.1, 13.2 and 14). Pure: no SDK, no database, no hidden
// clock. Callers pass structural snapshots of objects they retrieved from
// Stripe; nothing here reads a webhook payload.
//
// Two groups of invoice checks stay separate (section 20.1, R7):
// - content checks are immutable facts, valid at any status, reused by
//   close-period, collect and the payment webhooks;
// - pre-collection checks are draft-time conditions, used only before the
//   Invoice row is created and before collect advances the clock.
//
// Authoritative PAID or FAILED comes only from decidePaymentEvent on a
// signature-verified invoice.paid / invoice.payment_failed event. An invoice
// retrieval, a redirect or the gate's observational collection read never
// sets them.
import { DEMO_PRICES, STRIPE_CURRENCY } from "../billing/demo-pricing.ts";
import { reconcileInvoiceLines, type InvoiceLineSnapshot } from "../billing/reconcile.ts";

export type ShipmentStatus = "DRAFT" | "APPROVED" | "RATED" | "METERED" | "INVOICED" | "PAID" | "FAILED";

/** The fields of a retrieved Stripe invoice these checks read. */
export type RetrievedInvoice = {
  id: string;
  customer: string | null;
  /** parent.subscription_details.subscription */
  subscriptionId: string | null;
  billing_reason: string | null;
  status: string | null;
  currency: string;
  subtotal: number;
  total: number;
  amount_due: number;
  amount_paid: number;
  amount_remaining: number;
  attempt_count: number;
  automatically_finalizes_at: number | null;
  hosted_invoice_url: string | null;
};

export type RetrievedLine = InvoiceLineSnapshot & { period: { start: number; end: number } };

export type InvoiceExpectation = {
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  /** The stored service period, Unix seconds. */
  period: { start: number; end: number };
  /** SENT + ADOPTED rows per meter. */
  counts: { full: number; reduced: number };
  priceIds: { full: string; reduced: string };
  /** Required once an Invoice row exists (collect, payment webhooks). */
  stripeInvoiceId?: string;
  totalCents?: number;
};

const NUMERIC_FIELDS = ["subtotal", "total", "amount_due", "amount_paid", "amount_remaining", "attempt_count"] as const;

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// ---------------------------------------------------------------------------
// Content checks (immutable)
// ---------------------------------------------------------------------------

/**
 * Section 10 step 6 and section 13.2: identity (customer, subscription and,
 * once a row exists, the invoice id), metered line periods, USD, FULL and
 * REDUCED quantities at 400 and 250 cents, no other non-zero line, and
 * subtotal = total = expected (and = Invoice.totalCents once a row exists).
 * Returns every problem; an empty list passes.
 */
export function checkInvoiceContent(
  invoice: RetrievedInvoice,
  lines: readonly RetrievedLine[],
  expected: InvoiceExpectation,
): string[] {
  const problems: string[] = [];
  for (const field of NUMERIC_FIELDS) {
    if (!isCount(invoice[field])) problems.push(`Invoice ${field} is not a non-negative integer.`);
  }
  for (const line of lines) {
    if (!Number.isSafeInteger(line.amount)) problems.push(`Line ${line.id} amount is not an integer.`);
    if (line.quantity !== null && !isCount(line.quantity)) problems.push(`Line ${line.id} quantity is not a non-negative integer.`);
  }
  for (const value of [expected.counts.full, expected.counts.reduced]) {
    if (!isCount(value)) throw new Error("Expected counts must be non-negative integers.");
  }
  if (problems.length > 0) return problems;

  if (expected.stripeInvoiceId !== undefined && invoice.id !== expected.stripeInvoiceId) {
    problems.push("The invoice is not the reconciled invoice.");
  }
  if (invoice.customer !== expected.stripeCustomerId) problems.push("The invoice belongs to another customer.");
  if (invoice.subscriptionId !== expected.stripeSubscriptionId) problems.push("The invoice belongs to another subscription.");
  if (invoice.currency !== STRIPE_CURRENCY) problems.push(`Invoice currency is ${invoice.currency}, expected ${STRIPE_CURRENCY}.`);

  const metered = new Set([expected.priceIds.full, expected.priceIds.reduced]);
  for (const line of lines) {
    if (line.priceId !== null && metered.has(line.priceId)) {
      if (line.period.start !== expected.period.start || line.period.end !== expected.period.end) {
        problems.push(`Line ${line.id} is not for the stored billing period.`);
      }
    }
  }

  problems.push(
    ...reconcileInvoiceLines(invoice, lines, {
      counts: expected.counts,
      rates: { fullRateCents: DEMO_PRICES.FULL.unitAmountCents, reducedRateCents: DEMO_PRICES.REDUCED.unitAmountCents },
      priceIds: expected.priceIds,
      currency: STRIPE_CURRENCY,
    }),
  );

  if (expected.totalCents !== undefined && invoice.total !== expected.totalCents) {
    problems.push(`Invoice total is ${invoice.total} cents; the reconciled row has ${expected.totalCents} cents.`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Pre-collection checks (draft-time)
// ---------------------------------------------------------------------------

export type PreCollectionMode = "CLOSE" | "COLLECT";

/**
 * Section 10 step 6: status `draft` (or, in collect only, `open` with
 * attempt_count 0), and, for a draft, automatically_finalizes_at at or before
 * the collect target - 60. An open invoice is already finalized, so the
 * finalization time does not apply to it.
 */
export function checkPreCollection(
  invoice: RetrievedInvoice,
  input: { mode: PreCollectionMode; latestFinalizeAt: number },
): string[] {
  const problems: string[] = [];
  if (!isCount(invoice.attempt_count)) return ["Invoice attempt_count is not a non-negative integer."];
  if (invoice.attempt_count !== 0) problems.push("The invoice has a payment attempt.");
  const draft = invoice.status === "draft";
  const unattemptedOpen = input.mode === "COLLECT" && invoice.status === "open" && invoice.attempt_count === 0;
  if (!draft && !unattemptedOpen) {
    problems.push(`Invoice status is ${invoice.status ?? "null"}; ${input.mode === "CLOSE" ? "draft" : "draft or unattempted open"} is required.`);
  }
  if (draft) {
    const finalizesAt = invoice.automatically_finalizes_at;
    if (finalizesAt === null || !Number.isSafeInteger(finalizesAt)) {
      problems.push("The draft invoice has no automatic finalization time.");
    } else if (finalizesAt > input.latestFinalizeAt) {
      problems.push("The invoice finalizes after the collect target allows.");
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// close-period: which invoice (section 10 step 5)
// ---------------------------------------------------------------------------

export type ListedInvoice = { id: string; status: string | null; billing_reason: string | null; subscriptionId: string | null };

export type CycleInvoiceSelection =
  | { kind: "NONE" }
  | { kind: "ONE"; id: string }
  | { kind: "UNEXPECTED"; problem: string };

const COLLECTIBLE = new Set(["draft", "open"]);

/**
 * Exactly one non-void `subscription_cycle` invoice for our subscription is
 * expected. None: wait. More than one, or any other collectible (draft or
 * open) invoice for the customer: UNEXPECTED_INVOICE.
 */
export function selectCycleInvoice(invoices: readonly ListedInvoice[], subscriptionId: string): CycleInvoiceSelection {
  const unique = new Map(invoices.map((invoice) => [invoice.id, invoice]));
  const ours = [...unique.values()].filter(
    (invoice) => invoice.status !== "void" && invoice.billing_reason === "subscription_cycle" && invoice.subscriptionId === subscriptionId,
  );
  const others = [...unique.values()].filter((invoice) => !ours.includes(invoice) && COLLECTIBLE.has(invoice.status ?? ""));
  if (ours.length > 1) return { kind: "UNEXPECTED", problem: "More than one cycle invoice exists for the subscription." };
  if (others.length > 0) return { kind: "UNEXPECTED", problem: "Another collectible invoice exists for the customer." };
  if (ours.length === 0) return { kind: "NONE" };
  return { kind: "ONE", id: ours[0].id };
}

// ---------------------------------------------------------------------------
// collect (section 11 step 2)
// ---------------------------------------------------------------------------

export type CollectDecision =
  | { kind: "INVOICE_MISMATCH"; problems: string[] }
  /** A payment was attempted, or the invoice is past draft/unattempted open: never advance. */
  | { kind: "AWAITING_PAYMENT_WEBHOOK" }
  /** The clock may be advanced toward the collect target (clock-targets decides how). */
  | { kind: "MAY_ADVANCE" };

export function decideCollect(input: {
  invoice: RetrievedInvoice;
  lines: readonly RetrievedLine[];
  expected: InvoiceExpectation & { stripeInvoiceId: string; totalCents: number };
  latestFinalizeAt: number;
}): CollectDecision {
  const content = checkInvoiceContent(input.invoice, input.lines, input.expected);
  if (content.length > 0) return { kind: "INVOICE_MISMATCH", problems: content };
  const { invoice } = input;
  const attempted = invoice.attempt_count >= 1;
  const collectible = invoice.status === "draft" || (invoice.status === "open" && invoice.attempt_count === 0);
  if (attempted || !collectible) return { kind: "AWAITING_PAYMENT_WEBHOOK" };
  const pre = checkPreCollection(invoice, { mode: "COLLECT", latestFinalizeAt: input.latestFinalizeAt });
  if (pre.length > 0) return { kind: "INVOICE_MISMATCH", problems: pre };
  return { kind: "MAY_ADVANCE" };
}

// ---------------------------------------------------------------------------
// Invoice.status moves forward only (section 14)
// ---------------------------------------------------------------------------

const STATUS_RANK: Record<string, number> = { draft: 0, open: 1, paid: 2 };

/**
 * The next local Invoice.status, or null for no change. `paid` is accepted
 * only from a verified invoice.paid (allowPaid); every other source is capped
 * at `open`. Unknown statuses never move the row.
 */
export function forwardInvoiceStatus(current: string, candidate: string | null, options: { allowPaid: boolean }): string | null {
  if (candidate === null) return null;
  const from = STATUS_RANK[current];
  const to = STATUS_RANK[candidate];
  if (from === undefined || to === undefined) return null;
  if (candidate === "paid" && !options.allowPaid) return null;
  return to > from ? candidate : null;
}

// ---------------------------------------------------------------------------
// Payment-event decisions (section 13.1)
// ---------------------------------------------------------------------------

export type InvoiceEventType = "invoice.created" | "invoice.finalized" | "invoice.paid" | "invoice.payment_failed";

export type LocalInvoiceRow = { stripeInvoiceId: string; status: string; totalCents: number };

export type PaymentEventDecision =
  /** Event id already in ProcessedEvent: nothing changes. 200. */
  | { kind: "DUPLICATE"; httpStatus: 200 }
  /** Record the event id; change nothing. 200. */
  | { kind: "RECORD_ONLY"; httpStatus: 200; note: string }
  /** Record; update the row's status forward (never to paid) and hostedUrl. 200. */
  | { kind: "RECORD_AND_UPDATE_INVOICE"; httpStatus: 200; status: string | null; hostedUrl: string | null }
  /** Record; Invoice paid with amounts; Shipment INVOICED or FAILED -> PAID. 200. */
  | {
      kind: "APPLY_PAID";
      httpStatus: 200;
      invoice: { status: "paid"; amountPaidCents: number; amountRemainingCents: 0 };
      shipmentFrom: readonly ["INVOICED", "FAILED"];
    }
  /**
   * Record; amounts; Shipment INVOICED -> FAILED. 200. The row also moves to
   * `open`: the failure is only applied when the retrieved invoice is open,
   * and invoice.payment_failed can arrive before invoice.finalized, which
   * would otherwise leave a FAILED shipment with a `draft` row.
   */
  | {
      kind: "APPLY_FAILED";
      httpStatus: 200;
      invoice: { status: "open"; amountPaidCents: 0; amountRemainingCents: number };
      shipmentFrom: readonly ["INVOICED"];
    }
  /** Not recorded, not applied: Stripe must deliver it again. 503. */
  | { kind: "NOT_ACKNOWLEDGED"; httpStatus: 503; code: "INVOICE_NOT_RECONCILED" | "INVOICE_MISMATCH"; problems: string[] };

/**
 * Decides what one signature-verified invoice event does. The dispatcher has
 * already matched the retrieved invoice to this shipment (section 13 step 5);
 * this function re-checks everything against the retrieved invoice.
 *
 * Synthetic unit-test inputs exercise it; they are not evidence of real Stripe
 * events.
 */
export function decidePaymentEvent(input: {
  event: { id: string; type: InvoiceEventType; signatureVerified: true };
  alreadyProcessed: boolean;
  shipmentStatus: ShipmentStatus;
  localInvoice: LocalInvoiceRow | null;
  retrieved: { invoice: RetrievedInvoice; lines: readonly RetrievedLine[] };
  expected: Omit<InvoiceExpectation, "stripeInvoiceId" | "totalCents">;
}): PaymentEventDecision {
  if (input.event.signatureVerified !== true) throw new Error("Only signature-verified events are decided.");
  if (typeof input.event.id !== "string" || !input.event.id.startsWith("evt_")) throw new Error("The event id is not a Stripe event id.");
  const type = input.event.type;
  if (!["invoice.created", "invoice.finalized", "invoice.paid", "invoice.payment_failed"].includes(type)) {
    throw new Error("Not an invoice event this handler applies.");
  }
  if (input.alreadyProcessed) return { kind: "DUPLICATE", httpStatus: 200 };

  const { invoice, lines } = input.retrieved;
  const local = input.localInvoice;
  const informational = type === "invoice.created" || type === "invoice.finalized";

  if (local !== null && !["INVOICED", "PAID", "FAILED"].includes(input.shipmentStatus)) {
    throw new Error("An Invoice row exists for a shipment that is not INVOICED, PAID or FAILED.");
  }

  if (informational) {
    if (local === null) return { kind: "RECORD_ONLY", httpStatus: 200, note: "Early: close-period reads the invoice itself." };
    if (invoice.id !== local.stripeInvoiceId) {
      // Not in the section 13.1 table. Informational events never move money,
      // so the row is left unchanged; close-period and collect detect
      // unexpected invoices live (UNEXPECTED_INVOICE).
      return { kind: "RECORD_ONLY", httpStatus: 200, note: "Another invoice than the reconciled row: no change." };
    }
    return {
      kind: "RECORD_AND_UPDATE_INVOICE",
      httpStatus: 200,
      status: forwardInvoiceStatus(local.status, invoice.status, { allowPaid: false }),
      hostedUrl: invoice.hosted_invoice_url,
    };
  }

  const mismatch = (problems: string[]): PaymentEventDecision => ({
    kind: "NOT_ACKNOWLEDGED",
    httpStatus: 503,
    code: "INVOICE_MISMATCH",
    problems,
  });

  if (local === null) {
    return { kind: "NOT_ACKNOWLEDGED", httpStatus: 503, code: "INVOICE_NOT_RECONCILED", problems: ["No reconciled Invoice row exists yet."] };
  }
  if (invoice.id !== local.stripeInvoiceId) return mismatch(["The event's invoice is not the reconciled invoice."]);

  const content = checkInvoiceContent(invoice, lines, {
    ...input.expected,
    stripeInvoiceId: local.stripeInvoiceId,
    totalCents: local.totalCents,
  });
  if (content.length > 0) return mismatch(content);

  if (type === "invoice.paid") {
    const problems: string[] = [];
    if (invoice.status !== "paid") problems.push(`The retrieved invoice is ${invoice.status ?? "null"}, not paid.`);
    if (invoice.amount_paid !== local.totalCents) problems.push(`amount_paid is ${invoice.amount_paid}, expected ${local.totalCents}.`);
    if (invoice.amount_remaining !== 0) problems.push(`amount_remaining is ${invoice.amount_remaining}, expected 0.`);
    if (problems.length > 0) return mismatch(problems);
    if (input.shipmentStatus === "PAID") return { kind: "RECORD_ONLY", httpStatus: 200, note: "Already PAID." };
    return {
      kind: "APPLY_PAID",
      httpStatus: 200,
      invoice: { status: "paid", amountPaidCents: invoice.amount_paid, amountRemainingCents: 0 },
      shipmentFrom: ["INVOICED", "FAILED"],
    };
  }

  // invoice.payment_failed
  if (input.shipmentStatus === "PAID" || local.status === "paid" || invoice.status === "paid") {
    return { kind: "RECORD_ONLY", httpStatus: 200, note: "Stale failure: PAID never regresses." };
  }
  const problems: string[] = [];
  if (invoice.status !== "open") problems.push(`The retrieved invoice is ${invoice.status ?? "null"}, not open.`);
  if (invoice.amount_paid !== 0) problems.push(`amount_paid is ${invoice.amount_paid}, expected 0.`);
  if (invoice.attempt_count < 1) problems.push("The invoice has no payment attempt.");
  if (invoice.amount_remaining !== local.totalCents) {
    problems.push(`amount_remaining is ${invoice.amount_remaining}, expected ${local.totalCents}.`);
  }
  if (problems.length > 0) return mismatch(problems);
  return {
    kind: "APPLY_FAILED",
    httpStatus: 200,
    invoice: { status: "open", amountPaidCents: 0, amountRemainingCents: invoice.amount_remaining },
    shipmentFrom: ["INVOICED"],
  };
}
