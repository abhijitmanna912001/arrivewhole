import { describe, expect, it } from "vitest";
import {
  ACTION_BUTTONS,
  ACTION_HINTS,
  LIMITS,
  actionButton,
  billingSteps,
  classifyResponse,
  describeError,
  flowPosition,
  formatElapsed,
  paymentStamp,
  phaseFromState,
  progressText,
  retryDelayMs,
} from "@/lib/billing-display";
import type { BillingView } from "@/modules/billing/billing-view";

function view(overrides: Partial<BillingView> = {}): BillingView {
  return {
    shipmentId: "22222222-2222-4222-8222-222222222222",
    status: "RATED",
    billable: true,
    simulatedTime: true,
    pricing: { currency: "USD", fullRateCents: 400, reducedRateCents: 250, ok: true, problems: [] },
    counts: { full: 5, reduced: 2, review: 1 },
    expectedSubtotalCents: 2500,
    card: { saved: false, savedAt: null },
    usage: { total: 7, sent: 0, pending: 7, unresolved: 0, stale: 0 },
    period: null,
    invoice: null,
    reviewRequired: null,
    nextAction: "SAVE_CARD",
    ...overrides,
  };
}

describe("classifyResponse", () => {
  it("separates access problems from billing errors with the same status", () => {
    expect(classifyResponse(503, { error: "x", code: "AUTH_NOT_CONFIGURED" })).toMatchObject({ kind: "access", code: "AUTH_NOT_CONFIGURED" });
    expect(classifyResponse(503, { error: "Stripe did not confirm", code: "STRIPE_UNCERTAIN" })).toMatchObject({ kind: "error", code: "STRIPE_UNCERTAIN" });
    expect(classifyResponse(401, { code: "AUTH_REQUIRED" })).toMatchObject({ kind: "access" });
    expect(classifyResponse(401, { code: "OTHER" })).toMatchObject({ kind: "error" });
    expect(classifyResponse(200, { a: 1 })).toMatchObject({ kind: "ok" });
    expect(classifyResponse(500, null)).toMatchObject({ kind: "error", code: null, message: null });
  });
});

describe("describeError (section 17)", () => {
  it("AUTH_NOT_CONFIGURED and STRIPE_UNCERTAIN read differently", () => {
    const access = describeError({ kind: "access", status: 503, code: "AUTH_NOT_CONFIGURED", message: null });
    const stripe = describeError({ kind: "error", status: 503, code: "STRIPE_UNCERTAIN", message: "x", body: {} });
    expect(access.title).toBe("ArriveWhole is not available right now");
    expect(stripe.title).toBe("Stripe did not confirm; safe to resume");
    expect(stripe.blocking).toBe(false);
  });

  it("maps every agreed case", () => {
    expect(describeError({ kind: "access", status: 401, code: "AUTH_REQUIRED", message: null }).title).toBe("Sign in required");
    expect(describeError({ kind: "access", status: 403, code: "ORIGIN_REJECTED", message: null }).title).toBe("Request blocked");
    expect(describeError({ kind: "error", status: 409, code: "CONCURRENT_REQUEST", message: null, body: {} }).title).toBe("Another billing step is running");
    expect(describeError({ kind: "error", status: 500, code: "INTERNAL", message: "Internal error.", body: {} }).title).toBe("Something went wrong");
    expect(describeError({ kind: "network" }).title).toBe("Could not reach ArriveWhole");
  });

  it("manual review blocks and names the reason", () => {
    const d = describeError({ kind: "error", status: 409, code: "MANUAL_REVIEW_REQUIRED", message: "x", body: { reason: "USAGE_OVERCOUNT" } });
    expect(d).toMatchObject({ title: "Manual review required", blocking: true, details: ["Reason: USAGE_OVERCOUNT"] });
    expect(d.description).toMatch(/Nothing will be invoiced/);
  });

  it("pricing mismatch lists the problems", () => {
    const d = describeError({ kind: "error", status: 422, code: "PRICING_MISMATCH", message: "m", body: { problems: ["a", 3, "b"] } });
    expect(d.details).toEqual(["a", "b"]);
  });
});

describe("billingSteps and actions", () => {
  it("offers exactly the nextAction button and nothing for waits, review or NONE", () => {
    expect(actionButton("SAVE_CARD")?.action).toBe("SAVE_CARD");
    expect(actionButton("COLLECT")?.label).toBe("Collect payment");
    for (const action of ["WAIT_FOR_CARD_WEBHOOK", "WAIT_FOR_PAYMENT_WEBHOOK", "REVIEW_REQUIRED", "NONE"] as const) {
      expect(actionButton(action)).toBeNull();
    }
  });

  it("walks the demo path", () => {
    expect(billingSteps(view(), false).map((s) => s.state)).toEqual(["current", "todo", "todo", "todo"]);
    expect(billingSteps(view(), true)[0].state).toBe("waiting");
    const sending = view({ card: { saved: true, savedAt: "2026-12-12T10:00:00.000Z" }, nextAction: "SEND_USAGE" });
    expect(billingSteps(sending, false).map((s) => s.state)).toEqual(["done", "current", "todo", "todo"]);
    const invoiced = view({
      status: "INVOICED", card: { saved: true, savedAt: "x" }, usage: { total: 7, sent: 7, pending: 0, unresolved: 0, stale: 0 },
      invoice: { status: "open", totalCents: 2500, amountPaidCents: 0, amountRemainingCents: 2500, hostedUrl: null, reconciledAt: "x" },
      nextAction: "WAIT_FOR_PAYMENT_WEBHOOK",
    });
    expect(billingSteps(invoiced, false).map((s) => s.state)).toEqual(["done", "done", "done", "waiting"]);
  });

  it("PAID and FAILED come from the stored (webhook-verified) status only", () => {
    expect(paymentStamp(view({ status: "PAID" }))).toEqual({ variant: "verified", text: "Paid, verified webhook" });
    expect(paymentStamp(view({ status: "FAILED" }))).toEqual({ variant: "review", text: "Payment failed" });
    expect(paymentStamp(view({ status: "INVOICED" }))?.variant).toBe("outline");
    expect(paymentStamp(view())).toBeNull();
    expect(billingSteps(view({ status: "FAILED", nextAction: "NONE" }), false)[3].state).toBe("failed");
  });
});

