// Offline adapter tests. The "stripe" package is replaced by a fake that only
// records calls: no request leaves the process and no Stripe object exists.
// The key is synthetic and built at runtime, so no key-shaped literal is
// committed.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkoutSessionCreate,
  closeClockAdvance,
  customerCreate,
  meterEventSend,
  subscriptionCreate,
  testClockCreate,
} from "@/modules/billing/keys";

const fake = vi.hoisted(() => {
  type Call = { method: string; args: unknown[] };
  const state = { calls: [] as Call[], constructed: [] as { config: unknown }[], pages: [] as unknown[][] };
  const record = (method: string) => async (...args: unknown[]) => {
    state.calls.push({ method, args });
    return { id: `${method}_result`, object: "synthetic" };
  };
  const list = (method: string) => (...args: unknown[]) => {
    state.calls.push({ method, args });
    const items = state.pages.flat();
    return {
      async *[Symbol.asyncIterator]() {
        for (const item of items) yield item;
      },
    };
  };
  class FakeStripe {
    static API_VERSION = "2026-11-18.endive";
    static webhooks = { constructEvent: () => ({}) };
    checkout = { sessions: { create: record("checkout.sessions.create"), list: list("checkout.sessions.list"), expire: record("checkout.sessions.expire") } };
    testHelpers = { testClocks: { create: record("testClocks.create"), advance: record("testClocks.advance") } };
    customers = { create: record("customers.create") };
    subscriptions = { create: record("subscriptions.create") };
    billing = { meterEvents: { create: record("meterEvents.create") } };
    constructor(_key: string, config: unknown) {
      state.constructed.push({ config });
    }
  }
  return { state, FakeStripe };
});

vi.mock("stripe", () => ({ default: fake.FakeStripe }));

const SYNTHETIC_TEST_KEY = ["sk", "test", "syntheticadaptertest0000"].join("_");
const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const SHIPMENT = "22222222-2222-4222-8222-222222222222";
const LINE = "33333333-3333-4333-8333-333333333333";
const PERIOD = { start: Date.parse("2026-12-01T00:00:00Z") / 1000, end: Date.parse("2027-01-01T00:00:00Z") / 1000 };

async function adapter() {
  vi.resetModules();
  return import("@/lib/stripe");
}

