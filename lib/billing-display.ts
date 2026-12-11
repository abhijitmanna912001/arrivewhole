// Display rules for BillingPanel (docs/LLD-billing.md section 17, docs/LLD-ui.md
// sections 4, 8 and 10). Pure and client-safe: no server imports, and only a
// type import from the billing module, so nothing from modules/ reaches the
// browser bundle.
import type { BillingView, NextAction } from "@/modules/billing/billing-view";

// ---------------------------------------------------------------------------
// Fetch results (the four kinds of docs/LLD-ui.md section 4)
// ---------------------------------------------------------------------------

export type ApiResult =
  | { kind: "ok"; status: number; body: unknown }
  | { kind: "access"; status: number; code: string; message: string | null }
  | { kind: "error"; status: number; code: string | null; message: string | null; body: unknown }
  | { kind: "network" };

const ACCESS_CODES = new Set(["AUTH_REQUIRED", "ORIGIN_REJECTED", "AUTH_NOT_CONFIGURED"]);

/** Classifies a response. Only 401/403/503 with an access code is an access problem. */
export function classifyResponse(status: number, body: unknown): ApiResult {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const code = typeof record.code === "string" ? record.code : null;
  const message = typeof record.error === "string" ? record.error : null;
  if (status >= 200 && status < 300) return { kind: "ok", status, body };
  if ((status === 401 || status === 403 || status === 503) && code !== null && ACCESS_CODES.has(code)) {
    return { kind: "access", status, code, message };
  }
  return { kind: "error", status, code, message, body };
}

// ---------------------------------------------------------------------------
// Error messages (section 17 error display)
// ---------------------------------------------------------------------------

export type ErrorDisplay = {
  title: string;
  description: string;
  /** Manual review: blocks every billing action until a person resolves it. */
  blocking: boolean;
  /** Extra lines (pricing problems). */
  details: string[];
};

const REVIEW_REASONS: Record<string, string> = {
  CUSTOMER_HAS_SEVERAL_SHIPMENTS: "This customer has more than one shipment. Use a new approval.",
  TOO_MANY_OBJECTS: "This shipment has too many Checkout Sessions. Inspect them in the Stripe Dashboard.",
  AMBIGUOUS_OBJECTS: "More than one Stripe object matches this shipment. Billing stops until a person resolves it.",
  CUSTOMER_WINDOW_EXPIRED: "The Stripe customer can no longer be created safely. Check the Stripe Dashboard.",
  SUBSCRIPTION_WINDOW_EXPIRED: "The subscription can no longer be created safely. Check the Stripe Dashboard.",
  SUBSCRIPTION_REJECTED: "Stripe rejected the subscription.",
  STALE_SUBMISSIONS: "Some usage submissions are too old to resend. Compare the meter totals in the Stripe Dashboard.",
  USAGE_OVERCOUNT: "Stripe counts more usage than was sent. Nothing will be invoiced.",
  USAGE_NOT_AGGREGATED: "Stripe has not counted accepted usage after an hour. Check the meter in the Stripe Dashboard.",
  UNEXPECTED_INVOICE: "An unexpected invoice exists. Nothing will be collected.",
  INVOICE_MISMATCH: "The invoice does not match the rated cartons. Nothing will be collected.",
  CLOCK_FAILED: "The Stripe test clock reported a failure.",
  CLOCK_REFUSED: "The Stripe test clock was not advanced.",
  IDEMPOTENCY_CONFLICT: "A Stripe request was repeated with different parameters. Stop and review the code.",
};

/** Text for a review condition the database view already shows (section 6.6). */
export function reviewReasonText(reason: string): string {
  return REVIEW_REASONS[reason] ?? "Billing needs manual review.";
}

function bodyRecord(body: unknown): Record<string, unknown> {
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}

export function describeError(result: Exclude<ApiResult, { kind: "ok" }>): ErrorDisplay {
  const plain = (title: string, description: string, blocking = false, details: string[] = []): ErrorDisplay => ({
    title,
    description,
    blocking,
    details,
  });
  if (result.kind === "network") return plain("Could not reach ArriveWhole", "Check your connection and try again.");
  if (result.kind === "access") {
    if (result.code === "AUTH_REQUIRED") return plain("Sign in required", "Reload the page and enter the shared credential.");
    if (result.code === "ORIGIN_REJECTED") return plain("Request blocked", "Request blocked.");
    // AUTH_NOT_CONFIGURED: the deployment's access configuration, not Stripe.
    return plain("ArriveWhole is not available right now", "ArriveWhole is not available right now. Try again later.");
  }
  const record = bodyRecord(result.body);
  const message = result.message ?? "The request failed.";
  if (result.status === 409 && result.code === "MANUAL_REVIEW_REQUIRED") {
    const reason = typeof record.reason === "string" ? record.reason : "";
    return plain("Manual review required", REVIEW_REASONS[reason] ?? message, true, reason ? [`Reason: ${reason}`] : []);
  }
  if (result.status === 409 && result.code === "CONCURRENT_REQUEST") {
    return plain("Another billing step is running", "Wait a moment, then try again.");
  }
  if (result.status === 422 && result.code === "PRICING_MISMATCH") {
    const problems = Array.isArray(record.problems) ? record.problems.filter((p): p is string => typeof p === "string") : [];
    return plain("Pricing does not match the sandbox prices", message, false, problems);
  }
  if (result.status === 503 && result.code === "STRIPE_UNCERTAIN") {
    // Not an access problem: Stripe's outcome is unknown and the step can be resumed.
    return plain("Stripe did not confirm; safe to resume", "Click the same step again to continue.");
  }
  if (result.status === 500) return plain("Something went wrong", "Internal error. Try again later.");
  return plain("This billing step cannot run now", message);
}

