// PostgreSQL integration tests for billing (docs/integration-tests.md). They
// run against the garvit-dev Neon branch only (integration/guard.ts), with the
// real Prisma stores and the real services. Stripe is an injected fake.
//
// Every row created here is an INTEGRATION-TEST FIXTURE tagged with this run's
// id: customer names `arrivewhole-int-<runId>-<n>`, source text
// "SIMULATED integration fixture <runId>", fake Stripe ids (cus_int_, clock_int_,
// sub_int_, in_int_, evt_int_). Any PAID or FAILED state they reach is
// simulated test state, never payment evidence. Nothing is deleted.
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

// Real adapters are replaced by modules that throw and record the attempt.
const blocked = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("@/lib/stripe", () => {
  const names = [
    "listAllMeters", "createSumMeter", "retrieveProductOrNull", "createProduct", "listPricesByLookupKey",
    "createMeteredMonthlyPrice", "createTestClock", "retrieveTestClock", "listAllTestClocks", "advanceTestClock",
    "createCustomerOnTestClock", "retrieveCustomerOrNull", "listCustomersOnTestClock", "setCustomerDefaultPaymentMethod",
    "createCardSetupCheckoutSession", "listCheckoutSessionsForCustomer", "expireCheckoutSession",
    "retrieveCheckoutSessionWithSetupIntent", "createMeteredSubscription", "listSubscriptionsForCustomer",
    "retrieveSubscription", "createMeterEvent", "sumMeterUsage", "listInvoicesForCustomer", "retrieveInvoice",
    "listInvoiceLines", "listInvoicePayments", "listChargesForCustomer", "listPendingInvoiceItems", "verifyWebhookEvent",
  ];
  const blockedModule: Record<string, unknown> = { STRIPE_API_VERSION: "blocked-in-integration-tests" };
  for (const name of names) {
    blockedModule[name] = () => {
      blocked.calls.push(`stripe.${name}`);
      throw new Error(`[integration] the real Stripe adapter was called: ${name}`);
    };
  }
  return blockedModule;
});
vi.mock("@/lib/openai", () => ({
  parseStructured: () => {
    blocked.calls.push("openai.parseStructured");
    throw new Error("[integration] the real OpenAI adapter was called");
  },
}));

import * as realStripe from "@/lib/stripe";
import { prisma } from "@/lib/db";
import { DEMO_PRICES } from "@/modules/billing/demo-pricing";
import {
  closePeriod,
  prismaBillingStore as store,
  reconcileUsage,
  sendUsage,
  type BillingDeps,
  type StripePort,
} from "@/modules/billing/service";
import { adoptedError, uncertainError } from "@/modules/billing/outbox-state";
import { applyInvoiceEvent, prismaInvoiceStore, type InvoiceEventInput } from "@/modules/invoices/service";
import type { PaymentEventDecision } from "@/modules/invoices/invoice-checks";

const RUN = randomUUID();
const SHORT = RUN.slice(0, 8);
const MAX_FIXTURES = 16;
let fixtureCount = 0;

// A one-month service period ending in the future, in whole seconds.
const PERIOD_START_S = Math.floor(Date.now() / 1000) - 3600;
const PERIOD_END_S = PERIOD_START_S + 31 * 86_400;
const PERIOD_START = new Date(PERIOD_START_S * 1000);
const PERIOD_END = new Date(PERIOD_END_S * 1000);
const STAMP = new Date((PERIOD_START_S + 1) * 1000);
const ENV = { BILLING_SIMULATED_TIME: "true" };

console.info(`[integration] runId ${RUN}`);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type Row = { id: string; ratedLineId: string; meter: "FULL" | "REDUCED" };
type Fixture = { n: number; tag: string; shipmentId: string; customerId: string; rows: Row[]; cus: string; clock: string; sub: string };