beforeEach(() => {
  fake.state.calls.length = 0;
  fake.state.constructed.length = 0;
  fake.state.pages = [];
  vi.stubEnv("STRIPE_SECRET_KEY", SYNTHETIC_TEST_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("client safety controls (unchanged)", () => {
  it("refuses a live-mode key before any client exists", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", ["sk", "live", "syntheticadaptertest0000"].join("_"));
    const stripe = await adapter();
    await expect(stripe.listCheckoutSessionsForCustomer("cus_synthetic1")).rejects.toThrow(/live-mode/);
    expect(fake.state.constructed).toHaveLength(0);
    expect(fake.state.calls).toHaveLength(0);
  });

  it("keeps the timeout and bounded SDK retries", async () => {
    const stripe = await adapter();
    await stripe.listCheckoutSessionsForCustomer("cus_synthetic1");
    expect(fake.state.constructed[0].config).toMatchObject({ maxNetworkRetries: 2, timeout: 20_000 });
  });

  it("refuses an empty or oversized idempotency key", async () => {
    const stripe = await adapter();
    await expect(stripe.createTestClock({ frozenTime: 1, name: "x" }, { idempotencyKey: "" })).rejects.toThrow();
    await expect(stripe.createTestClock({ frozenTime: 1, name: "x" }, { idempotencyKey: "k".repeat(256) })).rejects.toThrow();
    expect(fake.state.calls).toHaveLength(0);
  });
});

describe("listCheckoutSessionsForCustomer", () => {
  it("lists by customer, 100 per page, and collects every page", async () => {
    fake.state.pages = [[{ id: "cs_1" }, { id: "cs_2" }], [{ id: "cs_3" }]];
    const stripe = await adapter();
    const sessions = await stripe.listCheckoutSessionsForCustomer("cus_synthetic1");
    expect(sessions.map((s) => s.id)).toEqual(["cs_1", "cs_2", "cs_3"]);
    expect(fake.state.calls).toEqual([{ method: "checkout.sessions.list", args: [{ customer: "cus_synthetic1", limit: 100 }] }]);
  });

  it("refuses to guess past the collect limit", async () => {
    fake.state.pages = [Array.from({ length: 1000 }, (_, i) => ({ id: `cs_${i}` }))];
    const stripe = await adapter();
    await expect(stripe.listCheckoutSessionsForCustomer("cus_synthetic1")).rejects.toThrow(/refusing to guess/);
  });
});

describe("expireCheckoutSession", () => {
  it("expires exactly the given session", async () => {
    const stripe = await adapter();
    await stripe.expireCheckoutSession("cs_synthetic1");
    expect(fake.state.calls).toEqual([{ method: "checkout.sessions.expire", args: ["cs_synthetic1"] }]);
  });
});

describe("createCardSetupCheckoutSession", () => {
  const built = checkoutSessionCreate({
    shipmentId: SHIPMENT,
    stripeCustomerId: "cus_synthetic1",
    successUrl: "https://arrivewhole.example.test/shipments/x?checkout=success",
    cancelUrl: "https://arrivewhole.example.test/shipments/x?checkout=cancel",
    now: new Date("2026-12-12T10:44:00Z"),
  });

  it("sends the deterministic key and expires_at from keys.ts", async () => {
    const stripe = await adapter();
    await stripe.createCardSetupCheckoutSession(built.params, { idempotencyKey: built.idempotencyKey });
    const [params, options] = fake.state.calls[0].args as [Record<string, unknown>, Record<string, unknown>];
    expect(params).toMatchObject({
      mode: "setup",
      currency: "usd",
      allowed_payment_method_types: ["card"],
      customer: "cus_synthetic1",
      expires_at: built.params.expiresAt,
      metadata: built.params.metadata,
    });
    expect(options).toEqual({ idempotencyKey: `aw-cs-${SHIPMENT}-${built.windowStart}` });
  });

  it("is identical on a retry in the same window", async () => {
    const stripe = await adapter();
    await stripe.createCardSetupCheckoutSession(built.params, { idempotencyKey: built.idempotencyKey });
    await stripe.createCardSetupCheckoutSession(built.params, { idempotencyKey: built.idempotencyKey });
    expect(fake.state.calls[0].args).toEqual(fake.state.calls[1].args);
  });

  it("keeps the gate's call shape: no expiresAt, no expires_at", async () => {
    const stripe = await adapter();
    const gateParams = {
      customerId: built.params.customerId,
      successUrl: built.params.successUrl,
      cancelUrl: built.params.cancelUrl,
      metadata: built.params.metadata,
    };
    await stripe.createCardSetupCheckoutSession(gateParams, { idempotencyKey: "gate-key" });
    expect(fake.state.calls[0].args[0]).not.toHaveProperty("expires_at");
  });

  it("refuses a fractional or non-positive expiresAt", async () => {
    const stripe = await adapter();
    await expect(stripe.createCardSetupCheckoutSession({ ...built.params, expiresAt: 1.5 }, { idempotencyKey: "k" })).rejects.toThrow();
    await expect(stripe.createCardSetupCheckoutSession({ ...built.params, expiresAt: 0 }, { idempotencyKey: "k" })).rejects.toThrow();
    expect(fake.state.calls).toHaveLength(0);
  });
});

describe("create functions accept the keys.ts parameters and keys unchanged", () => {
  it("test clock, customer, subscription, meter event and clock advance", async () => {
    const stripe = await adapter();
    const clock = testClockCreate({ customerId: CUSTOMER, shipmentCreatedAt: new Date("2026-12-12T10:15:42Z") });
    const customer = customerCreate({ customerId: CUSTOMER, shipmentId: SHIPMENT, customerName: "Synthetic Retail Co", testClockId: "clock_synthetic1" });
    const sub = subscriptionCreate({ shipmentId: SHIPMENT, stripeCustomerId: "cus_synthetic1", priceIds: { full: "price_f", reduced: "price_r" } });
    const meter = meterEventSend({
      ratedLineId: LINE, meter: "FULL", stripeCustomerId: "cus_synthetic1",
      meterTimestamp: new Date((PERIOD.start + 1) * 1000), attempt: { kind: "FIRST" },
    });
    const advance = closeClockAdvance({ shipmentId: SHIPMENT, period: PERIOD });

    await stripe.createTestClock(clock.params, { idempotencyKey: clock.idempotencyKey });
    await stripe.createCustomerOnTestClock(customer.params, { idempotencyKey: customer.idempotencyKey });
    await stripe.createMeteredSubscription(sub.params, { idempotencyKey: sub.idempotencyKey });
    await stripe.createMeterEvent(meter.params, { idempotencyKey: meter.idempotencyKey });
    await stripe.advanceTestClock("clock_synthetic1", advance.frozenTime, { idempotencyKey: advance.idempotencyKey });

    expect(fake.state.calls).toEqual([
      { method: "testClocks.create", args: [{ frozen_time: clock.params.frozenTime, name: `arrivewhole-${CUSTOMER}` }, { idempotencyKey: `aw-clock-${CUSTOMER}` }] },
      {
        method: "customers.create",
        args: [{ name: "arrivewhole-Synthetic Retail Co", test_clock: "clock_synthetic1", metadata: customer.params.metadata }, { idempotencyKey: `aw-cus-${CUSTOMER}` }],
      },
      {
        method: "subscriptions.create",
        args: [
          {
            customer: "cus_synthetic1",
            items: [{ price: "price_f" }, { price: "price_r" }],
            billing_mode: { type: "flexible" },
            collection_method: "charge_automatically",
            metadata: sub.params.metadata,
          },
          { idempotencyKey: `aw-sub-${SHIPMENT}` },
        ],
      },
      {
        method: "meterEvents.create",
        args: [
          { event_name: "arrivewhole_full_carton", payload: { stripe_customer_id: "cus_synthetic1", value: "1" }, identifier: LINE, timestamp: PERIOD.start + 1 },
          { idempotencyKey: `aw-me-${LINE}` },
        ],
      },
      { method: "testClocks.advance", args: ["clock_synthetic1", { frozen_time: PERIOD.end + 60 }, { idempotencyKey: `aw-adv-close-${SHIPMENT}` }] },
    ]);
  });
});

describe("lib/stripe.ts stays the only Stripe SDK import", () => {
  it("no other source file imports the stripe package", () => {
    const root = join(import.meta.dirname, "..");
    const skip = new Set(["node_modules", ".next", "generated", ".git", ".stripe-gate"]);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (skip.has(name)) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name)) {
          const text = readFileSync(path, "utf8");
          if (/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']stripe["']/.test(text)) offenders.push(relative(root, path).split(sep).join("/"));
        }
      }
    };
    walk(root);
    expect(existsSync(join(root, "lib", "stripe.ts"))).toBe(true);
    expect(offenders.filter((file) => file !== "lib/stripe.ts" && file !== "lib/stripe.test.ts")).toEqual([]);
  });
});
