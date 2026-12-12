// Offline tests for send-usage and reconcile-usage. The in-memory store mirrors
// the section 8 claim SQL conditions; the fake Stripe port only records calls.
// Nothing here is evidence of real meter events.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/stripe", () => ({}));

import {
  reconcileUsage,
  sendUsage,
  type BillingContext,
  type BillingDeps,
  type BillingStore,
  type OutboxRecord,
  type StripePort,
} from "@/modules/billing/service";
import { DEMO_PRICES } from "@/modules/billing/demo-pricing";

const SHIPMENT = "22222222-2222-4222-8222-222222222222";
const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const START = Date.parse("2026-12-12T09:30:00Z") / 1000;
const END = Date.parse("2027-01-12T09:30:00Z") / 1000;
const ENV = { BILLING_SIMULATED_TIME: "true" };
const lineId = (i: number) => `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`;

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

type World = {
  now: Date;
  status: BillingContext["shipment"]["status"];
  subscriptionId: string | null;
  period: { start: Date; end: Date } | null;
  savedAt: Date | null;
  shipmentCount: number;
  rows: OutboxRecord[];
  customersOnClock: { id: string; metadata: Record<string, string> }[];
  subscriptions: { id: string; metadata: Record<string, string> }[];
  totals: { FULL: number; REDUCED: number };
  meterFailures: Record<number, unknown>;
  subscriptionFailure?: unknown;
  totalsFailure?: unknown;
  onSum?: () => void;
  onSend?: (identifier: string) => void;
  /** Simulates a slow claim: the clock moves this far after the claim's UPDATE ran. */
  claimDelayMs?: number;
  /** Overrides the identifier Stripe echoes back (finding A). */
  echoIdentifier?: (sent: string) => string | undefined;
  tokens: number;
};

let w: World;
const calls: { method: string; args: unknown[] }[] = [];
let sendIndex = 0;

function row(i: number, meter: "FULL" | "REDUCED", overrides: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    id: `44444444-4444-4444-8444-${String(i).padStart(12, "0")}`, ratedLineId: lineId(i), meter,
    sentAt: null, firstAttemptAt: null, meterTimestamp: null, error: null, updatedAt: new Date("2026-12-12T09:00:00Z"), ...overrides,
  };
}
const demoRows = () => [...[0, 1, 2, 3, 4].map((i) => row(i, "FULL")), ...[5, 6].map((i) => row(i, "REDUCED"))];
const stamp = new Date((START + 1) * 1000);
const ago = (seconds: number) => new Date(w.now.getTime() - seconds * 1000);

function context(): BillingContext {
  const full = w.rows.filter((r) => r.meter === "FULL").length;
  const reduced = w.rows.filter((r) => r.meter === "REDUCED").length;
  return {
    shipment: {
      id: SHIPMENT, status: w.status, createdAt: new Date("2026-12-12T09:30:15Z"), stripeSubscriptionId: w.subscriptionId,
      billingPeriodStart: w.period?.start ?? null, billingPeriodEnd: w.period?.end ?? null,
    },
    agreement: { currency: "USD", fullRateCents: 400, reducedRateCents: 250 },
    customer: {
      id: CUSTOMER, name: "Synthetic Retail Co", stripeCustomerId: "cus_ours", stripeTestClockId: "clock_ours",
      paymentMethodSavedAt: w.savedAt, shipmentCount: w.shipmentCount,
    },
    rated: { full, reduced, review: 1 },
    outbox: w.rows.map((r) => ({ ...r })),
    invoice: null,
  };
}

