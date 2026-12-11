import { describe, expect, it } from "vitest";
import {
  CREATE_WINDOW_SECONDS,
  checkoutSessionCreate,
  closeClockAdvance,
  collectClockAdvance,
  customerCreate,
  decideAfterLookup,
  lookupMatchers,
  meterEventSend,
  resolveLookup,
  subscriptionCreate,
  testClockCreate,
} from "@/modules/billing/keys";

// Synthetic local ids and Stripe-shaped ids. None of them exists anywhere.
const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const SHIPMENT = "22222222-2222-4222-8222-222222222222";
const LINE_A = "33333333-3333-4333-8333-333333333333";
const LINE_B = "44444444-4444-4444-8444-444444444444";
const OTHER_SHIPMENT = "55555555-5555-4555-8555-555555555555";
const CUS = "cus_synthetic1";
const CLOCK = "clock_synthetic1";
const PRICES = { full: "price_syntheticfull", reduced: "price_syntheticreduced" };
const PERIOD = { start: Date.parse("2026-12-01T00:00:00Z") / 1000, end: Date.parse("2027-01-01T00:00:00Z") / 1000 };
const at = (iso: string) => new Date(iso);

describe("testClockCreate", () => {
  it("derives the key, name and frozen_time from stored values", () => {
    expect(testClockCreate({ customerId: CUSTOMER, shipmentCreatedAt: at("2026-12-12T10:15:42.5Z") })).toEqual({
      idempotencyKey: `aw-clock-${CUSTOMER}`,
      params: { name: `arrivewhole-${CUSTOMER}`, frozenTime: Date.parse("2026-12-12T10:15:00Z") / 1000 },
    });
  });

  it("is identical on every retry", () => {
    const a = testClockCreate({ customerId: CUSTOMER, shipmentCreatedAt: at("2026-12-12T10:15:42Z") });
    const b = testClockCreate({ customerId: CUSTOMER, shipmentCreatedAt: at("2026-12-12T10:15:42Z") });
    expect(a).toEqual(b);
  });

  it("refuses ids that are not lowercase UUIDs", () => {
    expect(() => testClockCreate({ customerId: "not-a-uuid", shipmentCreatedAt: at("2026-12-12T10:15:00Z") })).toThrow();
    const lettered = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    expect(() => testClockCreate({ customerId: lettered, shipmentCreatedAt: at("2026-12-12T10:15:00Z") })).not.toThrow();
    expect(() => testClockCreate({ customerId: lettered.toUpperCase(), shipmentCreatedAt: at("2026-12-12T10:15:00Z") })).toThrow();
  });
});

describe("customerCreate", () => {
  const input = { customerId: CUSTOMER, shipmentId: SHIPMENT, customerName: "Synthetic Retail Co", testClockId: CLOCK };

  it("prefixes the name and carries the agreed metadata", () => {
    expect(customerCreate(input)).toEqual({
      idempotencyKey: `aw-cus-${CUSTOMER}`,
      params: {
        name: "arrivewhole-Synthetic Retail Co",
        testClockId: CLOCK,
        metadata: { app: "arrivewhole", synthetic: "true", arrivewhole_customer_id: CUSTOMER, arrivewhole_shipment_id: SHIPMENT },
      },
    });
  });

  it("gives different customers different keys", () => {
    const other = customerCreate({ ...input, customerId: "66666666-6666-4666-8666-666666666666" });
    expect(other.idempotencyKey).not.toBe(customerCreate(input).idempotencyKey);
  });

  it("refuses unsafe names and non-clock ids", () => {
    expect(() => customerCreate({ ...input, customerName: "" })).toThrow();
    expect(() => customerCreate({ ...input, customerName: " padded" })).toThrow();
    expect(() => customerCreate({ ...input, customerName: "x".repeat(121) })).toThrow();
    expect(() => customerCreate({ ...input, customerName: "line\nbreak" })).toThrow();
    expect(() => customerCreate({ ...input, testClockId: "cus_wrongkind" })).toThrow();
  });
});

