// Offline service tests: an in-memory store and a fake Stripe port. No
// database connection and no Stripe request exist; every Stripe-shaped object
// below is synthetic.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/stripe", () => ({}));

import {
  applyCheckoutCompleted,
  getBillingView,
  startCheckout,
  type BillingContext,
  type BillingDeps,
  type BillingStore,
  type CasResult,
  type StripePort,
} from "@/modules/billing/service";
import { DEMO_PRICES } from "@/modules/billing/demo-pricing";

const NOW = new Date("2026-12-12T10:44:00Z");
const NOW_S = NOW.getTime() / 1000;
const SHIPMENT = "22222222-2222-4222-8222-222222222222";
const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const ENV = { BILLING_SIMULATED_TIME: "true", APP_BASE_URL: "https://arrivewhole.example.test" };

const pendingRow = (meter: "FULL" | "REDUCED") => ({
  meter, sentAt: null, firstAttemptAt: null, meterTimestamp: null, error: null, updatedAt: new Date("2026-12-12T09:00:00Z"),
});

function context(overrides: Partial<{ shipment: Partial<BillingContext["shipment"]>; customer: Partial<BillingContext["customer"]>; agreement: BillingContext["agreement"]; outbox: BillingContext["outbox"] }> = {}): BillingContext {
  return {
    shipment: {
      id: SHIPMENT, status: "RATED", createdAt: new Date("2026-12-12T09:30:15Z"),
      stripeSubscriptionId: null, billingPeriodStart: null, billingPeriodEnd: null, ...overrides.shipment,
    },
    agreement: overrides.agreement ?? { currency: "USD", fullRateCents: 400, reducedRateCents: 250 },
    customer: {
      id: CUSTOMER, name: "Synthetic Retail Co", stripeCustomerId: null, stripeTestClockId: null,
      paymentMethodSavedAt: null, shipmentCount: 1, ...overrides.customer,
    },
    rated: { full: 5, reduced: 2, review: 1 },
    outbox: overrides.outbox ?? [...Array.from({ length: 5 }, () => pendingRow("FULL")), ...Array.from({ length: 2 }, () => pendingRow("REDUCED"))],
    invoice: null,
  };
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

type Stored = { clock: string | null; customer: string | null; savedAt: Date | null; events: Set<string> };

function fakeStore(ctx: BillingContext | null, stored: Stored) {
  const cas = (key: "clock" | "customer", value: string): CasResult => {
    if (stored[key] === null) {
      stored[key] = value;
      return "SET";
    }
    return stored[key] === value ? "SAME" : "DIFFERENT";
  };
  const store: BillingStore = {
    loadContext: async () => ctx,
    setCustomerTestClock: async (_c, id) => cas("clock", id),
    setStripeCustomer: async (_c, id) => cas("customer", id),
    findCustomerByStripeId: async (cus) =>
      cus === "cus_ours" ? { id: CUSTOMER, paymentMethodSavedAt: stored.savedAt, shipmentIds: [SHIPMENT] } : null,
    isEventProcessed: async (id) => stored.events.has(id),
    recordCheckoutCompleted: async (eventId, _customerId, savedAt) => {
      if (stored.events.has(eventId)) return "DUPLICATE";
      stored.events.add(eventId);
      if (stored.savedAt !== null) return "ALREADY_SET";
      stored.savedAt = savedAt;
      return "SET";
    },
    recordEventOnly: async (eventId) => {
      const fresh = !stored.events.has(eventId);
      stored.events.add(eventId);
      return fresh;
    },
    findShipmentIdBySubscription: async () => null,
    // Usage methods are exercised in usage.test.ts.
    setSubscription: async () => {
      throw new Error("not used in checkout tests");
    },
    setBillingPeriod: async () => {
      throw new Error("not used in checkout tests");
    },
    listOutboxRows: async () => [],
    claimOutboxRow: async () => null,
    recordSendResult: async () => false,
    adoptOutboxRow: async () => false,
    markMetered: async () => false,
    createInvoiceRow: async () => {
      throw new Error("not used in checkout tests");
    },
    updateInvoiceForward: async () => undefined,
  };
  return store;
}

const meter = (kind: "FULL" | "REDUCED") => ({
  id: `mtr_${kind}`, status: "active", event_name: DEMO_PRICES[kind].meterEventName, display_name: DEMO_PRICES[kind].meterDisplayName,
  default_aggregation: { formula: "sum" }, customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" },
  value_settings: { event_payload_key: "value" },
});
const product = (kind: "FULL" | "REDUCED") => ({ id: DEMO_PRICES[kind].productId, name: DEMO_PRICES[kind].productName, active: true, metadata: { app: "arrivewhole" } });
const price = (kind: "FULL" | "REDUCED", amount = DEMO_PRICES[kind].unitAmountCents) => ({
  id: `price_${kind}`, active: true, currency: "usd", unit_amount: amount, type: "recurring", billing_scheme: "per_unit",
  lookup_key: DEMO_PRICES[kind].lookupKey, metadata: { app: "arrivewhole" }, product: DEMO_PRICES[kind].productId,
  recurring: { interval: "month", interval_count: 1, usage_type: "metered", meter: `mtr_${kind}` },
});

type World = {
  clocks: { id: string; name: string | null; created: number }[];
  customers: { id: string; metadata: Record<string, string> }[];
  sessions: { id: string; status: string; url: string | null; expires_at: number; metadata: Record<string, string> }[];
  reducedAmount: number;
  failCreate?: Record<string, unknown>;
  defaultPaymentMethod: string | null;
  setupIntent: { id: string; status: string; payment_method: string | null };
};

function fakeStripe(world: World) {
  const calls: { method: string; args: unknown[] }[] = [];
  const log = (method: string, args: unknown[]) => calls.push({ method, args });
  const maybeFail = (method: string) => {
    if (world.failCreate?.[method]) throw world.failCreate[method];
  };
  const stripe = {
    listAllMeters: async () => [meter("FULL"), meter("REDUCED")],
    retrieveProductOrNull: async (id: string) => (id === DEMO_PRICES.FULL.productId ? product("FULL") : product("REDUCED")),
    listPricesByLookupKey: async (key: string) => [key === DEMO_PRICES.FULL.lookupKey ? price("FULL") : price("REDUCED", world.reducedAmount)],
    listAllTestClocks: async () => world.clocks,
    retrieveTestClock: async (id: string) => world.clocks.find((c) => c.id === id) ?? { id, name: null, created: NOW_S },
    createTestClock: async (...args: unknown[]) => {
      log("createTestClock", args);
      maybeFail("createTestClock");
      return { id: "clock_new" };
    },
    listCustomersOnTestClock: async () => world.customers,
    createCustomerOnTestClock: async (...args: unknown[]) => {
      log("createCustomerOnTestClock", args);
      maybeFail("createCustomerOnTestClock");
      return { id: "cus_new" };
    },
    listCheckoutSessionsForCustomer: async () => world.sessions,
    expireCheckoutSession: async (...args: unknown[]) => {
      log("expireCheckoutSession", args);
      maybeFail("expireCheckoutSession");
      return {};
    },
    createCardSetupCheckoutSession: async (...args: unknown[]) => {
      log("createCardSetupCheckoutSession", args);
      maybeFail("createCardSetupCheckoutSession");
      const params = args[0] as { expiresAt: number };
      return { id: "cs_new", status: "open", url: "https://checkout.stripe.example.test/c/synthetic", expires_at: params.expiresAt };
    },
    retrieveCheckoutSessionWithSetupIntent: async (id: string) => ({
      id, mode: "setup", status: "complete", customer: "cus_ours", metadata: { arrivewhole_shipment_id: SHIPMENT }, setup_intent: world.setupIntent,
    }),
    retrieveCustomerOrNull: async () => ({ id: "cus_ours", invoice_settings: { default_payment_method: world.defaultPaymentMethod } }),
    setCustomerDefaultPaymentMethod: async (...args: unknown[]) => {
      log("setCustomerDefaultPaymentMethod", args);
      world.defaultPaymentMethod = args[1] as string;
      return { id: "cus_ours", invoice_settings: { default_payment_method: world.defaultPaymentMethod } };
    },
  };
  return { stripe: stripe as unknown as StripePort, calls };
}

let world: World;
let stored: Stored;

function deps(ctx: BillingContext | null = context(), env: Record<string, string | undefined> = ENV) {
  const { stripe, calls } = fakeStripe(world);
  const d: BillingDeps = { store: fakeStore(ctx, stored), stripe, now: () => NOW, env };
  return { d, calls };
}

const writes = (calls: { method: string }[]) => calls.map((c) => c.method);

beforeEach(() => {
  world = {
    clocks: [], customers: [], sessions: [], reducedAmount: 250, defaultPaymentMethod: null,
    setupIntent: { id: "seti_synthetic", status: "succeeded", payment_method: "pm_synthetic" },
  };
  stored = { clock: null, customer: null, savedAt: null, events: new Set() };
});

// ---------------------------------------------------------------------------
// Checkout preconditions: no Stripe call before they pass
// ---------------------------------------------------------------------------

describe("startCheckout preconditions", () => {
  it.each<[string, () => ReturnType<typeof deps>, number, string]>([
    ["unknown shipment", () => deps(null), 404, "NOT_FOUND"],
    ["simulated time off", () => deps(context(), { ...ENV, BILLING_SIMULATED_TIME: "false" }), 409, "SIMULATED_TIME_REQUIRED"],
    ["not RATED", () => deps(context({ shipment: { status: "APPROVED" } })), 409, "INVALID_STATE"],
    ["zero billable cartons", () => deps(context({ outbox: [] })), 409, "NOTHING_TO_BILL"],
    ["card already saved", () => deps(context({ customer: { paymentMethodSavedAt: NOW } })), 409, "CARD_ALREADY_SAVED"],
    ["shipment 30 days old", () => deps(context({ shipment: { createdAt: new Date(NOW.getTime() - 30 * 86_400_000) } })), 409, "INVALID_STATE"],
    ["agreement not at the sandbox prices", () => deps(context({ agreement: { currency: "USD", fullRateCents: 500, reducedRateCents: 250 } })), 422, "PRICING_MISMATCH"],
    ["no APP_BASE_URL", () => deps(context(), { BILLING_SIMULATED_TIME: "true" }), 500, "CONFIGURATION"],
  ])("%s", async (_name, make, status, code) => {
    const { d, calls } = make();
    const result = await startCheckout(SHIPMENT, d);
    expect(result).toMatchObject({ ok: false, status, code });
    expect(calls).toHaveLength(0);
  });

  it("several shipments on the customer: manual review, no Stripe call", async () => {
    const { d, calls } = deps(context({ customer: { shipmentCount: 2 } }));
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ status: 409, code: "MANUAL_REVIEW_REQUIRED", reason: "CUSTOMER_HAS_SEVERAL_SHIPMENTS" });
    expect(calls).toHaveLength(0);
  });

  it("live price mismatch: 422 and nothing is created", async () => {
    world.reducedAmount = 300;
    const { d, calls } = deps();
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ status: 422, code: "PRICING_MISMATCH" });
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Checkout: clock, customer, session
// ---------------------------------------------------------------------------

describe("startCheckout objects", () => {
  it("first call: creates clock, customer and session in order with the deterministic keys", async () => {
    const { d, calls } = deps();
    const result = await startCheckout(SHIPMENT, d);
    expect(result).toEqual({
      ok: true,
      status: 200,
      body: { url: "https://checkout.stripe.example.test/c/synthetic", expiresAt: "2026-12-12T11:30:00.000Z" },
    });
    expect(writes(calls)).toEqual(["createTestClock", "createCustomerOnTestClock", "createCardSetupCheckoutSession"]);
    expect(calls[0].args[1]).toEqual({ idempotencyKey: `aw-clock-${CUSTOMER}` });
    expect(calls[0].args[0]).toEqual({ name: `arrivewhole-${CUSTOMER}`, frozenTime: Date.parse("2026-12-12T09:30:00Z") / 1000 });
    expect(calls[1].args[1]).toEqual({ idempotencyKey: `aw-cus-${CUSTOMER}` });
    const session = calls[2].args[0] as { successUrl: string; cancelUrl: string; metadata: Record<string, string> };
    expect(session.successUrl).toBe(`https://arrivewhole.example.test/shipments/${SHIPMENT}?checkout=success`);
    expect(session.metadata.arrivewhole_shipment_id).toBe(SHIPMENT);
    expect(stored).toMatchObject({ clock: "clock_new", customer: "cus_new" });
  });

  it("a retry after an uncertain clock create adopts the clock found by lookup", async () => {
    world.clocks = [{ id: "clock_found", name: `arrivewhole-${CUSTOMER}`, created: NOW_S - 60 }];
    const { d, calls } = deps();
    await startCheckout(SHIPMENT, d);
    expect(writes(calls)).not.toContain("createTestClock");
    expect(stored.clock).toBe("clock_found");
  });

  it("two matching clocks: manual review, nothing created", async () => {
    world.clocks = [
      { id: "clock_a", name: `arrivewhole-${CUSTOMER}`, created: NOW_S },
      { id: "clock_b", name: `arrivewhole-${CUSTOMER}`, created: NOW_S },
    ];
    const { d, calls } = deps();
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ code: "MANUAL_REVIEW_REQUIRED", reason: "AMBIGUOUS_OBJECTS" });
    expect(calls).toHaveLength(0);
  });

  it("customer: create only inside clock.created + 23 h; never after", async () => {
    world.clocks = [{ id: "clock_old", name: `arrivewhole-${CUSTOMER}`, created: NOW_S - 23 * 3600 }];
    stored.clock = "clock_old";
    const { d, calls } = deps(context({ customer: { stripeTestClockId: "clock_old" } }));
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ code: "MANUAL_REVIEW_REQUIRED", reason: "CUSTOMER_WINDOW_EXPIRED" });
    expect(writes(calls)).toEqual([]);
  });

  it("two customers with our metadata on the clock: manual review, never the earliest", async () => {
    world.customers = [
      { id: "cus_a", metadata: { arrivewhole_customer_id: CUSTOMER } },
      { id: "cus_b", metadata: { arrivewhole_customer_id: CUSTOMER } },
    ];
    const { d, calls } = deps(context({ customer: { stripeTestClockId: "clock_x" } }));
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ reason: "AMBIGUOUS_OBJECTS" });
    expect(writes(calls)).toEqual([]);
    expect(stored.customer).toBeNull();
  });

  it("a stored customer must still be the only match on the clock", async () => {
    world.customers = [
      { id: "cus_ours", metadata: { arrivewhole_customer_id: CUSTOMER } },
      { id: "cus_extra", metadata: { arrivewhole_customer_id: CUSTOMER } },
    ];
    const { d, calls } = deps(context({ customer: { stripeTestClockId: "clock_x", stripeCustomerId: "cus_ours" } }));
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ reason: "AMBIGUOUS_OBJECTS" });
    expect(writes(calls)).toEqual([]);
  });

  it("a different id already stored (compare-and-set lost): manual review", async () => {
    stored.clock = "clock_other";
    const { d } = deps();
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ reason: "AMBIGUOUS_OBJECTS" });
  });

  const ready = () => {
    world.customers = [{ id: "cus_ours", metadata: { arrivewhole_customer_id: CUSTOMER } }];
    return deps(context({ customer: { stripeTestClockId: "clock_x", stripeCustomerId: "cus_ours" } }));
  };
  const session = (status: string, expiresIn: number, id = "cs_old") => ({
    id, status, url: status === "open" ? "https://checkout.stripe.example.test/c/old" : null, expires_at: NOW_S + expiresIn,
    metadata: { arrivewhole_shipment_id: SHIPMENT },
  });

  it("reuses an open session with more than 2 minutes left", async () => {
    world.sessions = [session("open", 600)];
    const { d, calls } = ready();
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ status: 200, body: { url: "https://checkout.stripe.example.test/c/old" } });
    expect(writes(calls)).toEqual([]);
  });

  it("expires an open session with 2 minutes or less left, then creates a new one", async () => {
    world.sessions = [session("open", 120)];
    const { d, calls } = ready();
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ status: 200 });
    expect(writes(calls)).toEqual(["expireCheckoutSession", "createCardSetupCheckoutSession"]);
  });

  it("a completed session waits for the webhook and creates nothing", async () => {
    world.sessions = [session("expired", -600, "cs_1"), session("complete", -60, "cs_2")];
    const { d, calls } = ready();
    expect(await startCheckout(SHIPMENT, d)).toEqual({ ok: true, status: 202, body: { state: "WAITING_FOR_CARD_WEBHOOK" } });
    expect(writes(calls)).toEqual([]);
  });

  it("two open sessions: manual review", async () => {
    world.sessions = [session("open", 600, "cs_1"), session("open", 900, "cs_2")];
    const { d } = ready();
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ reason: "AMBIGUOUS_OBJECTS" });
  });

  it("six sessions already: TOO_MANY_OBJECTS, no seventh", async () => {
    world.sessions = Array.from({ length: 6 }, (_, i) => session("expired", -600, `cs_${i}`));
    const { d, calls } = ready();
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ reason: "TOO_MANY_OBJECTS" });
    expect(writes(calls)).toEqual([]);
  });

  it("an expire that fails because the session completed waits for the webhook", async () => {
    world.sessions = [session("open", 60)];
    world.failCreate = { expireCheckoutSession: { type: "StripeInvalidRequestError", statusCode: 400, message: "not open" } };
    const { d, calls } = ready();
    const original = d.stripe.listCheckoutSessionsForCustomer;
    let reads = 0;
    d.stripe.listCheckoutSessionsForCustomer = (async (id: string) => {
      reads += 1;
      return reads === 1 ? original(id) : [session("complete", 60)];
    }) as StripePort["listCheckoutSessionsForCustomer"];
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ status: 202 });
    expect(writes(calls)).toEqual(["expireCheckoutSession"]);
  });
});