const store: BillingStore = {
  loadContext: async () => context(),
  setCustomerTestClock: async () => "SAME",
  setStripeCustomer: async () => "SAME",
  findCustomerByStripeId: async () => null,
  isEventProcessed: async () => false,
  recordCheckoutCompleted: async () => "SET",
  recordEventOnly: async () => true,
  findShipmentIdBySubscription: async () => null,
  setSubscription: async (_s, id) => {
    if (w.subscriptionId === null) {
      w.subscriptionId = id;
      return "SET";
    }
    return w.subscriptionId === id ? "SAME" : "DIFFERENT";
  },
  setBillingPeriod: async (_s, start, end) => {
    if (w.period === null) {
      w.period = { start, end };
      return "SET";
    }
    return w.period.start.getTime() === start.getTime() && w.period.end.getTime() === end.getTime() ? "SAME" : "DIFFERENT";
  },
  listOutboxRows: async () => w.rows.map((r) => ({ ...r })),
  claimOutboxRow: async (id, token, meterTimestamp) => {
    const r = w.rows.find((x) => x.id === id);
    if (!r) return null;
    const now = w.now;
    const ms = (d: Date) => now.getTime() - d.getTime();
    const eligible =
      r.sentAt === null &&
      (r.firstAttemptAt === null || ms(r.firstAttemptAt) < 23 * 3600 * 1000) &&
      (r.error === null || r.error.startsWith("UNCERTAIN:") || (r.error.startsWith("SENDING:") && ms(r.updatedAt) > 90_000));
    if (!eligible) return null;
    r.error = `SENDING: ${token}`;
    r.updatedAt = now;
    r.meterTimestamp = r.meterTimestamp ?? meterTimestamp;
    r.firstAttemptAt = r.firstAttemptAt ?? now;
    const claim = { claimedAt: now, firstAttempt: r.firstAttemptAt.getTime() === now.getTime(), firstAttemptAt: r.firstAttemptAt, meterTimestamp: r.meterTimestamp };
    if (w.claimDelayMs) w.now = new Date(w.now.getTime() + w.claimDelayMs);
    return claim;
  },
  recordSendResult: async (id, token, result) => {
    const r = w.rows.find((x) => x.id === id);
    if (!r || r.sentAt !== null || r.error !== `SENDING: ${token}`) return false;
    r.sentAt = result.sentAt;
    r.error = result.error;
    r.updatedAt = w.now;
    return true;
  },
  adoptOutboxRow: async (id, snapshot, sentAt, error) => {
    const r = w.rows.find((x) => x.id === id);
    if (!r || r.sentAt !== null || r.error !== snapshot.error || r.updatedAt.getTime() !== snapshot.updatedAt.getTime()) return false;
    r.sentAt = sentAt;
    r.error = error;
    r.updatedAt = w.now;
    return true;
  },
  markMetered: async () => {
    if (w.status !== "RATED") return false;
    w.status = "METERED";
    return true;
  },
  createInvoiceRow: async () => {
    throw new Error("not used in usage tests");
  },
  updateInvoiceForward: async () => undefined,
};

const meter = (kind: "FULL" | "REDUCED") => ({
  id: `mtr_${kind}`, status: "active", event_name: DEMO_PRICES[kind].meterEventName, display_name: DEMO_PRICES[kind].meterDisplayName,
  default_aggregation: { formula: "sum" }, customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" }, value_settings: { event_payload_key: "value" },
});
const price = (kind: "FULL" | "REDUCED") => ({
  id: `price_${kind}`, active: true, currency: "usd", unit_amount: DEMO_PRICES[kind].unitAmountCents, type: "recurring", billing_scheme: "per_unit",
  lookup_key: DEMO_PRICES[kind].lookupKey, metadata: { app: "arrivewhole" }, product: DEMO_PRICES[kind].productId,
  recurring: { interval: "month", interval_count: 1, usage_type: "metered", meter: `mtr_${kind}` },
});