// ---------------------------------------------------------------------------
// Steps (card, usage, invoice, payment)
// ---------------------------------------------------------------------------

export type StepState = "done" | "current" | "waiting" | "todo" | "failed";
export type BillingStep = { key: "card" | "usage" | "invoice" | "payment"; label: string; state: StepState; text: string };

export type ActionButton = { action: Exclude<NextAction, "WAIT_FOR_CARD_WEBHOOK" | "WAIT_FOR_PAYMENT_WEBHOOK" | "REVIEW_REQUIRED" | "NONE">; label: string };

export const ACTION_BUTTONS: Record<ActionButton["action"], string> = {
  SAVE_CARD: "Save card (Stripe Checkout)",
  SEND_USAGE: "Send usage to Stripe",
  RECONCILE_USAGE: "Confirm Stripe's usage totals",
  CLOSE_PERIOD: "Close the period and reconcile the invoice",
  COLLECT: "Collect payment (simulated time)",
};

export function actionButton(nextAction: NextAction): ActionButton | null {
  if (nextAction in ACTION_BUTTONS) {
    const action = nextAction as ActionButton["action"];
    return { action, label: ACTION_BUTTONS[action] };
  }
  return null;
}

const AFTER_METERED = new Set(["METERED", "INVOICED", "PAID", "FAILED"]);
const AFTER_INVOICED = new Set(["INVOICED", "PAID", "FAILED"]);

/** The four steps, from the database view plus whether the panel is waiting for the card webhook. */
export function billingSteps(view: BillingView, waitingForCard: boolean): BillingStep[] {
  const { usage } = view;
  const card: BillingStep = view.card.saved
    ? { key: "card", label: "Card", state: "done", text: "Card saved (verified webhook)." }
    : waitingForCard
      ? { key: "card", label: "Card", state: "waiting", text: "Waiting for Stripe to confirm the card (webhook)." }
      : { key: "card", label: "Card", state: view.nextAction === "SAVE_CARD" ? "current" : "todo", text: "No card saved yet." };

  const usageText = `${usage.sent} of ${usage.total} billable cartons sent to Stripe${usage.unresolved ? `, ${usage.unresolved} unconfirmed` : ""}${usage.stale ? `, ${usage.stale} too old to resend` : ""}.`;
  const usageStep: BillingStep = AFTER_METERED.has(view.status)
    ? { key: "usage", label: "Usage", state: "done", text: `All ${usage.total} billable cartons confirmed by Stripe.` }
    : { key: "usage", label: "Usage", state: view.nextAction === "SEND_USAGE" || view.nextAction === "RECONCILE_USAGE" ? "current" : "todo", text: usageText };

  const invoiceStep: BillingStep = AFTER_INVOICED.has(view.status) && view.invoice
    ? { key: "invoice", label: "Invoice", state: "done", text: "Invoice reconciled with the rated cartons." }
    : { key: "invoice", label: "Invoice", state: view.nextAction === "CLOSE_PERIOD" ? "current" : "todo", text: "No invoice yet." };

  let payment: BillingStep;
  if (view.status === "PAID") payment = { key: "payment", label: "Payment", state: "done", text: "Paid (verified webhook)." };
  else if (view.status === "FAILED") payment = { key: "payment", label: "Payment", state: "failed", text: "Payment failed (verified webhook)." };
  else if (view.nextAction === "WAIT_FOR_PAYMENT_WEBHOOK") payment = { key: "payment", label: "Payment", state: "waiting", text: "Waiting for Stripe's payment webhook." };
  else payment = { key: "payment", label: "Payment", state: view.nextAction === "COLLECT" ? "current" : "todo", text: "Not collected yet." };

  return [card, usageStep, invoiceStep, payment];
}

/** Payment stamp: PAID only from the verified webhook state stored in the database. */
export function paymentStamp(view: BillingView): { variant: "verified" | "review" | "outline"; text: string } | null {
  if (view.status === "PAID") return { variant: "verified", text: "Paid, verified webhook" };
  if (view.status === "FAILED") return { variant: "review", text: "Payment failed" };
  if (view.status === "INVOICED") return { variant: "outline", text: "Awaiting payment" };
  return null;
}

// ---------------------------------------------------------------------------
// Repeat limits (section 17)
// ---------------------------------------------------------------------------

export const LIMITS = {
  /** send-usage: repeat while done is false, at most 20 calls per click. */
  sendUsageCalls: 20,
  sendUsageDefaultWaitMs: 2_000,
  /** reconcile-usage: every 15 s, up to 10 minutes. */
  reconcileEveryMs: 15_000,
  reconcileForMs: 10 * 60_000,
  /** close-period and collect: every retryAfterSeconds, up to 5 minutes. */
  resumableForMs: 5 * 60_000,
  /** After collect (and while waiting for the card webhook): GET every 3 s, up to 5 minutes. */
  pollEveryMs: 3_000,
  pollForMs: 5 * 60_000,
} as const;

/** Wait before repeating a resumable POST: the server's retryAfterSeconds, bounded to 1 to 60 seconds. */
export function retryDelayMs(body: unknown, fallbackMs: number): number {
  const seconds = bodyRecord(body).retryAfterSeconds;
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return fallbackMs;
  return Math.min(60, Math.max(1, seconds)) * 1000;
}