async function fixture(opts: { status?: "RATED" | "METERED"; billing?: boolean; card?: boolean; sent?: boolean } = {}): Promise<Fixture> {
  fixtureCount += 1;
  if (fixtureCount > MAX_FIXTURES) throw new Error("[integration] fixture budget of 16 shipments exceeded; stop and report.");
  const n = fixtureCount;
  const tag = `${SHORT}_${n}`;
  const ids = { cus: `cus_int_${tag}`, clock: `clock_int_${tag}`, sub: `sub_int_${tag}` };
  const agreement = await prisma.agreement.create({
    data: {
      currency: "USD", fullRateCents: 400, reducedRateCents: 250, shockLimitG: 5, tiltCounts: true,
      clauses: { note: `SIMULATED integration fixture ${RUN}` }, sourceText: `SIMULATED integration fixture ${RUN}`,
      status: "APPROVED", approvedAt: new Date(),
    },
    select: { id: true },
  });
  const customer = await prisma.customer.create({
    data: {
      name: `arrivewhole-int-${RUN}-${n}`,
      ...(opts.billing ? { stripeCustomerId: ids.cus, stripeTestClockId: ids.clock } : {}),
      paymentMethodSavedAt: opts.billing || opts.card ? new Date(Date.now() - 3_600_000) : null,
    },
    select: { id: true },
  });
  const shipment = await prisma.shipment.create({
    data: {
      agreementId: agreement.id, customerId: customer.id, status: opts.status ?? "RATED",
      ...(opts.billing ? { stripeSubscriptionId: ids.sub, billingPeriodStart: PERIOD_START, billingPeriodEnd: PERIOD_END } : {}),
    },
    select: { id: true },
  });
  const results = ["FULL", "FULL", "FULL", "FULL", "FULL", "REDUCED", "REDUCED", "REVIEW"] as const;
  const lines = await prisma.ratedLine.createManyAndReturn({
    data: results.map((result, i) => ({ shipmentId: shipment.id, cartonId: `SIM-INT-${tag}-${i}`, result, reason: `SIMULATED integration fixture ${RUN}` })),
    select: { id: true, result: true, cartonId: true },
  });
  lines.sort((a, b) => a.cartonId.localeCompare(b.cartonId));
  const billable = lines.filter((line) => line.result !== "REVIEW");
  const outbox = await prisma.outbox.createManyAndReturn({
    data: billable.map((line) => ({ ratedLineId: line.id, meter: line.result as "FULL" | "REDUCED" })),
    select: { id: true, ratedLineId: true, meter: true },
  });
  const order = new Map(billable.map((line, i) => [line.id, i]));
  outbox.sort((a, b) => (order.get(a.ratedLineId) ?? 0) - (order.get(b.ratedLineId) ?? 0));
  const f: Fixture = { n, tag, shipmentId: shipment.id, customerId: customer.id, rows: outbox, ...ids };
  if (opts.sent) for (const row of f.rows) await setRow(row.id, { sent: true, firstAgo: 900, updatedAgo: 900 });
  return f;
}

/** Sets one Outbox row's state with times relative to the database clock (no clock skew). */
async function setRow(
  id: string,
  s: { sent?: boolean; error?: string | null; firstAgo: number | null; updatedAgo: number; meterTimestamp?: Date | null },
): Promise<void> {
  const stamp = s.firstAgo === null ? null : (s.meterTimestamp ?? STAMP);
  await prisma.$executeRaw`
    UPDATE "Outbox"
       SET "sentAt" = CASE WHEN ${s.sent === true} THEN (now() AT TIME ZONE 'UTC') - (${s.updatedAgo}::int * interval '1 second') ELSE NULL END,
           "error" = ${s.sent ? null : (s.error ?? null)},
           "firstAttemptAt" = CASE WHEN ${s.firstAgo !== null} THEN (now() AT TIME ZONE 'UTC') - (${s.firstAgo ?? 0}::int * interval '1 second') ELSE NULL END,
           "meterTimestamp" = ${stamp}::timestamp(3),
           "updatedAt" = (now() AT TIME ZONE 'UTC') - (${s.updatedAgo}::int * interval '1 second')
     WHERE "id" = ${id}`;
}