const stripe = {
  listAllMeters: async () => [meter("FULL"), meter("REDUCED")],
  retrieveProductOrNull: async (id: string) => ({ id, name: id === DEMO_PRICES.FULL.productId ? DEMO_PRICES.FULL.productName : DEMO_PRICES.REDUCED.productName, active: true, metadata: { app: "arrivewhole" } }),
  listPricesByLookupKey: async (key: string) => [key === DEMO_PRICES.FULL.lookupKey ? price("FULL") : price("REDUCED")],
  listCustomersOnTestClock: async () => w.customersOnClock,
  listSubscriptionsForCustomer: async () => w.subscriptions,
  createMeteredSubscription: async (...args: unknown[]) => {
    calls.push({ method: "createMeteredSubscription", args });
    if (w.subscriptionFailure) throw w.subscriptionFailure;
    return { id: "sub_new" };
  },
  retrieveSubscription: async (id: string) => ({
    id, customer: "cus_ours", metadata: { arrivewhole_shipment_id: SHIPMENT },
    items: { data: [{ current_period_start: START, current_period_end: END }, { current_period_start: START, current_period_end: END }] },
  }),
  createMeterEvent: async (...args: unknown[]) => {
    calls.push({ method: "createMeterEvent", args });
    const index = sendIndex++;
    w.onSend?.((args[0] as { identifier: string }).identifier);
    if (w.meterFailures[index]) throw w.meterFailures[index];
    const sent = (args[0] as { identifier: string }).identifier;
    return { identifier: w.echoIdentifier ? w.echoIdentifier(sent) : sent };
  },
  sumMeterUsage: async (params: { meterId: string }) => {
    calls.push({ method: "sumMeterUsage", args: [params] });
    if (w.totalsFailure) throw w.totalsFailure;
    w.onSum?.();
    return params.meterId === "mtr_FULL" ? w.totals.FULL : w.totals.REDUCED;
  },
} as unknown as StripePort;

function deps(env: Record<string, string> = ENV): BillingDeps {
  return {
    store, stripe, env, now: () => w.now,
    newToken: () => `aaaaaaaa-bbbb-4ccc-8ddd-${String(++w.tokens).padStart(12, "0")}`,
  };
}

const meterCalls = () => calls.filter((c) => c.method === "createMeterEvent");
const uncertainErr = { type: "StripeAPIError", statusCode: 500, message: "boom" };
const rejectedErr = { type: "StripeInvalidRequestError", statusCode: 400, code: "duplicate", message: "dup" };

beforeEach(() => {
  calls.length = 0;
  sendIndex = 0;
  w = {
    now: new Date("2026-12-12T10:00:00Z"), status: "RATED", subscriptionId: null, period: null, savedAt: new Date("2026-12-12T09:50:00Z"),
    shipmentCount: 1, rows: demoRows(), customersOnClock: [{ id: "cus_ours", metadata: { arrivewhole_customer_id: CUSTOMER } }],
    subscriptions: [], totals: { FULL: 5, REDUCED: 2 }, meterFailures: {}, tokens: 0,
  };
});

// ---------------------------------------------------------------------------
// send-usage
// ---------------------------------------------------------------------------

describe("sendUsage preconditions", () => {
  it("METERED answers done without any Stripe call", async () => {
    w.status = "METERED";
    w.rows = w.rows.map((r) => ({ ...r, sentAt: ago(60), firstAttemptAt: ago(60), meterTimestamp: stamp }));
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ ok: true, body: { status: "METERED", done: true } });
    expect(calls).toHaveLength(0);
  });

  it.each<[string, () => void, number, string]>([
    ["card not saved", () => (w.savedAt = null), 409, "CARD_NOT_SAVED"],
    ["zero billable", () => (w.rows = []), 409, "NOTHING_TO_BILL"],
    ["not RATED", () => (w.status = "APPROVED"), 409, "INVALID_STATE"],
    ["several shipments", () => (w.shipmentCount = 2), 409, "MANUAL_REVIEW_REQUIRED"],
  ])("%s", async (_n, arrange, status, code) => {
    arrange();
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ ok: false, status, code });
    expect(calls).toHaveLength(0);
  });

  it("requires simulated time", async () => {
    expect(await sendUsage(SHIPMENT, deps({ BILLING_SIMULATED_TIME: "false" }))).toMatchObject({ code: "SIMULATED_TIME_REQUIRED" });
  });

  it("an ambiguous customer association stops before any subscription or usage", async () => {
    w.customersOnClock.push({ id: "cus_extra", metadata: { arrivewhole_customer_id: CUSTOMER } });
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ code: "MANUAL_REVIEW_REQUIRED", reason: "AMBIGUOUS_OBJECTS" });
    expect(calls).toHaveLength(0);
  });
});

