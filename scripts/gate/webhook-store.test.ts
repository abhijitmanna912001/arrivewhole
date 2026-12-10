// Duplicate-processing tests of the receiver's logic, on synthetic event
// shapes. They do not show that Stripe delivered anything; only the sandbox
// run can show that.
import { describe, expect, it } from "vitest";
import {
  applyVerifiedEvent,
  emptyWebhookRecord,
  matchRun,
  type VerifiedEventLike,
} from "./webhook-store.ts";

const at = new Date("2026-12-11T10:00:00Z");

function event(id: string, type: string, object: Record<string, unknown>, livemode = false): VerifiedEventLike {
  return { id, type, created: 1, livemode, data: { object } };
}

const paid = event("evt_paid", "invoice.paid", { id: "in_1", customer: "cus_gate" });
const failed = event("evt_failed", "invoice.payment_failed", { id: "in_1", customer: "cus_gate" });
const finalized = event("evt_final", "invoice.finalized", { id: "in_1", customer: "cus_gate" });

describe("matchRun", () => {
  const runs = [{ runId: "success-1", customerId: "cus_gate", testClockId: "clock_1" }];

  it("matches by customer and by test clock id", () => {
    expect(matchRun(paid, runs)).toBe("success-1");
    expect(matchRun(event("evt_c", "test_helpers.test_clock.ready", { id: "clock_1" }), runs)).toBe("success-1");
  });

  it("ignores other teams' objects and live-mode events", () => {
    expect(matchRun(event("evt_x", "invoice.paid", { id: "in_9", customer: "cus_other" }), runs)).toBeNull();
    expect(matchRun(event("evt_l", "invoice.paid", { id: "in_1", customer: "cus_gate" }, true), runs)).toBeNull();
  });
});

describe("applyVerifiedEvent", () => {
  it("applies invoice.paid once and records a second delivery as a duplicate", () => {
    const first = applyVerifiedEvent(emptyWebhookRecord("success-1"), paid, "stripe", at);
    expect(first.outcome).toBe("applied");
    expect(first.record.invoices.in_1.status).toBe("PAID");

    const again = applyVerifiedEvent(first.record, paid, "local-replay", at);
    expect(again.outcome).toBe("duplicate");
    expect(again.record.invoices).toEqual(first.record.invoices);
    expect(again.record.processedEventIds).toEqual(["evt_paid"]);
    expect(again.record.receipts.map((r) => [r.via, r.outcome])).toEqual([
      ["stripe", "applied"],
      ["local-replay", "duplicate"],
    ]);
  });

  it("never downgrades PAID when events arrive out of order", () => {
    let record = applyVerifiedEvent(emptyWebhookRecord("r"), paid, "stripe", at).record;
    record = applyVerifiedEvent(record, failed, "stripe", at).record;
    record = applyVerifiedEvent(record, finalized, "stripe", at).record;
    expect(record.invoices.in_1.status).toBe("PAID");
  });

  it("moves FAILED to PAID when a later payment succeeds", () => {
    let record = applyVerifiedEvent(emptyWebhookRecord("r"), failed, "stripe", at).record;
    expect(record.invoices.in_1.status).toBe("FAILED");
    record = applyVerifiedEvent(record, paid, "stripe", at).record;
    expect(record.invoices.in_1.status).toBe("PAID");
  });

  it("records card setup from checkout.session.completed", () => {
    const done = event("evt_cs", "checkout.session.completed", { id: "cs_1", customer: "cus_gate" });
    expect(applyVerifiedEvent(emptyWebhookRecord("r"), done, "stripe", at).record.cardSetup).toEqual({
      checkoutSessionId: "cs_1",
      byEventId: "evt_cs",
    });
  });

  it("ignores event types the gate does not use", () => {
    const other = event("evt_o", "customer.updated", { id: "cus_gate", customer: null });
    const result = applyVerifiedEvent(emptyWebhookRecord("r"), other, "stripe", at);
    expect(result.outcome).toBe("ignored-type");
    expect(result.record.processedEventIds).toEqual([]);
  });

  it("does not mutate the input record", () => {
    const original = emptyWebhookRecord("r");
    applyVerifiedEvent(original, paid, "stripe", at);
    expect(original).toEqual(emptyWebhookRecord("r"));
  });
});