describe("retryDelayMs", () => {
  it("uses the server's hint within 1 to 60 seconds", () => {
    expect(retryDelayMs({ retryAfterSeconds: 5 }, 2000)).toBe(5000);
    expect(retryDelayMs({ retryAfterSeconds: 0 }, 2000)).toBe(1000);
    expect(retryDelayMs({ retryAfterSeconds: 999 }, 2000)).toBe(60000);
    expect(retryDelayMs({}, 2000)).toBe(2000);
  });
});

describe("action buttons", () => {
  it("use the short labels, with simulated time explained in the hint, not the label", () => {
    expect(ACTION_BUTTONS).toEqual({
      SAVE_CARD: "Save card",
      SEND_USAGE: "Send usage",
      RECONCILE_USAGE: "Confirm usage totals",
      CLOSE_PERIOD: "Close period",
      COLLECT: "Collect payment",
    });
    for (const label of Object.values(ACTION_BUTTONS)) expect(label).not.toMatch(/simulated|\(/i);
    expect(ACTION_HINTS.CLOSE_PERIOD).toContain("simulated time");
    expect(ACTION_HINTS.COLLECT).toContain("simulated time");
    expect(Object.keys(ACTION_HINTS).sort()).toEqual(Object.keys(ACTION_BUTTONS).sort());
  });
});

describe("waiting", () => {
  it("only the read-only polling is faster; the POST fallback and the limits are unchanged", () => {
    expect(LIMITS.readPollEveryMs).toBe(1500);
    expect(LIMITS.pollEveryMs).toBe(3000);
    expect(LIMITS.pollForMs).toBe(5 * 60_000);
    expect(LIMITS.resumableForMs).toBe(5 * 60_000);
    expect(LIMITS.reconcileEveryMs).toBe(15_000);
    expect(LIMITS.reconcileForMs).toBe(10 * 60_000);
    expect(LIMITS.sendUsageCalls).toBe(20);
    // The server's retryAfterSeconds still decides the wait between POSTs.
    expect(retryDelayMs({ retryAfterSeconds: 5 }, LIMITS.pollEveryMs)).toBe(5000);
  });

  it("maps the server's states to progress phases and never invents one", () => {
    expect(phaseFromState("ADVANCING")).toBe("ADVANCING");
    expect(phaseFromState("WAITING_FOR_USAGE")).toBe("WAITING_FOR_USAGE");
    expect(phaseFromState("WAITING_FOR_INVOICE")).toBe("WAITING_FOR_INVOICE");
    expect(phaseFromState("AWAITING_PAYMENT_WEBHOOK")).toBe("AWAITING_PAYMENT_WEBHOOK");
    expect(phaseFromState("PENDING")).toBe("USAGE_PENDING");
    for (const state of ["PAID", "INVOICE_RECONCILED", "RESOLVED", undefined, null, 5]) expect(phaseFromState(state)).toBeNull();
  });

  it("no progress text claims a payment or a finished step", () => {
    const phases = ["REQUEST_SENT", "WAITING_FOR_CARD_WEBHOOK", "SENDING_USAGE", "USAGE_PENDING", "WAITING_FOR_USAGE", "ADVANCING", "WAITING_FOR_INVOICE", "AWAITING_PAYMENT_WEBHOOK"] as const;
    for (const phase of phases) {
      const text = progressText(phase);
      expect(text.length).toBeGreaterThan(10);
      expect(text).not.toMatch(/\bpaid\b|succeeded|complete|done/i);
    }
  });

  it("formats elapsed time as minutes and seconds", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(999)).toBe("0:00");
    expect(formatElapsed(7_400)).toBe("0:07");
    expect(formatElapsed(67_000)).toBe("1:07");
    expect(formatElapsed(600_000)).toBe("10:00");
    expect(formatElapsed(-5)).toBe("0:00");
    expect(formatElapsed(Number.NaN)).toBe("0:00");
  });
});

describe("flowPosition (the page's step indicator)", () => {
  it("Evidence is current until the evidence is rated", () => {
    expect(flowPosition("DRAFT")).toEqual({ current: 3, allCompleted: false });
    expect(flowPosition("APPROVED")).toEqual({ current: 3, allCompleted: false });
  });

  it("Billing is current once rated, while payment is awaited and after a failure", () => {
    for (const status of ["RATED", "METERED", "INVOICED", "FAILED"]) {
      expect(flowPosition(status)).toEqual({ current: 5, allCompleted: false });
    }
  });

  it("every step is complete only for the stored status PAID", () => {
    expect(flowPosition("PAID")).toEqual({ current: 5, allCompleted: true });
    for (const status of ["DRAFT", "APPROVED", "RATED", "METERED", "INVOICED", "FAILED", "paid", "", "UNKNOWN"]) {
      expect(flowPosition(status).allCompleted).toBe(false);
    }
  });
});