describe("startCheckout Stripe failures", () => {
  it("an uncertain create answers 503 and stores nothing", async () => {
    world.failCreate = { createTestClock: { type: "StripeAPIError", statusCode: 500, message: "boom" } };
    const { d } = deps();
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ status: 503, code: "STRIPE_UNCERTAIN" });
    expect(stored.clock).toBeNull();
  });

  it("HTTP 429 is uncertain too", async () => {
    world.failCreate = { createCustomerOnTestClock: { type: "StripeRateLimitError", statusCode: 429, message: "slow down" } };
    const { d } = deps();
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ status: 503, code: "STRIPE_UNCERTAIN" });
    expect(stored.customer).toBeNull();
  });

  it("a rejected create answers 502", async () => {
    world.failCreate = { createCardSetupCheckoutSession: { type: "StripeInvalidRequestError", statusCode: 400, message: "bad" } };
    const { d } = deps();
    expect(await startCheckout(SHIPMENT, d)).toMatchObject({ status: 502, code: "STRIPE_REJECTED" });
  });

  it("a concurrent same-key request answers CONCURRENT_REQUEST; other conflicts need review", async () => {
    world.failCreate = { createTestClock: { type: "StripeIdempotencyError", statusCode: 409, code: "idempotency_key_in_use", message: "in use" } };
    expect(await startCheckout(SHIPMENT, deps().d)).toMatchObject({ status: 409, code: "CONCURRENT_REQUEST" });
    world.failCreate = { createTestClock: { type: "StripeIdempotencyError", statusCode: 400, message: "params differ" } };
    expect(await startCheckout(SHIPMENT, deps().d)).toMatchObject({ code: "MANUAL_REVIEW_REQUIRED", reason: "IDEMPOTENCY_CONFLICT" });
  });

  it("a non-Stripe error is thrown (the route answers 500)", async () => {
    world.failCreate = { createTestClock: new Error("database down") };
    await expect(startCheckout(SHIPMENT, deps().d)).rejects.toThrow("database down");
  });
});