describe("sendUsage subscription", () => {
  it("creates the subscription once with its key, stores it and the period, then sends all seven events", async () => {
    const result = await sendUsage(SHIPMENT, deps());
    expect(result).toMatchObject({ ok: true, body: { status: "METERED", done: true, counts: { total: 7, sent: 7, pending: 0, unresolved: 0, stale: 0 } } });
    const sub = calls.find((c) => c.method === "createMeteredSubscription");
    expect(sub?.args[1]).toEqual({ idempotencyKey: `aw-sub-${SHIPMENT}` });
    expect(w.subscriptionId).toBe("sub_new");
    expect(w.period).toEqual({ start: new Date(START * 1000), end: new Date(END * 1000) });
    expect(meterCalls()).toHaveLength(7);
    for (const [i, c] of meterCalls().entries()) {
      expect(c.args[0]).toMatchObject({ identifier: lineId(i), timestamp: START + 1, payload: { stripe_customer_id: "cus_ours", value: "1" } });
      expect(c.args[1]).toEqual({ idempotencyKey: `aw-me-${lineId(i)}` });
    }
    expect(w.rows.every((r) => r.meterTimestamp?.getTime() === stamp.getTime())).toBe(true);
  });

  it("adopts a subscription found by lookup instead of creating one", async () => {
    w.subscriptions = [{ id: "sub_found", metadata: { arrivewhole_shipment_id: SHIPMENT } }];
    await sendUsage(SHIPMENT, deps());
    expect(calls.some((c) => c.method === "createMeteredSubscription")).toBe(false);
    expect(w.subscriptionId).toBe("sub_found");
  });

  it("two subscriptions: manual review, no usage", async () => {
    w.subscriptions = [{ id: "sub_a", metadata: { arrivewhole_shipment_id: SHIPMENT } }, { id: "sub_b", metadata: { arrivewhole_shipment_id: SHIPMENT } }];
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ reason: "AMBIGUOUS_OBJECTS" });
    expect(meterCalls()).toHaveLength(0);
  });

  it("never creates a subscription after paymentMethodSavedAt + 23 h", async () => {
    w.savedAt = ago(23 * 3600);
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ reason: "SUBSCRIPTION_WINDOW_EXPIRED" });
    expect(calls).toHaveLength(0);
  });

  it("a rejected subscription create needs manual review", async () => {
    w.subscriptionFailure = rejectedErr;
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ code: "MANUAL_REVIEW_REQUIRED", reason: "SUBSCRIPTION_REJECTED" });
    expect(meterCalls()).toHaveLength(0);
  });

  it("an uncertain subscription create answers 503 and stores nothing", async () => {
    w.subscriptionFailure = uncertainErr;
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ status: 503, code: "STRIPE_UNCERTAIN" });
    expect(w.subscriptionId).toBeNull();
  });
});

