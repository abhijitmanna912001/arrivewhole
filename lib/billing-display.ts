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
  SAVE_CARD: "Save card",
  SEND_USAGE: "Send usage",
  RECONCILE_USAGE: "Confirm usage totals",
  CLOSE_PERIOD: "Close period",
  COLLECT: "Collect payment",
};

/** What the action does, shown as supporting text next to its short button label. */
export const ACTION_HINTS: Record<ActionButton["action"], string> = {
  SAVE_CARD: "Opens Stripe Checkout to save a test card. Nothing is charged at this step.",
  SEND_USAGE: "Sends one meter event to Stripe for each billable carton.",
  RECONCILE_USAGE: "Checks that Stripe's meter totals match the rated cartons.",
  CLOSE_PERIOD:
    "Advances simulated time (a Stripe test clock) to the end of the billing period, then checks Stripe's invoice against the rated cartons.",
  COLLECT:
    "Advances simulated time so Stripe finalizes the invoice and charges the saved card. Paid is shown only after Stripe's verified webhook.",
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
  /** Fallback wait before repeating a resumable POST when the server gives no retryAfterSeconds. */
  pollEveryMs: 3_000,
  /**
   * Read-only waiting (after collect, and for the card webhook): GET every
   * 1.5 s, up to 5 minutes. The GET reads the database only and changes
   * nothing, so a shorter interval only shows a webhook's result sooner.
   */
  readPollEveryMs: 1_500,
  pollForMs: 5 * 60_000,
} as const;

/** Wait before repeating a resumable POST: the server's retryAfterSeconds, bounded to 1 to 60 seconds. */
export function retryDelayMs(body: unknown, fallbackMs: number): number {
  const seconds = bodyRecord(body).retryAfterSeconds;
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return fallbackMs;
  return Math.min(60, Math.max(1, seconds)) * 1000;
}

// ---------------------------------------------------------------------------
// Progress while a step is pending
// ---------------------------------------------------------------------------

/**
 * What the panel is waiting for right now. Each phase is set from something
 * that happened: a request was sent, or the server answered with that state.
 * None is a guess about how far Stripe has got.
 */
export type ProgressPhase =
  | "REQUEST_SENT"
  | "WAITING_FOR_CARD_WEBHOOK"
  | "SENDING_USAGE"
  | "USAGE_PENDING"
  | "WAITING_FOR_USAGE"
  | "ADVANCING"
  | "WAITING_FOR_INVOICE"
  | "AWAITING_PAYMENT_WEBHOOK";

const PROGRESS_TEXT: Record<ProgressPhase, string> = {
  REQUEST_SENT: "Request sent. Waiting for the server's answer.",
  WAITING_FOR_CARD_WEBHOOK: "Waiting for Stripe's verified webhook to confirm the saved card.",
  SENDING_USAGE: "Sending meter events to Stripe.",
  USAGE_PENDING: "Stripe has not finished counting the usage yet. Checking again shortly.",
  WAITING_FOR_USAGE: "Waiting for Stripe's meter totals to match before the period is closed.",
  ADVANCING: "Stripe is advancing the test clock. This step repeats until Stripe reports it ready.",
  WAITING_FOR_INVOICE: "The clock is at the period end. Waiting for Stripe to create the invoice.",
  AWAITING_PAYMENT_WEBHOOK: "Stripe is collecting the payment. Waiting for its verified webhook.",
};

export function progressText(phase: ProgressPhase): string {
  return PROGRESS_TEXT[phase];
}

/** The phase a resumable step's answer puts the panel in, or null when the answer names no known state. */
export function phaseFromState(state: unknown): ProgressPhase | null {
  switch (state) {
    case "WAITING_FOR_CARD_WEBHOOK":
    case "WAITING_FOR_USAGE":
    case "ADVANCING":
    case "WAITING_FOR_INVOICE":
    case "AWAITING_PAYMENT_WEBHOOK":
      return state;
    case "PENDING":
      return "USAGE_PENDING";
    default:
      return null;
  }
}

/** Elapsed waiting time as minutes and seconds, for example "1:07". Never negative. */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const seconds = total % 60;
  return `${Math.floor(total / 60)}:${seconds < 10 ? "0" : ""}${seconds}`;
}

// ---------------------------------------------------------------------------
// The page's five-step indicator, from the stored shipment status
// ---------------------------------------------------------------------------

export type FlowPosition = { current: 3 | 5; allCompleted: boolean };

/**
 * Before the evidence is rated: Evidence is current. Once rated: steps 1 to 4
 * are complete and Billing is current, including while a payment is awaited
 * and after a failed payment. Every step is complete only for PAID, which
 * only a verified payment webhook stores.
 */
export function flowPosition(status: string): FlowPosition {
  if (status === "PAID") return { current: 5, allCompleted: true };
  if (status === "RATED" || status === "METERED" || status === "INVOICED" || status === "FAILED") {
    return { current: 5, allCompleted: false };
  }
  return { current: 3, allCompleted: false };
}

/**
 * Dispatched on window by BillingPanel when the stored status it reads
 * changes. It carries only the shipment id: a listener re-reads the status
 * from the API itself and never takes it from the event.
 */
export const BILLING_STATUS_EVENT = "arrivewhole:billing-status-changed";
