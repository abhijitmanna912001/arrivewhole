// Safety guard for the direct-invoice fallback (plan C). Pure: no SDK, no I/O.
//
// The fallback is DISABLED. No code in this repository creates a direct
// invoice; this guard only decides whether one could ever be considered, and
// it needs separate written approval before anything uses it.
//
// Rule: a second collectible invoice must never exist for one shipment. Any
// invoice that is draft, open (collectible, including after a failed payment),
// paid, uncollectible or of unknown status blocks the fallback, and so does
// any payment still processing, any subscription that can still invoice,
// a test clock that is mid-advance, pending invoice items, or a lookup that
// did not complete. A failed payment is recovered by paying the same invoice,
// never by creating another one.

export type FallbackSnapshot = {
  /** False if any Stripe lookup failed or was cut short: the state is unknown. */
  lookupComplete: boolean;
  /** Separate written approval for plan C. Absent today. */
  separatelyApproved: boolean;
  invoices: readonly { id: string; status: string | null }[];
  /** Invoice payments across those invoices whose status is not final. */
  processingPayments: number;
  subscriptions: readonly { id: string; status: string }[];
  /** Null when the customer has no test clock. */
  testClockStatus: string | null;
  pendingInvoiceItems: number;
};

export type FallbackDecision = { allowed: boolean; blockers: string[] };

const ENDED_SUBSCRIPTION_STATUSES = new Set(["canceled", "incomplete_expired"]);

function invoiceBlocker(id: string, status: string | null): string | null {
  switch (status) {
    case "void":
      return null;
    case "paid":
      return `Invoice ${id} is already paid.`;
    case "open":
      return `Invoice ${id} is open and collectible. A failed payment is retried on this invoice, never replaced by a second one.`;
    case "draft":
      return `Invoice ${id} is a draft and may still finalize and charge.`;
    case "uncollectible":
      return `Invoice ${id} is marked uncollectible; its outcome needs human review.`;
    default:
      return `Invoice ${id} has status ${status ?? "unknown"}; outcome uncertain.`;
  }
}

export function checkDirectInvoiceAllowed(snapshot: FallbackSnapshot): FallbackDecision {
  const blockers: string[] = [];

  if (!snapshot.separatelyApproved) {
    blockers.push("The direct-invoice fallback is disabled until it is separately approved.");
  }
  if (!snapshot.lookupComplete) {
    blockers.push("Stripe lookups did not complete, so the billing state is uncertain.");
  }
  for (const invoice of snapshot.invoices) {
    const blocker = invoiceBlocker(invoice.id, invoice.status);
    if (blocker) blockers.push(blocker);
  }
  if (snapshot.processingPayments > 0) {
    blockers.push(`${snapshot.processingPayments} invoice payment(s) are still processing.`);
  }
  for (const subscription of snapshot.subscriptions) {
    if (!ENDED_SUBSCRIPTION_STATUSES.has(subscription.status)) {
      blockers.push(`Subscription ${subscription.id} is ${subscription.status} and can still produce a metered invoice.`);
    }
  }
  if (snapshot.testClockStatus !== null && snapshot.testClockStatus !== "ready") {
    blockers.push(`Test clock status is ${snapshot.testClockStatus}; invoices may still be generated.`);
  }
  if (snapshot.pendingInvoiceItems > 0) {
    blockers.push(`${snapshot.pendingInvoiceItems} pending invoice item(s) would be swept into a new invoice.`);
  }

  return { allowed: blockers.length === 0, blockers };
}