describe("sendUsage meter events", () => {
  beforeEach(() => {
    w.subscriptionId = "sub_ours";
    w.period = { start: new Date(START * 1000), end: new Date(END * 1000) };
  });

  it("an uncertain send stops the call (503, progress kept); the retry re-attempts with a new key, same identifier and timestamp", async () => {
    w.meterFailures = { 2: uncertainErr };
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ status: 503, code: "STRIPE_UNCERTAIN" });
    expect(w.rows.filter((r) => r.sentAt !== null)).toHaveLength(2);
    const uncertain = w.rows[2];
    expect(uncertain.error).toMatch(/^UNCERTAIN: /);
    const firstAttemptAt = uncertain.firstAttemptAt;

    calls.length = 0;
    w.meterFailures = {};
    w.now = new Date(w.now.getTime() + 60_000);
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ ok: true, body: { done: true } });
    const retry = meterCalls().find((c) => (c.args[0] as { identifier: string }).identifier === lineId(2));
    expect(retry?.args[1]).toEqual({ idempotencyKey: `aw-me-${lineId(2)}-r${w.now.getTime() / 1000}` });
    expect(retry?.args[0]).toMatchObject({ identifier: lineId(2), timestamp: START + 1 });
    expect(w.rows[2].firstAttemptAt).toEqual(firstAttemptAt);
  });

  it("a 4xx marks REJECTED_OR_DUPLICATE, continues, and is never resent", async () => {
    w.meterFailures = { 0: rejectedErr };
    const first = await sendUsage(SHIPMENT, deps());
    expect(first).toMatchObject({ ok: true, body: { status: "RATED", done: false, counts: { sent: 6, unresolved: 1 } } });
    expect(w.rows[0].error).toMatch(/^REJECTED_OR_DUPLICATE: /);
    calls.length = 0;
    await sendUsage(SHIPMENT, deps());
    expect(meterCalls()).toHaveLength(0);
  });

  it("stale UNCERTAIN rows and active claims are skipped; expired claims are re-attempted", async () => {
    w.rows[0] = { ...w.rows[0], firstAttemptAt: ago(23 * 3600), meterTimestamp: stamp, error: "UNCERTAIN: old" };
    w.rows[1] = { ...w.rows[1], firstAttemptAt: ago(30), meterTimestamp: stamp, error: "SENDING: aaaaaaaa-bbbb-4ccc-8ddd-999999999999", updatedAt: ago(30) };
    w.rows[2] = { ...w.rows[2], firstAttemptAt: ago(300), meterTimestamp: stamp, error: "SENDING: aaaaaaaa-bbbb-4ccc-8ddd-999999999998", updatedAt: ago(200) };
    const result = await sendUsage(SHIPMENT, deps());
    const sentIds = meterCalls().map((c) => (c.args[0] as { identifier: string }).identifier);
    expect(sentIds).not.toContain(lineId(0));
    expect(sentIds).not.toContain(lineId(1));
    expect(sentIds).toContain(lineId(2));
    expect(result).toMatchObject({ ok: true, body: { done: false, counts: { stale: 1 }, retryAfterSeconds: 15 } });
    expect(w.rows[0].firstAttemptAt).toEqual(ago(23 * 3600));
  });

  it("a claim taken over during the send writes nothing for the old claim", async () => {
    w.onSend = (identifier) => {
      if (identifier === lineId(0)) w.rows[0].error = "SENDING: aaaaaaaa-bbbb-4ccc-8ddd-777777777777";
    };
    await sendUsage(SHIPMENT, deps());
    expect(w.rows[0]).toMatchObject({ sentAt: null, error: "SENDING: aaaaaaaa-bbbb-4ccc-8ddd-777777777777" });
  });

  it("finding A: a 2xx with an unexpected identifier is not SENT; the call stops with 503", async () => {
    w.echoIdentifier = (sent) => (sent === lineId(1) ? lineId(99) : sent);
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ status: 503, code: "STRIPE_UNCERTAIN" });
    expect(w.rows[0].sentAt).not.toBeNull();
    expect(w.rows[1]).toMatchObject({ sentAt: null, error: expect.stringMatching(/^UNCERTAIN: 2xx with an unexpected meter event identifier/) });
    expect(meterCalls()).toHaveLength(2);
    expect(w.status).toBe("RATED");
  });

  it("finding A: a 2xx without an identifier is not SENT either", async () => {
    w.echoIdentifier = () => undefined;
    await sendUsage(SHIPMENT, deps());
    expect(w.rows.every((r) => r.sentAt === null)).toBe(true);
    expect(w.rows[0].error).toMatch(/^UNCERTAIN: /);
  });

  it("finding B: a claim that returns after the 23-hour window closed does not send", async () => {
    const firstAttemptAt = ago(23 * 3600 - 5);
    w.rows = [{ ...w.rows[0], firstAttemptAt, meterTimestamp: stamp, error: "UNCERTAIN: lost", updatedAt: ago(600) }];
    w.claimDelayMs = 10_000;
    await sendUsage(SHIPMENT, deps());
    expect(meterCalls()).toHaveLength(0);
    expect(w.rows[0]).toMatchObject({ sentAt: null, error: expect.stringMatching(/^UNCERTAIN: submission window closed/) });
    expect(w.rows[0].firstAttemptAt).toBe(firstAttemptAt);
    expect(w.rows[0].meterTimestamp).toBe(stamp);
    calls.length = 0;
    w.claimDelayMs = 0;
    await sendUsage(SHIPMENT, deps());
    expect(meterCalls()).toHaveLength(0); // now stale: never resent
  });

  it("finding B: the boundary is exact (23 h - 1 ms sends; 23 h does not)", async () => {
    const base = { ...w.rows[0], meterTimestamp: stamp, error: "UNCERTAIN: lost", updatedAt: ago(600) };
    w.rows = [{ ...base, firstAttemptAt: ago(23 * 3600 - 1) }];
    w.claimDelayMs = 999;
    await sendUsage(SHIPMENT, deps());
    expect(meterCalls()).toHaveLength(1);

    calls.length = 0;
    w.status = "RATED"; // the first half sent the only row and moved the shipment to METERED
    w.now = new Date("2026-12-12T10:00:00Z");
    w.rows = [{ ...base, sentAt: null, firstAttemptAt: ago(23 * 3600 - 1) }];
    w.claimDelayMs = 1000;
    await sendUsage(SHIPMENT, deps());
    expect(meterCalls()).toHaveLength(0);
  });

  it("sends at most 25 events per call", async () => {
    w.rows = Array.from({ length: 30 }, (_, i) => row(i, "FULL"));
    const result = await sendUsage(SHIPMENT, deps());
    expect(meterCalls()).toHaveLength(25);
    expect(result).toMatchObject({ ok: true, body: { done: false, counts: { sent: 25, pending: 5 }, retryAfterSeconds: 2 } });
  });

  it("stops at the 20-second budget", async () => {
    w.onSend = () => (w.now = new Date(w.now.getTime() + 7_000));
    await sendUsage(SHIPMENT, deps());
    expect(meterCalls()).toHaveLength(3);
  });

  it("a stored meterTimestamp that differs from the period's is never overwritten (500)", async () => {
    w.rows[0] = { ...w.rows[0], firstAttemptAt: ago(60), meterTimestamp: new Date(stamp.getTime() + 1000), error: "UNCERTAIN: x" };
    await expect(sendUsage(SHIPMENT, deps())).rejects.toThrow(/never overwritten/);
    expect(meterCalls()).toHaveLength(0);
  });

  it("an authentication failure records nothing and answers 500", async () => {
    w.meterFailures = { 0: { type: "StripeAuthenticationError", statusCode: 401, message: "no" } };
    expect(await sendUsage(SHIPMENT, deps())).toMatchObject({ status: 500, code: "CONFIGURATION" });
    expect(w.rows[0].error).toMatch(/^SENDING: /);
    expect(w.rows[0].sentAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// reconcile-usage
// ---------------------------------------------------------------------------

describe("reconcileUsage", () => {
  beforeEach(() => {
    w.subscriptionId = "sub_ours";
    w.period = { start: new Date(START * 1000), end: new Date(END * 1000) };
    w.rows = w.rows.map((r) => ({ ...r, sentAt: ago(900), firstAttemptAt: ago(900), meterTimestamp: stamp, updatedAt: ago(900) }));
  });

  it("needs the subscription first", async () => {
    w.subscriptionId = null;
    w.period = null;
    expect(await reconcileUsage(SHIPMENT, deps())).toMatchObject({ status: 409, code: "INVALID_STATE" });
  });

  it("MATCH: queries the minute-aligned period window and changes nothing", async () => {
    w.status = "METERED";
    expect(await reconcileUsage(SHIPMENT, deps())).toEqual({
      ok: true, status: 200, body: { state: "MATCH", local: { full: 5, reduced: 2 }, stripe: { full: 5, reduced: 2 } },
    });
    const sum = calls.find((c) => c.method === "sumMeterUsage");
    expect(sum?.args[0]).toMatchObject({ customerId: "cus_ours", startTime: START, endTime: END });
    expect(meterCalls()).toHaveLength(0);
  });

  it("RESOLVED: adopts the unresolved snapshot rows and moves RATED to METERED", async () => {
    w.rows[4] = { ...w.rows[4], sentAt: null, error: "UNCERTAIN: lost" };
    w.rows[6] = { ...w.rows[6], sentAt: null, error: "REJECTED_OR_DUPLICATE: 400" };
    expect(await reconcileUsage(SHIPMENT, deps())).toMatchObject({ ok: true, body: { state: "RESOLVED", local: { full: 5, reduced: 2 } } });
    expect(w.rows[4]).toMatchObject({ error: expect.stringMatching(/^ADOPTED: /) });
    expect(w.rows[4].sentAt).not.toBeNull();
    expect(w.rows[6].error).toMatch(/^ADOPTED: /);
    expect(w.status).toBe("METERED");
  });

  it("overcount: 409 and nothing written for either meter", async () => {
    w.rows[4] = { ...w.rows[4], sentAt: null, error: "UNCERTAIN: lost" };
    w.totals = { FULL: 5, REDUCED: 3 };
    expect(await reconcileUsage(SHIPMENT, deps())).toMatchObject({ status: 409, code: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_OVERCOUNT" });
    expect(w.rows[4].error).toBe("UNCERTAIN: lost");
    expect(w.status).toBe("RATED");
  });

  it("a snapshot that changes while Stripe is asked: PENDING and nothing written", async () => {
    w.rows[4] = { ...w.rows[4], sentAt: null, error: "UNCERTAIN: lost" };
    w.onSum = () => {
      w.rows[4].error = "SENDING: aaaaaaaa-bbbb-4ccc-8ddd-555555555555";
      w.rows[4].updatedAt = w.now;
    };
    expect(await reconcileUsage(SHIPMENT, deps())).toMatchObject({ ok: true, body: { state: "PENDING", retryAfterSeconds: 15 } });
    expect(w.rows[4].sentAt).toBeNull();
  });

  it("stale submissions that totals do not prove: 409 STALE_SUBMISSIONS, never resent", async () => {
    w.rows[4] = { ...w.rows[4], sentAt: null, firstAttemptAt: ago(23 * 3600), error: "UNCERTAIN: old" };
    w.totals = { FULL: 4, REDUCED: 2 };
    expect(await reconcileUsage(SHIPMENT, deps())).toMatchObject({ status: 409, reason: "STALE_SUBMISSIONS" });
    expect(meterCalls()).toHaveLength(0);
  });

  it("fresh uncertain rows not yet counted, after the quiet period: SEND_AVAILABLE", async () => {
    w.rows[4] = { ...w.rows[4], sentAt: null, error: "UNCERTAIN: lost" };
    w.totals = { FULL: 4, REDUCED: 2 };
    expect(await reconcileUsage(SHIPMENT, deps())).toMatchObject({ ok: true, body: { state: "SEND_AVAILABLE" } });
  });

  it("a Stripe total that cannot be read answers 503 and writes nothing", async () => {
    w.rows[4] = { ...w.rows[4], sentAt: null, error: "UNCERTAIN: lost" };
    w.totalsFailure = uncertainErr;
    expect(await reconcileUsage(SHIPMENT, deps())).toMatchObject({ status: 503, code: "STRIPE_UNCERTAIN" });
    expect(w.rows[4].error).toBe("UNCERTAIN: lost");
  });

  it("an ambiguous customer association: manual review before asking for totals", async () => {
    w.customersOnClock.push({ id: "cus_extra", metadata: { arrivewhole_customer_id: CUSTOMER } });
    expect(await reconcileUsage(SHIPMENT, deps())).toMatchObject({ reason: "AMBIGUOUS_OBJECTS" });
    expect(calls.some((c) => c.method === "sumMeterUsage")).toBe(false);
  });
});
