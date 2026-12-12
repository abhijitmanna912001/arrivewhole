// The billing view (docs/LLD-billing.md section 15.2): GET
// /api/shipments/:id/billing, derived from the database only. Pure: no SDK, no
// database client, no hidden clock. The R5 service reads the rows and passes
// them in.
//
// No stored alert, checkout state or extra field is used. A combination of rows
// that the agreed states cannot produce is thrown as an unexpected error (the
// route answers 500): the contract has no field for it, and guessing would be
// worse than failing closed.
//
// nextAction derivation (each step only if the previous did not decide):
//  1. PAID or FAILED: NONE. PAID is final; FAILED waits for Stripe (a later
//     verified invoice.paid for the same invoice can still move it to PAID),
//     and the app never advances the clock after a payment attempt.
//  2. DRAFT or APPROVED (not rated yet), or no billable Outbox row (zero
//     billable, including all-REVIEW shipments): NONE. No Stripe action is
//     ever offered for a non-billable shipment.
//  3. reviewRequired set: REVIEW_REQUIRED.
//  4. Simulated time off, or pricing not matching: NONE. Every billing POST
//     would refuse (SIMULATED_TIME_REQUIRED, PRICING_MISMATCH); the view
//     shows why through `simulatedTime` and `pricing`.
//  5. RATED: card not saved: SAVE_CARD. Any PENDING row, or every row sent
//     but the status not yet moved: SEND_USAGE. Unresolved rows left:
//     RECONCILE_USAGE.
//  6. METERED: CLOSE_PERIOD.
//  7. INVOICED: local invoice draft: COLLECT; open: WAIT_FOR_PAYMENT_WEBHOOK.
//
// WAIT_FOR_CARD_WEBHOOK cannot be derived from the database: nothing stores
// that a Checkout Session completed before its webhook arrives. The checkout
// POST returns 202 WAITING_FOR_CARD_WEBHOOK for that case, and the panel shows
// it from that response. This view returns SAVE_CARD until the webhook sets
// paymentMethodSavedAt.
import { DEMO_PRICES, checkAgreementMatchesDemoPricing } from "./demo-pricing.ts";
import { expectedSubtotalCents } from "./reconcile.ts";
import { storedPeriod } from "./clock-targets.ts";
import { meterCounts, summarizeOutbox, type OutboxRow } from "./outbox-state.ts";
import { CREATE_WINDOW_SECONDS } from "./keys.ts";

export type ShipmentStatus = "DRAFT" | "APPROVED" | "RATED" | "METERED" | "INVOICED" | "PAID" | "FAILED";

export type NextAction =
  | "SAVE_CARD"
  | "WAIT_FOR_CARD_WEBHOOK"
  | "SEND_USAGE"
  | "RECONCILE_USAGE"
  | "CLOSE_PERIOD"
  | "COLLECT"
  | "WAIT_FOR_PAYMENT_WEBHOOK"
  | "REVIEW_REQUIRED"
  | "NONE";

export type ReviewReason = "STALE_SUBMISSIONS" | "SUBSCRIPTION_WINDOW_EXPIRED" | "CUSTOMER_HAS_SEVERAL_SHIPMENTS";

/** Section 15.2, exactly. */
export type BillingView = {
  shipmentId: string;
  status: ShipmentStatus;
  billable: boolean;
  simulatedTime: boolean;
  pricing: { currency: "USD"; fullRateCents: number | null; reducedRateCents: number | null; ok: boolean; problems: string[] };
  counts: { full: number; reduced: number; review: number };
  expectedSubtotalCents: number;
  card: { saved: boolean; savedAt: string | null };
  usage: { total: number; sent: number; pending: number; unresolved: number; stale: number };
  period: { start: string; end: string } | null;
  invoice: {
    status: string;
    totalCents: number;
    amountPaidCents: number | null;
    amountRemainingCents: number | null;
    hostedUrl: string | null;
    reconciledAt: string | null;
  } | null;
  reviewRequired: { reason: ReviewReason } | null;
  nextAction: NextAction;
};

export type BillingViewInput = {
  shipment: {
    id: string;
    status: ShipmentStatus;
    stripeSubscriptionId: string | null;
    billingPeriodStart: Date | null;
    billingPeriodEnd: Date | null;
  };
  agreement: { currency: string | null; fullRateCents: number | null; reducedRateCents: number | null };
  /** RatedLine counts by result. */
  rated: { full: number; reduced: number; review: number };
  outbox: readonly OutboxRow[];
  customer: { paymentMethodSavedAt: Date | null; shipmentCount: number };
  invoice: {
    status: string;
    totalCents: number;
    amountPaidCents: number | null;
    amountRemainingCents: number | null;
    hostedUrl: string | null;
    reconciledAt: Date | null;
  } | null;
  simulatedTime: boolean;
  now: Date;
};

