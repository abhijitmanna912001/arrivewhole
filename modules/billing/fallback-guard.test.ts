import { describe, expect, it } from "vitest";
import { checkDirectInvoiceAllowed, type FallbackSnapshot } from "@/modules/billing/fallback-guard";

const clean: FallbackSnapshot = {
  lookupComplete: true,
  separatelyApproved: true,
  invoices: [],
  processingPayments: 0,
  subscriptions: [{ id: "sub_1", status: "canceled" }],
  testClockStatus: "ready",
  pendingInvoiceItems: 0,
};

describe("checkDirectInvoiceAllowed", () => {
  it("is blocked by default because the fallback is not approved", () => {
    const decision = checkDirectInvoiceAllowed({ ...clean, separatelyApproved: false });
    expect(decision.allowed).toBe(false);
    expect(decision.blockers[0]).toMatch(/disabled/);
  });

  it("allows only a fully clean, approved, complete snapshot", () => {
    expect(checkDirectInvoiceAllowed(clean)).toEqual({ allowed: true, blockers: [] });
  });

  it("never allows a second invoice after a failed payment (open invoice)", () => {
    const decision = checkDirectInvoiceAllowed({ ...clean, invoices: [{ id: "in_1", status: "open" }] });
    expect(decision.allowed).toBe(false);
    expect(decision.blockers.join(" ")).toMatch(/never replaced/);
  });

  it.each(["paid", "draft", "uncollectible", null, "something_new"])(
    "is blocked by an invoice with status %s",
    (status) => {
      expect(checkDirectInvoiceAllowed({ ...clean, invoices: [{ id: "in_1", status }] }).allowed).toBe(false);
    },
  );

  it("ignores void invoices", () => {
    expect(checkDirectInvoiceAllowed({ ...clean, invoices: [{ id: "in_1", status: "void" }] }).allowed).toBe(true);
  });

  it("is blocked while a payment is processing", () => {
    expect(checkDirectInvoiceAllowed({ ...clean, processingPayments: 1 }).allowed).toBe(false);
  });

  it("is blocked by a subscription that can still invoice", () => {
    for (const status of ["active", "past_due", "trialing", "incomplete", "unpaid", "paused"]) {
      expect(checkDirectInvoiceAllowed({ ...clean, subscriptions: [{ id: "sub_1", status }] }).allowed).toBe(false);
    }
  });

  it("is blocked while the test clock is advancing or failed", () => {
    expect(checkDirectInvoiceAllowed({ ...clean, testClockStatus: "advancing" }).allowed).toBe(false);
    expect(checkDirectInvoiceAllowed({ ...clean, testClockStatus: "internal_failure" }).allowed).toBe(false);
  });

  it("is blocked by pending invoice items or an incomplete lookup", () => {
    expect(checkDirectInvoiceAllowed({ ...clean, pendingInvoiceItems: 1 }).allowed).toBe(false);
    expect(checkDirectInvoiceAllowed({ ...clean, lookupComplete: false }).allowed).toBe(false);
  });

  it("reports every blocker at once", () => {
    const decision = checkDirectInvoiceAllowed({
      ...clean,
      separatelyApproved: false,
      invoices: [{ id: "in_1", status: "paid" }],
      subscriptions: [{ id: "sub_1", status: "active" }],
    });
    expect(decision.blockers).toHaveLength(3);
  });
});