// ---------------------------------------------------------------------------
// checkout.session.completed
// ---------------------------------------------------------------------------

describe("applyCheckoutCompleted", () => {
  it("first verified completion: sets the default payment method, reads it back, records, saves the time", async () => {
    const { d, calls } = deps();
    expect(await applyCheckoutCompleted({ id: "evt_1", sessionId: "cs_1" }, d)).toEqual({ status: 200, body: { received: true } });
    expect(calls[0]).toEqual({
      method: "setCustomerDefaultPaymentMethod",
      args: ["cus_ours", "pm_synthetic", { idempotencyKey: `aw-pm-${CUSTOMER}` }],
    });
    expect(stored.savedAt).toEqual(NOW);
    expect(stored.events.has("evt_1")).toBe(true);
  });

  it("a delayed or duplicate completion never replaces the saved payment method", async () => {
    stored.savedAt = new Date("2026-12-12T10:00:00Z");
    world.setupIntent = { id: "seti_other", status: "succeeded", payment_method: "pm_other" };
    const { d, calls } = deps();
    expect((await applyCheckoutCompleted({ id: "evt_2", sessionId: "cs_2" }, d)).status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(stored.savedAt).toEqual(new Date("2026-12-12T10:00:00Z"));
    expect(stored.events.has("evt_2")).toBe(true);
  });

  it("a different default payment method already set is not replaced and the event is not consumed", async () => {
    world.defaultPaymentMethod = "pm_existing";
    const { d, calls } = deps();
    expect(await applyCheckoutCompleted({ id: "evt_3", sessionId: "cs_3" }, d)).toMatchObject({ status: 503 });
    expect(calls).toHaveLength(0);
    expect(stored.events.size).toBe(0);
    expect(stored.savedAt).toBeNull();
  });

  it("the same payment method already set (an earlier attempt landed): records without setting again", async () => {
    world.defaultPaymentMethod = "pm_synthetic";
    const { d, calls } = deps();
    expect((await applyCheckoutCompleted({ id: "evt_4", sessionId: "cs_4" }, d)).status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(stored.savedAt).toEqual(NOW);
  });

  it("a SetupIntent that has not succeeded is not applied and not recorded", async () => {
    world.setupIntent = { id: "seti_x", status: "requires_action", payment_method: null };
    const { d } = deps();
    expect(await applyCheckoutCompleted({ id: "evt_5", sessionId: "cs_5" }, d)).toMatchObject({ status: 503 });
    expect(stored.events.size).toBe(0);
  });

  it("another team's session is acknowledged and nothing is stored", async () => {
    const { d } = deps();
    d.stripe.retrieveCheckoutSessionWithSetupIntent = (async (id: string) => ({
      id, mode: "setup", status: "complete", customer: "cus_unknown", metadata: { arrivewhole_shipment_id: SHIPMENT }, setup_intent: world.setupIntent,
    })) as unknown as StripePort["retrieveCheckoutSessionWithSetupIntent"];
    expect(await applyCheckoutCompleted({ id: "evt_6", sessionId: "cs_6" }, d)).toEqual({ status: 200, body: { received: true } });
    expect(stored.events.size).toBe(0);
  });

  it("our customer but another shipment id is acknowledged and nothing is stored", async () => {
    const { d } = deps();
    d.stripe.retrieveCheckoutSessionWithSetupIntent = (async (id: string) => ({
      id, mode: "setup", status: "complete", customer: "cus_ours", metadata: { arrivewhole_shipment_id: "99999999-9999-4999-8999-999999999999" }, setup_intent: world.setupIntent,
    })) as unknown as StripePort["retrieveCheckoutSessionWithSetupIntent"];
    expect((await applyCheckoutCompleted({ id: "evt_7", sessionId: "cs_7" }, d)).status).toBe(200);
    expect(stored.events.size).toBe(0);
  });
});

describe("concurrent checkout completions (finding D)", () => {
  // A fake Stripe that keeps Stripe's idempotency rule: the same key with different
  // parameters is refused (StripeIdempotencyError). Both handlers read the customer
  // before either writes (a barrier), so both see no default payment method.
  function racingWorld() {
    let defaultPm: string | null = null;
    const keys = new Map<string, string>();
    let reads = 0;
    let release: () => void = () => {};
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    const intents: Record<string, { id: string; pm: string }> = { cs_A: { id: "seti_A", pm: "pm_A" }, cs_B: { id: "seti_B", pm: "pm_B" } };
    const sets: string[] = [];
    const stripe = {
      retrieveCheckoutSessionWithSetupIntent: async (id: string) => ({
        id, mode: "setup", status: "complete", customer: "cus_ours", metadata: { arrivewhole_shipment_id: SHIPMENT },
        setup_intent: { id: intents[id].id, status: "succeeded", payment_method: intents[id].pm },
      }),
      retrieveCustomerOrNull: async () => {
        const snapshot = defaultPm;
        reads += 1;
        if (reads === 2) release();
        await bothRead;
        return { id: "cus_ours", invoice_settings: { default_payment_method: snapshot } };
      },
      setCustomerDefaultPaymentMethod: async (_cus: string, pm: string, options: { idempotencyKey: string }) => {
        const previous = keys.get(options.idempotencyKey);
        if (previous !== undefined && previous !== pm) {
          throw { type: "StripeIdempotencyError", statusCode: 400, message: "Keys for idempotent requests can only be used with the same parameters" };
        }
        if (previous === undefined) {
          keys.set(options.idempotencyKey, pm);
          defaultPm = pm;
          sets.push(pm);
        }
        return { id: "cus_ours", invoice_settings: { default_payment_method: keys.get(options.idempotencyKey) } };
      },
    } as unknown as StripePort;
    return { stripe, sets, defaultPm: () => defaultPm };
  }

  it("two completions with different payment methods: exactly one is applied and recorded; the canonical one is never replaced", async () => {
    const race = racingWorld();
    const d: BillingDeps = { store: fakeStore(context(), stored), stripe: race.stripe, now: () => NOW, env: ENV };
    const [a, b] = await Promise.all([
      applyCheckoutCompleted({ id: "evt_A", sessionId: "cs_A" }, d),
      applyCheckoutCompleted({ id: "evt_B", sessionId: "cs_B" }, d),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 503]);
    const winner = a.status === 200 ? "A" : "B";
    expect(race.sets).toEqual([`pm_${winner}`]);
    expect(race.defaultPm()).toBe(`pm_${winner}`);
    expect([...stored.events]).toEqual([`evt_${winner}`]);
    expect(stored.savedAt).toEqual(NOW);
    expect((a.status === 503 ? a : b).body).toMatchObject({ code: "PAYMENT_METHOD_CONFLICT" });
  });

  it("the loser's redelivery after the winner was recorded is record-only and changes nothing", async () => {
    const race = racingWorld();
    const d: BillingDeps = { store: fakeStore(context(), stored), stripe: race.stripe, now: () => NOW, env: ENV };
    await Promise.all([
      applyCheckoutCompleted({ id: "evt_A", sessionId: "cs_A" }, d),
      applyCheckoutCompleted({ id: "evt_B", sessionId: "cs_B" }, d),
    ]);
    const canonical = race.defaultPm();
    const loser = canonical === "pm_A" ? { id: "evt_B", sessionId: "cs_B" } : { id: "evt_A", sessionId: "cs_A" };
    expect((await applyCheckoutCompleted(loser, d)).status).toBe(200);
    expect(race.defaultPm()).toBe(canonical);
    expect(race.sets).toHaveLength(1);
    expect(stored.events.has(loser.id)).toBe(true);
  });
});

describe("getBillingView", () => {
  it("returns the database-derived view", async () => {
    const { d, calls } = deps();
    const result = await getBillingView(SHIPMENT, d);
    expect(result).toMatchObject({ ok: true, view: { shipmentId: SHIPMENT, nextAction: "SAVE_CARD", simulatedTime: true, expectedSubtotalCents: 2500 } });
    expect(calls).toHaveLength(0);
  });

  it("unknown shipment: 404", async () => {
    expect(await getBillingView(SHIPMENT, deps(null).d)).toMatchObject({ ok: false, status: 404 });
  });
});