const outboxRow = (id: string) => prisma.outbox.findUniqueOrThrow({ where: { id } });
const shipmentStatus = async (id: string) => (await prisma.shipment.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

// ---------------------------------------------------------------------------
// Fake Stripe (fixture data only; never payment evidence)
// ---------------------------------------------------------------------------

type FakeInvoice = { id: string; status: string; attempt_count: number; amount_paid: number; amount_remaining: number; automatically_finalizes_at: number | null };

function fakeStripe(f: Fixture, o: { totals?: { FULL: number; REDUCED: number }; clockFrozen?: number; invoices?: FakeInvoice[] } = {}) {
  const calls: string[] = [];
  const meter = (kind: "FULL" | "REDUCED") => ({
    id: `mtr_int_${kind}`, status: "active", event_name: DEMO_PRICES[kind].meterEventName, display_name: DEMO_PRICES[kind].meterDisplayName,
    default_aggregation: { formula: "sum" }, customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" }, value_settings: { event_payload_key: "value" },
  });
  const price = (kind: "FULL" | "REDUCED") => ({
    id: `price_int_${kind}`, active: true, currency: "usd", unit_amount: DEMO_PRICES[kind].unitAmountCents, type: "recurring",
    billing_scheme: "per_unit", lookup_key: DEMO_PRICES[kind].lookupKey, metadata: { app: "arrivewhole" }, product: DEMO_PRICES[kind].productId,
    recurring: { interval: "month", interval_count: 1, usage_type: "metered", meter: `mtr_int_${kind}` },
  });
  const invoice = (inv: FakeInvoice) => ({
    id: inv.id, customer: f.cus, status: inv.status, billing_reason: "subscription_cycle", currency: "usd", subtotal: 2500, total: 2500,
    amount_due: 2500, amount_paid: inv.amount_paid, amount_remaining: inv.amount_remaining, attempt_count: inv.attempt_count,
    automatically_finalizes_at: inv.automatically_finalizes_at, hosted_invoice_url: null, parent: { subscription_details: { subscription: f.sub } },
  });
  const port = {
    listAllMeters: async () => [meter("FULL"), meter("REDUCED")],
    retrieveProductOrNull: async (id: string) => ({
      id, name: id === DEMO_PRICES.FULL.productId ? DEMO_PRICES.FULL.productName : DEMO_PRICES.REDUCED.productName, active: true, metadata: { app: "arrivewhole" },
    }),
    listPricesByLookupKey: async (key: string) => [key === DEMO_PRICES.FULL.lookupKey ? price("FULL") : price("REDUCED")],
    listCustomersOnTestClock: async () => [{ id: f.cus, metadata: { arrivewhole_customer_id: f.customerId } }],
    createMeterEvent: async (params: { identifier: string }) => {
      calls.push(`createMeterEvent:${params.identifier}`);
      return { identifier: params.identifier };
    },
    sumMeterUsage: async (p: { meterId: string }) => (p.meterId === "mtr_int_FULL" ? (o.totals?.FULL ?? 5) : (o.totals?.REDUCED ?? 2)),
    retrieveTestClock: async () => ({ id: f.clock, name: `arrivewhole-${f.customerId}`, status: "ready", frozen_time: o.clockFrozen ?? PERIOD_START_S }),
    advanceTestClock: async () => {
      calls.push("advanceTestClock");
      return {};
    },
    listInvoicesForCustomer: async () => (o.invoices ?? []).map(invoice),
    retrieveInvoice: async (id: string) => invoice((o.invoices ?? []).find((i) => i.id === id) as FakeInvoice),
    listInvoiceLines: async () => [
      { id: "il_int_full", amount: 2000, currency: "usd", quantity: 5, pricing: { price_details: { price: "price_int_FULL" } }, period: { start: PERIOD_START_S, end: PERIOD_END_S } },
      { id: "il_int_reduced", amount: 500, currency: "usd", quantity: 2, pricing: { price_details: { price: "price_int_REDUCED" } }, period: { start: PERIOD_START_S, end: PERIOD_END_S } },
    ],
  } as unknown as StripePort;
  return { port, calls };
}

const deps = (stripe: StripePort): BillingDeps => ({ store, stripe, now: () => new Date(), env: ENV, newToken: () => randomUUID() });

// Synthetic payment-event inputs (fixtures, not real webhooks).
function eventInput(f: Fixture, inv: string, type: "invoice.paid" | "invoice.payment_failed", eventId: string, shipmentStatus: "INVOICED" | "FAILED" | "PAID", localStatus: string): InvoiceEventInput {
  const paid = type === "invoice.paid";
  return {
    event: { id: eventId, type },
    shipmentId: f.shipmentId,
    shipmentStatus,
    localInvoice: { stripeInvoiceId: inv, status: localStatus, totalCents: 2500 },
    expected: {
      stripeCustomerId: f.cus, stripeSubscriptionId: f.sub, period: { start: PERIOD_START_S, end: PERIOD_END_S },
      counts: { full: 5, reduced: 2 }, priceIds: { full: "price_int_FULL", reduced: "price_int_REDUCED" },
    },
    retrieved: {
      invoice: {
        id: inv, customer: f.cus, subscriptionId: f.sub, billing_reason: "subscription_cycle", status: paid ? "paid" : "open", currency: "usd",
        subtotal: 2500, total: 2500, amount_due: 2500, amount_paid: paid ? 2500 : 0, amount_remaining: paid ? 0 : 2500, attempt_count: 1,
        automatically_finalizes_at: null, hosted_invoice_url: null,
      },
      lines: [
        { id: "il_int_full", amount: 2000, currency: "usd", quantity: 5, priceId: "price_int_FULL", period: { start: PERIOD_START_S, end: PERIOD_END_S } },
        { id: "il_int_reduced", amount: 500, currency: "usd", quantity: 2, priceId: "price_int_REDUCED", period: { start: PERIOD_START_S, end: PERIOD_END_S } },
      ],
    },
  };
}

/** An INVOICED fixture with an open reconciled Invoice row, created through the real store. */
async function invoicedFixture(): Promise<{ f: Fixture; inv: string }> {
  const f = await fixture({ status: "METERED", billing: true, sent: true });
  const inv = `in_int_${f.tag}`;
  await store.createInvoiceRow({ shipmentId: f.shipmentId, stripeInvoiceId: inv, status: "draft", totalCents: 2500, amountRemainingCents: 2500, hostedUrl: null, reconciledAt: new Date() });
  await store.updateInvoiceForward(inv, "open", null);
  return { f, inv };
}

const evt = (label: string) => `evt_int_${SHORT}_${label}`;

afterAll(async () => {
  console.info(`[integration] fixtures created: ${fixtureCount} shipments (runId ${RUN})`);
  await prisma.$disconnect();
});

// ---------------------------------------------------------------------------
// 0. Isolation
// ---------------------------------------------------------------------------

describe("0. external API isolation", () => {
  it("the real Stripe adapter throws immediately and is recorded", () => {
    expect(() => realStripe.createMeterEvent({ eventName: "x", payload: {}, identifier: "x", timestamp: 1 }, { idempotencyKey: "x" })).toThrow(/real Stripe adapter/);
    expect(blocked.calls).toEqual(["stripe.createMeterEvent"]);
  });
});

// ---------------------------------------------------------------------------
// 1. Outbox claims and concurrent ownership
// ---------------------------------------------------------------------------

describe("1. PostgreSQL Outbox claims and concurrent ownership", () => {
  it("a first claim sets firstAttemptAt (= updatedAt) and meterTimestamp in UTC; an immediate reclaim is refused", async () => {
    const f = await fixture();
    const row = f.rows[0];
    const claim = await store.claimOutboxRow(row.id, randomUUID(), STAMP);
    expect(claim).not.toBeNull();
    expect(claim?.firstAttempt).toBe(true);
    expect(claim?.firstAttemptAt.getTime()).toBe(claim?.claimedAt.getTime());
    expect(claim?.meterTimestamp.getTime()).toBe(STAMP.getTime());
    expect(Math.abs((claim?.claimedAt.getTime() ?? 0) - Date.now())).toBeLessThan(120_000); // UTC, not shifted by a time zone
    expect(await store.claimOutboxRow(row.id, randomUUID(), STAMP)).toBeNull();

    // 10 concurrent claims on another row: exactly one owner.
    const target = f.rows[1];
    const tokens = Array.from({ length: 10 }, () => randomUUID());
    const claims = await Promise.all(tokens.map((token) => store.claimOutboxRow(target.id, token, STAMP)));
    const winners = tokens.filter((_, i) => claims[i] !== null);
    expect(winners).toHaveLength(1);
    expect((await outboxRow(target.id)).error).toBe(`SENDING: ${winners[0]}`);
  });

  it("send-usage end to end on real rows: 7 events sent once each with first-attempt keys, then METERED", async () => {
    const f = await fixture({ billing: true });
    const fake = fakeStripe(f);
    const result = await sendUsage(f.shipmentId, deps(fake.port));
    expect(result).toMatchObject({ ok: true, body: { status: "METERED", done: true, counts: { total: 7, sent: 7 } } });
    expect(fake.calls).toHaveLength(7);
    for (const row of f.rows) {
      const stored = await outboxRow(row.id);
      expect(stored.sentAt).not.toBeNull();
      expect(stored.error).toBeNull();
      expect(stored.meterTimestamp?.getTime()).toBe(STAMP.getTime());
    }
    expect(await shipmentStatus(f.shipmentId)).toBe("METERED");
  });
});

// ---------------------------------------------------------------------------
// 2. Claim expiry, takeover and stale-submission protection
// ---------------------------------------------------------------------------

describe("2. claim expiry, takeover and stale submissions", () => {
  it("an expired claim is taken over; the stale owner can never overwrite the newer result", async () => {
    const f = await fixture();
    const row = f.rows[0];
    const old = randomUUID();
    const first = await store.claimOutboxRow(row.id, old, STAMP);
    expect(first).not.toBeNull();
    await prisma.$executeRaw`UPDATE "Outbox" SET "updatedAt" = (now() AT TIME ZONE 'UTC') - interval '91 seconds' WHERE "id" = ${row.id}`;
    const fresh = randomUUID();
    const second = await store.claimOutboxRow(row.id, fresh, STAMP);
    expect(second).not.toBeNull();
    expect(second?.firstAttempt).toBe(false);
    expect(second?.firstAttemptAt.getTime()).toBe(first?.firstAttemptAt.getTime());
    expect(await store.recordSendResult(row.id, old, { sentAt: new Date(), error: null })).toBe(false);
    expect(await store.recordSendResult(row.id, fresh, { sentAt: new Date(), error: null })).toBe(true);
    expect(await store.recordSendResult(row.id, old, { sentAt: null, error: uncertainError("late") })).toBe(false);
    const stored = await outboxRow(row.id);
    expect(stored.sentAt).not.toBeNull();
    expect(stored.error).toBeNull();
  });

  it("stale, rejected, sent and actively claimed rows are never claimed; firstAttemptAt and meterTimestamp never change", async () => {
    const f = await fixture();
    const [stale, fresh, rejected, sent, active, expired] = f.rows;
    await setRow(stale.id, { error: "UNCERTAIN: x", firstAgo: 23 * 3600 + 60, updatedAgo: 600 });
    await setRow(fresh.id, { error: "UNCERTAIN: x", firstAgo: 23 * 3600 - 60, updatedAgo: 600 });
    await setRow(rejected.id, { error: "REJECTED_OR_DUPLICATE: 400", firstAgo: 600, updatedAgo: 600 });
    await setRow(sent.id, { sent: true, firstAgo: 600, updatedAgo: 600 });
    await setRow(active.id, { error: `SENDING: ${randomUUID()}`, firstAgo: 600, updatedAgo: 30 });
    await setRow(expired.id, { error: `SENDING: ${randomUUID()}`, firstAgo: 600, updatedAgo: 91 });
    const other = new Date(STAMP.getTime() + 60_000);

    expect(await store.claimOutboxRow(stale.id, randomUUID(), other)).toBeNull();
    expect(await store.claimOutboxRow(rejected.id, randomUUID(), other)).toBeNull();
    expect(await store.claimOutboxRow(sent.id, randomUUID(), other)).toBeNull();
    expect(await store.claimOutboxRow(active.id, randomUUID(), other)).toBeNull();

    const before = await outboxRow(fresh.id);
    const reclaim = await store.claimOutboxRow(fresh.id, randomUUID(), other);
    expect(reclaim).toMatchObject({ firstAttempt: false });
    const after = await outboxRow(fresh.id);
    expect(after.firstAttemptAt?.getTime()).toBe(before.firstAttemptAt?.getTime());
    expect(after.meterTimestamp?.getTime()).toBe(STAMP.getTime()); // COALESCE: the different value was not written

    expect(await store.claimOutboxRow(expired.id, randomUUID(), other)).not.toBeNull();
    const staleAfter = await outboxRow(stale.id);
    expect(staleAfter.error).toBe("UNCERTAIN: x");
  });
});

// ---------------------------------------------------------------------------
// 3. Compare-and-set operations
// ---------------------------------------------------------------------------

describe("3. compare-and-set writes", () => {
  it("clock, customer, subscription and period store once; a concurrent subscription race has one winner", async () => {
    const a = await fixture();
    const b = await fixture();
    expect(await store.setCustomerTestClock(a.customerId, `clock_int_${a.tag}_x`)).toBe("SET");
    expect(await store.setCustomerTestClock(a.customerId, `clock_int_${a.tag}_x`)).toBe("SAME");
    expect(await store.setCustomerTestClock(a.customerId, `clock_int_${a.tag}_y`)).toBe("DIFFERENT");
    expect(await store.setStripeCustomer(a.customerId, `cus_int_${a.tag}_x`)).toBe("SET");
    expect(await store.setStripeCustomer(a.customerId, `cus_int_${a.tag}_y`)).toBe("DIFFERENT");
    const customer = await prisma.customer.findUniqueOrThrow({ where: { id: a.customerId } });
    expect(customer).toMatchObject({ stripeTestClockId: `clock_int_${a.tag}_x`, stripeCustomerId: `cus_int_${a.tag}_x` });

    const results = await Promise.all([store.setSubscription(a.shipmentId, `sub_int_${a.tag}_A`), store.setSubscription(a.shipmentId, `sub_int_${a.tag}_B`)]);
    expect([...results].sort()).toEqual(["DIFFERENT", "SET"]);
    const winner = results[0] === "SET" ? `sub_int_${a.tag}_A` : `sub_int_${a.tag}_B`;
    expect((await prisma.shipment.findUniqueOrThrow({ where: { id: a.shipmentId } })).stripeSubscriptionId).toBe(winner);

    // The unique index: another shipment can never claim the same subscription.
    await expect(store.setSubscription(b.shipmentId, winner)).rejects.toThrow();
    expect((await prisma.shipment.findUniqueOrThrow({ where: { id: b.shipmentId } })).stripeSubscriptionId).toBeNull();

    expect(await store.setBillingPeriod(b.shipmentId, PERIOD_START, PERIOD_END)).toBe("SET");
    expect(await store.setBillingPeriod(b.shipmentId, PERIOD_START, PERIOD_END)).toBe("SAME");
    expect(await store.setBillingPeriod(b.shipmentId, PERIOD_START, new Date(PERIOD_END.getTime() + 1000))).toBe("DIFFERENT");
    expect(await store.markMetered(b.shipmentId)).toBe(true);
    expect(await store.markMetered(b.shipmentId)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. Snapshot-bound reconciliation adoption
// ---------------------------------------------------------------------------

describe("4. snapshot-bound adoption", () => {
  it("adopts only rows still in their snapshot state; an outdated snapshot cannot adopt a row updated again, even with the same error text", async () => {
    const f = await fixture({ billing: true });
    const [unchanged, sameText, otherText] = f.rows;
    for (const row of [unchanged, sameText, otherText]) await setRow(row.id, { error: "UNCERTAIN: 500 ", firstAgo: 1200, updatedAgo: 1200 });
    const snapshot = new Map((await store.listOutboxRows(f.shipmentId)).map((row) => [row.id, row]));

    // sameText: claimed and failed again with exactly the same error text after the snapshot.
    const t1 = randomUUID();
    expect(await store.claimOutboxRow(sameText.id, t1, STAMP)).not.toBeNull();
    expect(await store.recordSendResult(sameText.id, t1, { sentAt: null, error: "UNCERTAIN: 500 " })).toBe(true);
    expect((await outboxRow(sameText.id)).error).toBe((snapshot.get(sameText.id) as { error: string }).error);
    // otherText: claimed and failed again with another error.
    const t2 = randomUUID();
    await store.claimOutboxRow(otherText.id, t2, STAMP);
    await store.recordSendResult(otherText.id, t2, { sentAt: null, error: "UNCERTAIN: 503 " });

    const adopt = (id: string) => store.adoptOutboxRow(id, snapshot.get(id) as Parameters<typeof store.adoptOutboxRow>[1], new Date(), adoptedError("integration fixture"));
    expect(await adopt(unchanged.id)).toBe(true);
    expect(await adopt(sameText.id)).toBe(false);
    expect(await adopt(otherText.id)).toBe(false);
    expect((await outboxRow(unchanged.id)).error).toMatch(/^ADOPTED: /);
    expect((await outboxRow(sameText.id)).sentAt).toBeNull();
    expect((await outboxRow(otherText.id)).sentAt).toBeNull();
  });

  it("reconcile-usage on real rows: RESOLVED adopts the unresolved row and moves RATED to METERED", async () => {
    const f = await fixture({ billing: true, sent: true });
    await setRow(f.rows[4].id, { error: "UNCERTAIN: lost", firstAgo: 1200, updatedAgo: 900 });
    const result = await reconcileUsage(f.shipmentId, deps(fakeStripe(f, { totals: { FULL: 5, REDUCED: 2 } }).port));
    expect(result).toMatchObject({ ok: true, body: { state: "RESOLVED", local: { full: 5, reduced: 2 } } });
    expect((await outboxRow(f.rows[4].id)).error).toMatch(/^ADOPTED: /);
    expect(await shipmentStatus(f.shipmentId)).toBe("METERED");
  });

  it("reconcile-usage overcount: manual review and nothing written", async () => {
    const f = await fixture({ billing: true, sent: true });
    await setRow(f.rows[4].id, { error: "UNCERTAIN: lost", firstAgo: 1200, updatedAgo: 900 });
    const before = await store.listOutboxRows(f.shipmentId);
    const result = await reconcileUsage(f.shipmentId, deps(fakeStripe(f, { totals: { FULL: 6, REDUCED: 2 } }).port));
    expect(result).toMatchObject({ ok: false, code: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_OVERCOUNT" });
    expect(await store.listOutboxRows(f.shipmentId)).toEqual(before);
    expect(await shipmentStatus(f.shipmentId)).toBe("RATED");
  });
});

// ---------------------------------------------------------------------------
// 5. Invoice insertion and uniqueness
// ---------------------------------------------------------------------------

describe("5. invoice insertion and uniqueness", () => {
  it("two concurrent identical inserts store one row; a different invoice for the same shipment returns the stored one", async () => {
    const f = await fixture({ status: "METERED", billing: true, sent: true });
    const row = { shipmentId: f.shipmentId, stripeInvoiceId: `in_int_${f.tag}`, status: "draft", totalCents: 2500, amountRemainingCents: 2500, hostedUrl: null, reconciledAt: new Date() };
    const [a, b] = await Promise.all([store.createInvoiceRow(row), store.createInvoiceRow(row)]);
    expect(a.stripeInvoiceId).toBe(row.stripeInvoiceId);
    expect(b.stripeInvoiceId).toBe(row.stripeInvoiceId);
    expect(await prisma.invoice.count({ where: { shipmentId: f.shipmentId } })).toBe(1);
    expect(await shipmentStatus(f.shipmentId)).toBe("INVOICED");
    const other = await store.createInvoiceRow({ ...row, stripeInvoiceId: `in_int_${f.tag}_other` });
    expect(other.stripeInvoiceId).toBe(row.stripeInvoiceId);
    expect(await prisma.invoice.count({ where: { shipmentId: f.shipmentId } })).toBe(1);
  });

  it("close-period on real rows: one reconciled Invoice row and METERED to INVOICED", async () => {
    const f = await fixture({ status: "METERED", billing: true, sent: true });
    const inv = `in_int_${f.tag}`;
    const fake = fakeStripe(f, {
      clockFrozen: PERIOD_END_S + 60,
      invoices: [{ id: inv, status: "draft", attempt_count: 0, amount_paid: 0, amount_remaining: 2500, automatically_finalizes_at: PERIOD_END_S + 3600 }],
    });
    const result = await closePeriod(f.shipmentId, deps(fake.port));
    expect(result).toMatchObject({ ok: true, status: 200, body: { state: "INVOICE_RECONCILED", invoice: { stripeInvoiceId: inv, totalCents: 2500 } } });
    expect(fake.calls).not.toContain("advanceTestClock");
    const stored = await prisma.invoice.findUniqueOrThrow({ where: { shipmentId: f.shipmentId } });
    expect(stored).toMatchObject({ stripeInvoiceId: inv, status: "draft", totalCents: 2500, currency: "USD", amountPaidCents: 0, amountRemainingCents: 2500 });
    expect(stored.reconciledAt).not.toBeNull();
    expect(await shipmentStatus(f.shipmentId)).toBe("INVOICED");
  });
});

// ---------------------------------------------------------------------------
// 6. Transaction rollback
// ---------------------------------------------------------------------------

describe("6. transaction rollback", () => {
  it("an Invoice insert whose status move fails is rolled back (the insert itself ran)", async () => {
    const f = await fixture({ status: "RATED", billing: true, sent: true });
    const row = { shipmentId: f.shipmentId, stripeInvoiceId: `in_int_${f.tag}`, status: "draft", totalCents: 2500, amountRemainingCents: 2500, hostedUrl: null, reconciledAt: new Date() };
    // This message is thrown only after the insert reported one inserted row, inside the transaction.
    await expect(store.createInvoiceRow(row)).rejects.toThrow(/left METERED while its invoice was being stored/);
    expect(await prisma.invoice.count({ where: { stripeInvoiceId: row.stripeInvoiceId } })).toBe(0);
    expect(await shipmentStatus(f.shipmentId)).toBe("RATED");
  });

  it("a payment-event transaction that fails after recording the event is rolled back, including the ProcessedEvent row", async () => {
    const { f, inv } = await invoicedFixture();
    const eventId = evt("rollback");
    const tooLarge: PaymentEventDecision = {
      kind: "APPLY_PAID", httpStatus: 200, invoice: { status: "paid", amountPaidCents: 2_147_483_648, amountRemainingCents: 0 }, shipmentFrom: ["INVOICED", "FAILED"],
    };
    await expect(prismaInvoiceStore.applyInTransaction(eventId, f.shipmentId, inv, tooLarge)).rejects.toThrow();
    expect(await prisma.processedEvent.count({ where: { stripeEventId: eventId } })).toBe(0);
    expect(await prisma.invoice.findUniqueOrThrow({ where: { stripeInvoiceId: inv } })).toMatchObject({ status: "open", amountPaidCents: 0 });
    expect(await shipmentStatus(f.shipmentId)).toBe("INVOICED");
    // The same event id now records: the earlier insert was rolled back, not committed.
    const valid: PaymentEventDecision = { ...tooLarge, invoice: { status: "paid", amountPaidCents: 2500, amountRemainingCents: 0 } };
    expect(await prismaInvoiceStore.applyInTransaction(eventId, f.shipmentId, inv, valid)).toBe(true);
    expect(await prisma.processedEvent.count({ where: { stripeEventId: eventId } })).toBe(1);
    expect(await shipmentStatus(f.shipmentId)).toBe("PAID"); // simulated test state
  });
});

// ---------------------------------------------------------------------------
// 7. Duplicate event handling
// ---------------------------------------------------------------------------

describe("7. sequential and concurrent duplicate events", () => {
  it("checkout completions: duplicates change nothing; the first card-saved time is never replaced", async () => {
    const f = await fixture({ card: false });
    const t1 = new Date(Date.now() - 5000);
    const t2 = new Date(Date.now() - 4000);
    const t3 = new Date(Date.now() - 3000);
    const race = await Promise.all([
      store.recordCheckoutCompleted(evt("cs1"), f.customerId, t1),
      store.recordCheckoutCompleted(evt("cs2"), f.customerId, t2),
    ]);
    expect([...race].sort()).toEqual(["ALREADY_SET", "SET"]);
    const winnerTime = race[0] === "SET" ? t1 : t2;
    expect(await store.recordCheckoutCompleted(evt("cs1"), f.customerId, t3)).toBe("DUPLICATE");
    const same = await Promise.all([store.recordCheckoutCompleted(evt("cs3"), f.customerId, t3), store.recordCheckoutCompleted(evt("cs3"), f.customerId, t3)]);
    expect([...same].sort()).toEqual(["ALREADY_SET", "DUPLICATE"]);
    expect(await store.recordEventOnly(evt("cs3"))).toBe(false);
    const customer = await prisma.customer.findUniqueOrThrow({ where: { id: f.customerId } });
    expect(customer.paymentMethodSavedAt?.getTime()).toBe(winnerTime.getTime());
    expect(await prisma.processedEvent.count({ where: { stripeEventId: { in: [evt("cs1"), evt("cs2"), evt("cs3")] } } })).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// 8. Concurrent payment events
// ---------------------------------------------------------------------------

describe("8. concurrent payment events (simulated test state, not payment evidence)", () => {
  it("paid and failed together end PAID, consistently on the Shipment and the Invoice; a duplicate paid event applies once", async () => {
    const { f, inv } = await invoicedFixture();
    const paid = eventInput(f, inv, "invoice.paid", evt("p1"), "INVOICED", "open");
    const failed = eventInput(f, inv, "invoice.payment_failed", evt("f1"), "INVOICED", "open");
    const outcomes = await Promise.all([applyInvoiceEvent(paid), applyInvoiceEvent(failed), applyInvoiceEvent(paid)]);
    expect(outcomes.every((o) => o.status === 200)).toBe(true);
    expect(await shipmentStatus(f.shipmentId)).toBe("PAID");
    expect(await prisma.invoice.findUniqueOrThrow({ where: { stripeInvoiceId: inv } })).toMatchObject({ status: "paid", amountPaidCents: 2500, amountRemainingCents: 0 });
    expect(await prisma.processedEvent.count({ where: { stripeEventId: { in: [evt("p1"), evt("f1")] } } })).toBe(2);
  });

  it("FAILED becomes PAID for the same invoice, and PAID never regresses", async () => {
    const { f, inv } = await invoicedFixture();
    expect((await applyInvoiceEvent(eventInput(f, inv, "invoice.payment_failed", evt("f2"), "INVOICED", "open"))).status).toBe(200);
    expect(await shipmentStatus(f.shipmentId)).toBe("FAILED");
    expect(await prisma.invoice.findUniqueOrThrow({ where: { stripeInvoiceId: inv } })).toMatchObject({ status: "open", amountPaidCents: 0, amountRemainingCents: 2500 });
    expect((await applyInvoiceEvent(eventInput(f, inv, "invoice.paid", evt("p2"), "FAILED", "open"))).status).toBe(200);
    expect(await shipmentStatus(f.shipmentId)).toBe("PAID");
    // A failure applied directly after PAID (bypassing the decision layer) still changes nothing.
    const lateFailure: PaymentEventDecision = { kind: "APPLY_FAILED", httpStatus: 200, invoice: { status: "open", amountPaidCents: 0, amountRemainingCents: 2500 }, shipmentFrom: ["INVOICED"] };
    expect(await prismaInvoiceStore.applyInTransaction(evt("f3"), f.shipmentId, inv, lateFailure)).toBe(true);
    expect(await shipmentStatus(f.shipmentId)).toBe("PAID");
    expect(await prisma.invoice.findUniqueOrThrow({ where: { stripeInvoiceId: inv } })).toMatchObject({ status: "paid", amountPaidCents: 2500, amountRemainingCents: 0 });
  });
});

describe("9. run totals", () => {
  it("stayed within the fixture budget and never reached a real adapter", () => {
    expect(fixtureCount).toBe(MAX_FIXTURES);
    expect(blocked.calls).toEqual(["stripe.createMeterEvent"]); // only the deliberate probe in group 0
  });
});