const STATUSES: readonly ShipmentStatus[] = ["DRAFT", "APPROVED", "RATED", "METERED", "INVOICED", "PAID", "FAILED"];
const BILLING_STARTED: readonly ShipmentStatus[] = ["METERED", "INVOICED", "PAID", "FAILED"];
const HAS_INVOICE: readonly ShipmentStatus[] = ["INVOICED", "PAID", "FAILED"];

function inconsistent(problem: string): never {
  throw new Error(`Billing state is inconsistent: ${problem}`);
}

function assertCount(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) inconsistent(`${label} is not a non-negative integer.`);
}

function iso(date: Date | null): string | null {
  return date === null ? null : date.toISOString();
}

export function buildBillingView(input: BillingViewInput): BillingView {
  const { shipment, rated, customer, now } = input;
  if (!STATUSES.includes(shipment.status)) inconsistent("unknown shipment status.");
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error("now must be a valid Date.");
  for (const [label, value] of Object.entries(rated)) assertCount(value, `rated ${label}`);
  assertCount(customer.shipmentCount, "customer shipment count");
  if (customer.shipmentCount < 1) inconsistent("the customer has no shipment.");

  // Pricing (locked decisions: USD, 400 and 250 cents).
  const pricingCheck = checkAgreementMatchesDemoPricing(input.agreement);
  const pricing = {
    currency: "USD" as const,
    fullRateCents: input.agreement.fullRateCents,
    reducedRateCents: input.agreement.reducedRateCents,
    ok: pricingCheck.ok,
    problems: pricingCheck.ok ? [] : pricingCheck.problems,
  };

  // Usage from Outbox rows. REVIEW cartons have no Outbox row.
  const summary = summarizeOutbox(input.outbox, now);
  if (summary.FULL.inconsistent + summary.REDUCED.inconsistent > 0) inconsistent("an Outbox row is in an undefined state.");
  if (summary.FULL.total !== rated.full || summary.REDUCED.total !== rated.reduced) {
    inconsistent("Outbox rows do not match the FULL and REDUCED rated lines.");
  }
  const full = meterCounts(summary.FULL);
  const reduced = meterCounts(summary.REDUCED);
  const usage = {
    total: summary.FULL.total + summary.REDUCED.total,
    sent: full.S + reduced.S,
    pending: full.P + reduced.P,
    unresolved: full.U + reduced.U,
    stale: summary.FULL.stale + summary.REDUCED.stale,
  };
  const billable = usage.total > 0;

  const counts = { full: rated.full, reduced: rated.reduced, review: rated.review };
  const subtotal = expectedSubtotalCents(
    { full: rated.full, reduced: rated.reduced },
    { fullRateCents: DEMO_PRICES.FULL.unitAmountCents, reducedRateCents: DEMO_PRICES.REDUCED.unitAmountCents },
  );

  // Status invariants the agreed transitions guarantee (section 14).
  if (["DRAFT", "APPROVED"].includes(shipment.status) && (rated.full + rated.reduced + rated.review > 0 || usage.total > 0)) {
    inconsistent("a shipment that is not rated has rated lines.");
  }
  if (BILLING_STARTED.includes(shipment.status) && !billable) inconsistent("billing advanced without billable rows.");
  if (BILLING_STARTED.includes(shipment.status) && (usage.pending > 0 || usage.unresolved > 0)) {
    inconsistent("billing advanced with unsent rows.");
  }

  // Card.
  const savedAt = customer.paymentMethodSavedAt;
  if (savedAt !== null && Number.isNaN(savedAt.getTime())) inconsistent("paymentMethodSavedAt is not a valid time.");
  const card = { saved: savedAt !== null, savedAt: iso(savedAt) };
  if (BILLING_STARTED.includes(shipment.status) && !card.saved) inconsistent("billing advanced without a saved card.");
  if (shipment.stripeSubscriptionId !== null && !card.saved) inconsistent("a subscription exists without a saved card.");

  // Period: both or neither; only once the subscription exists.
  let period: BillingView["period"] = null;
  if (shipment.billingPeriodStart !== null || shipment.billingPeriodEnd !== null) {
    const checked = storedPeriod(shipment.billingPeriodStart, shipment.billingPeriodEnd);
    if (!checked.ok) inconsistent(checked.problem);
    if (shipment.stripeSubscriptionId === null) inconsistent("a billing period is stored without a subscription.");
    period = { start: new Date(checked.value.start * 1000).toISOString(), end: new Date(checked.value.end * 1000).toISOString() };
  }
  if (BILLING_STARTED.includes(shipment.status) && period === null) inconsistent("billing advanced without a stored period.");

  // Invoice: exists exactly from INVOICED on.
  const row = input.invoice;
  if (HAS_INVOICE.includes(shipment.status) !== (row !== null)) inconsistent("the Invoice row does not match the shipment status.");
  let invoice: BillingView["invoice"] = null;
  if (row !== null) {
    if (!["draft", "open", "paid"].includes(row.status)) inconsistent("the Invoice row has an unexpected status.");
    if (shipment.status === "PAID" && row.status !== "paid") inconsistent("a PAID shipment's invoice is not paid.");
    if (shipment.status !== "PAID" && row.status === "paid") inconsistent("a paid invoice's shipment is not PAID.");
    if (shipment.status === "FAILED" && row.status !== "open") inconsistent("a FAILED shipment's invoice is not open.");
    assertCount(row.totalCents, "invoice total");
    if (row.amountPaidCents !== null) assertCount(row.amountPaidCents, "invoice amount paid");
    if (row.amountRemainingCents !== null) assertCount(row.amountRemainingCents, "invoice amount remaining");
    invoice = {
      status: row.status,
      totalCents: row.totalCents,
      amountPaidCents: row.amountPaidCents,
      amountRemainingCents: row.amountRemainingCents,
      hostedUrl: row.hostedUrl,
      reconciledAt: iso(row.reconciledAt),
    };
  }

  // Review conditions the database alone shows (section 6.6).
  let reviewRequired: BillingView["reviewRequired"] = null;
  const active = !["PAID", "FAILED", "DRAFT", "APPROVED"].includes(shipment.status) && billable;
  if (active) {
    if (customer.shipmentCount > 1) {
      reviewRequired = { reason: "CUSTOMER_HAS_SEVERAL_SHIPMENTS" };
    } else if (
      shipment.status === "RATED" &&
      savedAt !== null &&
      shipment.stripeSubscriptionId === null &&
      (now.getTime() - savedAt.getTime()) / 1000 >= CREATE_WINDOW_SECONDS
    ) {
      reviewRequired = { reason: "SUBSCRIPTION_WINDOW_EXPIRED" };
    } else if (usage.stale > 0) {
      reviewRequired = { reason: "STALE_SUBMISSIONS" };
    }
  }

  return {
    shipmentId: shipment.id,
    status: shipment.status,
    billable,
    simulatedTime: input.simulatedTime,
    pricing,
    counts,
    expectedSubtotalCents: subtotal,
    card,
    usage,
    period,
    invoice,
    reviewRequired,
    nextAction: nextAction({ status: shipment.status, billable, reviewRequired, simulatedTime: input.simulatedTime, pricingOk: pricing.ok, cardSaved: card.saved, usage, invoiceStatus: invoice?.status ?? null }),
  };
}

function nextAction(s: {
  status: ShipmentStatus;
  billable: boolean;
  reviewRequired: BillingView["reviewRequired"];
  simulatedTime: boolean;
  pricingOk: boolean;
  cardSaved: boolean;
  usage: BillingView["usage"];
  invoiceStatus: string | null;
}): NextAction {
  if (s.status === "PAID" || s.status === "FAILED") return "NONE";
  if (s.status === "DRAFT" || s.status === "APPROVED" || !s.billable) return "NONE";
  if (s.reviewRequired !== null) return "REVIEW_REQUIRED";
  if (!s.simulatedTime || !s.pricingOk) return "NONE";
  switch (s.status) {
    case "RATED":
      if (!s.cardSaved) return "SAVE_CARD";
      if (s.usage.pending > 0) return "SEND_USAGE";
      if (s.usage.unresolved > 0) return "RECONCILE_USAGE";
      return "SEND_USAGE";
    case "METERED":
      return "CLOSE_PERIOD";
    case "INVOICED":
      return s.invoiceStatus === "draft" ? "COLLECT" : "WAIT_FOR_PAYMENT_WEBHOOK";
  }
}
