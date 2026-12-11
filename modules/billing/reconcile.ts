// Reconciliation (FR6, FR7, FR8). Pure: no SDK, no I/O. Callers pass
// structural snapshots of Stripe objects; these functions only compare.
// Money is integer cents throughout.

export type Counts = { full: number; reduced: number };
export type Rates = { fullRateCents: number; reducedRateCents: number };

function assertNonNegativeInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer.`);
}

/** Expected invoice subtotal in cents: full x full rate + reduced x reduced rate. */
export function expectedSubtotalCents(counts: Counts, rates: Rates): number {
  assertNonNegativeInt(counts.full, "full count");
  assertNonNegativeInt(counts.reduced, "reduced count");
  assertNonNegativeInt(rates.fullRateCents, "full rate");
  assertNonNegativeInt(rates.reducedRateCents, "reduced rate");
  return counts.full * rates.fullRateCents + counts.reduced * rates.reducedRateCents;
}

// ---------------------------------------------------------------------------
// Usage: local accepted events vs Stripe's aggregated meter totals
// ---------------------------------------------------------------------------

export type UsageState = "MATCH" | "PENDING" | "OVERCOUNT";

export type UsageComparison = {
  state: UsageState;
  full: { local: number; stripe: number };
  reduced: { local: number; stripe: number };
};

/**
 * MATCH: Stripe's totals equal ours. PENDING: Stripe is lower (aggregation is
 * asynchronous, so wait). OVERCOUNT: Stripe is higher than anything we sent
 * successfully, which means duplicated or foreign usage: stop, never invoice.
 */
export function compareUsage(local: Counts, stripe: Counts): UsageComparison {
  const pairs = [
    [local.full, stripe.full],
    [local.reduced, stripe.reduced],
  ] as const;
  let state: UsageState = "MATCH";
  if (pairs.some(([l, s]) => s > l)) state = "OVERCOUNT";
  else if (pairs.some(([l, s]) => s < l)) state = "PENDING";
  return {
    state,
    full: { local: local.full, stripe: stripe.full },
    reduced: { local: local.reduced, stripe: stripe.reduced },
  };
}

// ---------------------------------------------------------------------------
// Invoice lines vs expected quantities and amounts
// ---------------------------------------------------------------------------

export type InvoiceSnapshot = {
  id: string;
  status: string | null;
  currency: string;
  subtotal: number;
  total: number;
  amount_due: number;
  amount_paid: number;
  amount_remaining: number;
  attempt_count: number;
};

export type InvoiceLineSnapshot = {
  id: string;
  amount: number;
  currency: string;
  quantity: number | null;
  /** The price the line bills, or null when the line has no price. */
  priceId: string | null;
};

export type ExpectedInvoice = {
  counts: Counts;
  rates: Rates;
  priceIds: { full: string; reduced: string };
  currency: string;
};

/** Returns every mismatch; an empty list means the invoice reconciles. */
export function reconcileInvoiceLines(
  invoice: InvoiceSnapshot,
  lines: readonly InvoiceLineSnapshot[],
  expected: ExpectedInvoice,
): string[] {
  const problems: string[] = [];
  const subtotal = expectedSubtotalCents(expected.counts, expected.rates);

  if (invoice.currency !== expected.currency) {
    problems.push(`Invoice currency is ${invoice.currency}, expected ${expected.currency}.`);
  }

  const kinds = [
    { name: "FULL", priceId: expected.priceIds.full, count: expected.counts.full, rate: expected.rates.fullRateCents },
    { name: "REDUCED", priceId: expected.priceIds.reduced, count: expected.counts.reduced, rate: expected.rates.reducedRateCents },
  ];
  for (const kind of kinds) {
    const matching = lines.filter((line) => line.priceId === kind.priceId);
    const quantity = matching.reduce((sum, line) => sum + (line.quantity ?? 0), 0);
    const amount = matching.reduce((sum, line) => sum + line.amount, 0);
    if (quantity !== kind.count) {
      problems.push(`${kind.name} quantity is ${quantity}, expected ${kind.count}.`);
    }
    if (amount !== kind.count * kind.rate) {
      problems.push(`${kind.name} amount is ${amount} cents, expected ${kind.count * kind.rate} cents.`);
    }
    if (matching.some((line) => line.currency !== expected.currency)) {
      problems.push(`${kind.name} line currency is not ${expected.currency}.`);
    }
  }

  const known = new Set([expected.priceIds.full, expected.priceIds.reduced]);
  for (const line of lines) {
    if ((line.priceId === null || !known.has(line.priceId)) && line.amount !== 0) {
      problems.push(`Unexpected line ${line.id} for ${line.amount} cents.`);
    }
  }

  if (invoice.subtotal !== subtotal) {
    problems.push(`Invoice subtotal is ${invoice.subtotal} cents, expected ${subtotal} cents.`);
  }
  if (invoice.total !== subtotal) {
    problems.push(`Invoice total is ${invoice.total} cents, expected ${subtotal} cents (no tax or discount expected).`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Payment collection, read back from Stripe (never assumed)
// ---------------------------------------------------------------------------

export type InvoicePaymentSnapshot = {
  status: string;
  amount_paid: number | null;
  currency: string;
};

export type ChargeSnapshot = {
  id: string;
  status: string;
  amount: number;
  amount_captured: number;
  currency: string;
  refunded: boolean;
};

export type CollectionOutcome = "PAID" | "FAILED" | "PENDING" | "UNCERTAIN";

export type CollectionAssessment = {
  outcome: CollectionOutcome;
  /** Facts that contradict the outcome, or why it is uncertain. */
  problems: string[];
  /**
   * Always false. This is an observation read from Stripe's API, never a
   * status transition. The application's PAID and FAILED statuses come only
   * from a verified invoice.paid / invoice.payment_failed webhook applied to
   * the reconciled Invoice row (docs/LLD-billing.md, section 9).
   */
  authoritative: false;
};

/**
 * OBSERVATIONAL ONLY: not authoritative for application status.
 *
 * Reads back what Stripe's API shows about a collection attempt, so the gate
 * (and, later, a diagnostic view) can report and cross-check it. It must never
 * be used to set Shipment PAID or FAILED, Invoice status, or any other state
 * that affects money: only a verified payment webhook may do that (AGENTS.md;
 * docs/LLD-billing.md). An observed "PAID" here can disagree with the webhook
 * (a list read lagging behind, a refund, a second charge), which is exactly
 * why it is reported, not applied.
 *
 * Observed PAID only when the invoice, its payment records and the customer's
 * charges all agree on exactly one successful payment of the expected amount.
 * Observed FAILED only when the invoice is open, was attempted, and nothing
 * succeeded. Anything mixed is UNCERTAIN and needs a human.
 */
export function assessCollection(
  invoice: InvoiceSnapshot,
  payments: readonly InvoicePaymentSnapshot[],
  charges: readonly ChargeSnapshot[],
  expectedCents: number,
): CollectionAssessment {
  const succeeded = charges.filter((charge) => charge.status === "succeeded");
  const failed = charges.filter((charge) => charge.status === "failed");
  const paidPayments = payments.filter((payment) => payment.status === "paid");

  const observe = (outcome: CollectionOutcome, problems: string[]): CollectionAssessment => ({
    outcome,
    problems,
    authoritative: false,
  });

  if (invoice.status === "draft") return observe("PENDING", []);

  if (invoice.status === "paid") {
    const problems: string[] = [];
    if (invoice.amount_paid !== expectedCents) {
      problems.push(`amount_paid is ${invoice.amount_paid}, expected ${expectedCents}.`);
    }
    if (invoice.amount_remaining !== 0) problems.push(`amount_remaining is ${invoice.amount_remaining}, expected 0.`);
    if (paidPayments.length !== 1 || paidPayments[0].amount_paid !== expectedCents) {
      problems.push(`expected exactly one paid invoice payment of ${expectedCents}, found ${paidPayments.length}.`);
    }
    if (succeeded.length !== 1) {
      problems.push(`expected exactly one successful charge for the customer, found ${succeeded.length}.`);
    } else {
      const charge = succeeded[0];
      if (charge.amount_captured !== expectedCents || charge.refunded) {
        problems.push(`charge ${charge.id} captured ${charge.amount_captured} (refunded: ${charge.refunded}), expected ${expectedCents}.`);
      }
    }
    return observe(problems.length === 0 ? "PAID" : "UNCERTAIN", problems);
  }

  if (invoice.status === "open") {
    if (invoice.attempt_count === 0) return observe("PENDING", []);
    const problems: string[] = [];
    if (invoice.amount_paid !== 0) problems.push(`amount_paid is ${invoice.amount_paid}, expected 0.`);
    if (succeeded.length !== 0) problems.push(`found ${succeeded.length} successful charge(s) on an open invoice.`);
    if (failed.length === 0) problems.push("no failed charge was found for the attempted payment.");
    return observe(problems.length === 0 ? "FAILED" : "UNCERTAIN", problems);
  }

  return observe("UNCERTAIN", [`invoice status is ${invoice.status ?? "null"}; a human must review it.`]);
}