describe("checkoutSessionCreate", () => {
  const base = {
    shipmentId: SHIPMENT,
    stripeCustomerId: CUS,
    successUrl: "https://arrivewhole.example.test/shipments/x?checkout=success",
    cancelUrl: "https://arrivewhole.example.test/shipments/x?checkout=cancel",
  };

  it("keys on the shipment and the 30-minute window start", () => {
    const r = checkoutSessionCreate({ ...base, now: at("2026-12-12T10:44:00Z") });
    const windowStart = Date.parse("2026-12-12T10:30:00Z") / 1000;
    expect(r.windowStart).toBe(windowStart);
    expect(r.idempotencyKey).toBe(`aw-cs-${SHIPMENT}-${windowStart}`);
    expect(r.params.expiresAt).toBe(windowStart + 3600);
    expect(r.params.metadata).toEqual({ app: "arrivewhole", synthetic: "true", arrivewhole_shipment_id: SHIPMENT });
  });

  it("sends the identical request for every call in one window", () => {
    expect(checkoutSessionCreate({ ...base, now: at("2026-12-12T10:30:00Z") })).toEqual(
      checkoutSessionCreate({ ...base, now: at("2026-12-12T10:59:59Z") }),
    );
  });

  it("uses a new key in the next window", () => {
    const a = checkoutSessionCreate({ ...base, now: at("2026-12-12T10:59:59Z") });
    const b = checkoutSessionCreate({ ...base, now: at("2026-12-12T11:00:00Z") });
    expect(a.idempotencyKey).not.toBe(b.idempotencyKey);
  });

  it("refuses bad customer ids and URLs", () => {
    const now = at("2026-12-12T10:44:00Z");
    expect(() => checkoutSessionCreate({ ...base, now, stripeCustomerId: "clock_x" })).toThrow();
    expect(() => checkoutSessionCreate({ ...base, now, successUrl: "/relative" })).toThrow();
    expect(() => checkoutSessionCreate({ ...base, now, cancelUrl: "javascript:alert(1)" })).toThrow();
    expect(() => checkoutSessionCreate({ ...base, now, successUrl: "https://user:pass@example.test/" })).toThrow();
  });
});

describe("subscriptionCreate", () => {
  it("uses one key per shipment and the two prices in a fixed order", () => {
    expect(subscriptionCreate({ shipmentId: SHIPMENT, stripeCustomerId: CUS, priceIds: PRICES })).toEqual({
      idempotencyKey: `aw-sub-${SHIPMENT}`,
      params: {
        customerId: CUS,
        priceIds: [PRICES.full, PRICES.reduced],
        metadata: { app: "arrivewhole", synthetic: "true", arrivewhole_shipment_id: SHIPMENT },
      },
    });
  });

  it("refuses identical or malformed price ids", () => {
    expect(() => subscriptionCreate({ shipmentId: SHIPMENT, stripeCustomerId: CUS, priceIds: { full: PRICES.full, reduced: PRICES.full } })).toThrow();
    expect(() => subscriptionCreate({ shipmentId: SHIPMENT, stripeCustomerId: CUS, priceIds: { full: "prod_x", reduced: PRICES.reduced } })).toThrow();
  });
});

describe("meterEventSend", () => {
  const meterTimestamp = new Date((PERIOD.start + 1) * 1000);
  const first = { ratedLineId: LINE_A, meter: "FULL" as const, stripeCustomerId: CUS, meterTimestamp, attempt: { kind: "FIRST" as const } };

  it("first attempt: key aw-me-<ratedLineId>, identifier = RatedLine.id, stored timestamp", () => {
    expect(meterEventSend(first)).toEqual({
      idempotencyKey: `aw-me-${LINE_A}`,
      params: {
        eventName: "arrivewhole_full_carton",
        payload: { stripe_customer_id: CUS, value: "1" },
        identifier: LINE_A,
        timestamp: PERIOD.start + 1,
      },
    });
  });

  it("re-attempt: a new key from the claim time, but the same identifier and timestamp", () => {
    const claimedAt = at("2026-12-12T11:00:07.900Z");
    const retry = meterEventSend({ ...first, attempt: { kind: "RE_ATTEMPT", claimedAt } });
    expect(retry.idempotencyKey).toBe(`aw-me-${LINE_A}-r${Date.parse("2026-12-12T11:00:07Z") / 1000}`);
    expect(retry.params).toEqual(meterEventSend(first).params);
  });

  it("uses the REDUCED meter for REDUCED rows and differs per rated line", () => {
    const reduced = meterEventSend({ ...first, ratedLineId: LINE_B, meter: "REDUCED" });
    expect(reduced.params.eventName).toBe("arrivewhole_reduced_carton");
    expect(reduced.idempotencyKey).not.toBe(meterEventSend(first).idempotencyKey);
  });

  it("refuses REVIEW, fractional timestamps and bad ids", () => {
    expect(() => meterEventSend({ ...first, meter: "REVIEW" as never })).toThrow();
    expect(() => meterEventSend({ ...first, meterTimestamp: new Date(meterTimestamp.getTime() + 1) })).toThrow();
    expect(() => meterEventSend({ ...first, ratedLineId: "line-1" })).toThrow();
    expect(() => meterEventSend({ ...first, stripeCustomerId: "acct_1" })).toThrow();
  });
});

describe("clock advances", () => {
  it("close: aw-adv-close-<shipmentId> to period end + 60", () => {
    expect(closeClockAdvance({ shipmentId: SHIPMENT, period: PERIOD })).toEqual({
      idempotencyKey: `aw-adv-close-${SHIPMENT}`,
      frozenTime: PERIOD.end + 60,
    });
  });

  it("collect: aw-adv-collect-<shipmentId> to period end + 3900", () => {
    expect(collectClockAdvance({ shipmentId: SHIPMENT, period: PERIOD })).toEqual({
      idempotencyKey: `aw-adv-collect-${SHIPMENT}`,
      frozenTime: PERIOD.end + 3900,
    });
  });

  it("refuses an invalid period", () => {
    expect(() => closeClockAdvance({ shipmentId: SHIPMENT, period: { start: PERIOD.end, end: PERIOD.start } })).toThrow();
  });
});

describe("resolveLookup", () => {
  it("none, one or several (duplicates from paging count once)", () => {
    expect(resolveLookup([])).toEqual({ kind: "NONE" });
    expect(resolveLookup([{ id: "cus_a" }, { id: "cus_a" }])).toEqual({ kind: "ONE", id: "cus_a" });
    expect(resolveLookup([{ id: "cus_b" }, { id: "cus_a" }])).toEqual({ kind: "SEVERAL", ids: ["cus_a", "cus_b"] });
  });
});

describe("decideAfterLookup", () => {
  const now = at("2026-12-12T12:00:00Z");
  const nowSeconds = Date.parse("2026-12-12T12:00:00Z") / 1000;

  it("adopts exactly one match for every object kind", () => {
    for (const object of ["TEST_CLOCK", "CUSTOMER", "SUBSCRIPTION"] as const) {
      expect(decideAfterLookup({ object, lookup: { kind: "ONE", id: "x_1" }, now, windowAnchor: null })).toEqual({ kind: "ADOPT", id: "x_1" });
    }
  });

  it("never picks one of several matches", () => {
    for (const object of ["TEST_CLOCK", "CUSTOMER", "SUBSCRIPTION"] as const) {
      expect(decideAfterLookup({ object, lookup: { kind: "SEVERAL", ids: ["a", "b"] }, now, windowAnchor: nowSeconds })).toEqual({
        kind: "MANUAL_REVIEW_REQUIRED",
        reason: "AMBIGUOUS_OBJECTS",
      });
    }
  });

  it("creates a test clock after an empty lookup", () => {
    expect(decideAfterLookup({ object: "TEST_CLOCK", lookup: { kind: "NONE" }, now })).toEqual({ kind: "CREATE" });
  });

  it("creates a customer only before clock.created + 23 h", () => {
    const decide = (anchor: number) => decideAfterLookup({ object: "CUSTOMER", lookup: { kind: "NONE" }, now, windowAnchor: anchor });
    expect(decide(nowSeconds - CREATE_WINDOW_SECONDS + 1)).toEqual({ kind: "CREATE" });
    expect(decide(nowSeconds - CREATE_WINDOW_SECONDS)).toEqual({ kind: "MANUAL_REVIEW_REQUIRED", reason: "CUSTOMER_WINDOW_EXPIRED" });
  });

  it("creates a subscription only before paymentMethodSavedAt + 23 h", () => {
    const decide = (anchor: Date) => decideAfterLookup({ object: "SUBSCRIPTION", lookup: { kind: "NONE" }, now, windowAnchor: anchor });
    expect(decide(new Date((nowSeconds - CREATE_WINDOW_SECONDS + 1) * 1000))).toEqual({ kind: "CREATE" });
    expect(decide(new Date((nowSeconds - CREATE_WINDOW_SECONDS) * 1000))).toEqual({
      kind: "MANUAL_REVIEW_REQUIRED",
      reason: "SUBSCRIPTION_WINDOW_EXPIRED",
    });
  });

  it("never treats an empty lookup as proof when the window cannot be shown open", () => {
    expect(decideAfterLookup({ object: "CUSTOMER", lookup: { kind: "NONE" }, now, windowAnchor: null })).toMatchObject({
      kind: "MANUAL_REVIEW_REQUIRED",
    });
    expect(decideAfterLookup({ object: "SUBSCRIPTION", lookup: { kind: "NONE" }, now })).toMatchObject({
      kind: "MANUAL_REVIEW_REQUIRED",
    });
    expect(() => decideAfterLookup({ object: "CUSTOMER", lookup: { kind: "NONE" }, now, windowAnchor: 1.5 })).toThrow();
  });
});

describe("lookupMatchers", () => {
  it("match exactly on name or metadata id", () => {
    expect(lookupMatchers.testClock(CUSTOMER)({ name: `arrivewhole-${CUSTOMER}` })).toBe(true);
    expect(lookupMatchers.testClock(CUSTOMER)({ name: `arrivewhole-${CUSTOMER}-x` })).toBe(false);
    expect(lookupMatchers.customer(CUSTOMER)({ metadata: { arrivewhole_customer_id: CUSTOMER } })).toBe(true);
    expect(lookupMatchers.customer(CUSTOMER)({ metadata: null })).toBe(false);
    expect(lookupMatchers.shipmentObject(SHIPMENT)({ metadata: { arrivewhole_shipment_id: OTHER_SHIPMENT } })).toBe(false);
    expect(lookupMatchers.shipmentObject(SHIPMENT)({ metadata: { arrivewhole_shipment_id: SHIPMENT } })).toBe(true);
  });
});
