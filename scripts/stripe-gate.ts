// Isolated Stripe sandbox gate for FR5-FR8. No database, no app routes.
// Procedure, expectations and recovery rules: docs/stripe-gate-runbook.md.
//
//   node --env-file=.env scripts/stripe-gate.ts <command> --run <run-id> [options]
//
// Commands (in order):
//   start --scenario success|decline   test clock + synthetic customer
//   checkout                           prints a Checkout (setup mode) URL
//   confirm-card                       reads the completed session from Stripe, sets the default card
//   subscribe                          metered subscription on the two fixed prices
//   send-usage [--resend-duplicates] [--invalid-probe]
//   check-usage [--wait <seconds>]     meter totals vs accepted events
//   close                              advance the clock past period end, reconcile the draft invoice
//   collect                            advance to finalization, read the payment outcome back
//   webhooks                           verified webhook receipts recorded by the local receiver
//   replay-local --event <evt_id> [--tamper]   LOCAL replay of a captured delivery
//   status                             prints the run state
//   unlock --confirm                   removes a stale lock left by a crashed command
//
// Every result printed here comes from Stripe responses or from the local
// receiver's verified deliveries. Nothing is assumed or simulated.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as stripe from "../lib/stripe.ts";
import { classifyStripeError, describeError, redactSecrets } from "../lib/stripe-safety.ts";
import {
  ARRIVEWHOLE_METADATA,
  BILLABLE_KINDS,
  DEMO_PRICES,
  STRIPE_CURRENCY,
  checkAgreementMatchesDemoPricing,
  checkMeter,
  checkPrice,
  checkProduct,
  type BillableKind,
} from "../modules/billing/demo-pricing.ts";
import {
  billingEventTimestamp,
  buildMeterEventParams,
  ceilToMinute,
  floorToMinute,
  timestampWindowProblem,
} from "../modules/billing/meter-events.ts";
import {
  assessCollection,
  compareUsage,
  expectedSubtotalCents,
  reconcileInvoiceLines,
  type ChargeSnapshot,
  type Counts,
  type InvoiceLineSnapshot,
  type InvoiceSnapshot,
} from "../modules/billing/reconcile.ts";
import { GateStepFailed, ManualRecoveryRequired, runCreateStep } from "./gate/create-step.ts";
import {
  addObservation,
  assertRunId,
  createGateStore,
  newGateState,
  type GateState,
  type MeterEventRecord,
  type Scenario,
} from "./gate/state.ts";
import { isWebhookRecord, type GateWebhookRecord } from "./gate/webhook-store.ts";

const STORE_DIR = resolve(import.meta.dirname, "..", ".stripe-gate");
const RECEIVER_PORT = Number(process.env.GATE_RECEIVER_PORT ?? "4243");
const store = createGateStore(STORE_DIR);

/** The synthetic approved agreement for the gate. Checked against DEMO_PRICES (fail closed). */
const SYNTHETIC_AGREEMENT = { currency: "USD", fullRateCents: 400, reducedRateCents: 250 };
const RATES = { fullRateCents: 400, reducedRateCents: 250 };

/** Synthetic shipment: 5 FULL, 2 REDUCED, 1 REVIEW. REVIEW is never billed. */
const SYNTHETIC_CARTONS: readonly { cartonId: string; result: BillableKind | "REVIEW" }[] = [
  { cartonId: "GATE-C01", result: "FULL" },
  { cartonId: "GATE-C02", result: "FULL" },
  { cartonId: "GATE-C03", result: "FULL" },
  { cartonId: "GATE-C04", result: "FULL" },
  { cartonId: "GATE-C05", result: "FULL" },
  { cartonId: "GATE-C06", result: "REDUCED" },
  { cartonId: "GATE-C07", result: "REDUCED" },
  { cartonId: "GATE-C08", result: "REVIEW" },
];

const TEST_CARD: Record<Scenario, string> = {
  success: "4242 4242 4242 4242 (succeeds)",
  decline: "4000 0000 0000 0341 (attaches to the customer, then declines when charged)",
};

const EXPECTED_OUTCOME: Record<Scenario, "PAID" | "FAILED"> = { success: "PAID", decline: "FAILED" };

const MAX_EVENT_ATTEMPTS = 5;
const SAME_IDENTIFIER_WINDOW_MS = 23 * 60 * 60 * 1000;
const CLOCK_WAIT_SECONDS = 300;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Flags = Map<string, string | true>;

function parseArgs(argv: string[]): { command: string; flags: Flags } {
  const [command = "", ...rest] = argv;
  const flags: Flags = new Map();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(arg.slice(2), next);
      i += 1;
    } else {
      flags.set(arg.slice(2), true);
    }
  }
  return { command, flags };
}

function flagString(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

const now = (): Date => new Date();
const unixNow = (): number => Math.floor(Date.now() / 1000);

function observe(state: GateState, step: string, text: string): void {
  addObservation(state, step, text, now());
  console.log(`[${step}] ${text}`);
}

const persist = (state: GateState): Promise<void> => store.write(state);

function requireId<K extends keyof GateState["ids"]>(state: GateState, key: K, hint: string): string {
  const value = state.ids[key];
  if (!value) throw new Error(`Run ${state.runId} has no ${String(key)} yet. Run "${hint}" first.`);
  return value;
}

function priceIdOf(line: stripe.StripeInvoiceLineItem): string | null {
  const price = line.pricing?.price_details?.price;
  if (!price) return null;
  return typeof price === "string" ? price : price.id;
}

function toInvoiceSnapshot(invoice: stripe.StripeInvoice): InvoiceSnapshot {
  return {
    id: invoice.id,
    status: invoice.status,
    currency: invoice.currency,
    subtotal: invoice.subtotal,
    total: invoice.total,
    amount_due: invoice.amount_due,
    amount_paid: invoice.amount_paid,
    amount_remaining: invoice.amount_remaining,
    attempt_count: invoice.attempt_count,
  };
}

function toLineSnapshot(line: stripe.StripeInvoiceLineItem): InvoiceLineSnapshot {
  return { id: line.id, amount: line.amount, currency: line.currency, quantity: line.quantity, priceId: priceIdOf(line) };
}

function toChargeSnapshot(charge: stripe.StripeCharge): ChargeSnapshot {
  return {
    id: charge.id,
    status: charge.status,
    amount: charge.amount,
    amount_captured: charge.amount_captured,
    currency: charge.currency,
    refunded: charge.refunded,
  };
}

function subscriptionIdOf(invoice: stripe.StripeInvoice): string | null {
  const sub = invoice.parent?.subscription_details?.subscription;
  if (!sub) return null;
  return typeof sub === "string" ? sub : sub.id;
}

function describeInvoice(invoice: stripe.StripeInvoice): string {
  return `${invoice.id} status=${invoice.status} reason=${invoice.billing_reason} subtotal=${invoice.subtotal} total=${invoice.total} amount_due=${invoice.amount_due} amount_paid=${invoice.amount_paid}`;
}

function acceptedCounts(events: readonly MeterEventRecord[]): Counts {
  return {
    full: events.filter((event) => event.kind === "FULL" && event.status === "accepted").length,
    reduced: events.filter((event) => event.kind === "REDUCED" && event.status === "accepted").length,
  };
}

const PLANNED_COUNTS: Counts = {
  full: SYNTHETIC_CARTONS.filter((carton) => carton.result === "FULL").length,
  reduced: SYNTHETIC_CARTONS.filter((carton) => carton.result === "REDUCED").length,
};

type LiveSetup = Record<BillableKind, { meterId: string; priceId: string }>;

/** Reads the setup objects from Stripe and refuses to continue unless they match the spec. */
async function loadLiveSetup(): Promise<LiveSetup> {
  const agreement = checkAgreementMatchesDemoPricing(SYNTHETIC_AGREEMENT);
  if (!agreement.ok) throw new Error(`Synthetic agreement does not match sandbox pricing: ${agreement.problems.join(" ")}`);
  const meters = await stripe.listAllMeters();
  const setup = {} as LiveSetup;
  const problems: string[] = [];
  for (const kind of BILLABLE_KINDS) {
    const spec = DEMO_PRICES[kind];
    const matching = meters.filter((meter) => meter.event_name === spec.meterEventName);
    if (matching.length !== 1) {
      problems.push(`${kind}: expected one meter ${spec.meterEventName}, found ${matching.length}.`);
      continue;
    }
    problems.push(...checkMeter(spec, matching[0]));
    const product = await stripe.retrieveProductOrNull(spec.productId);
    if (!product) {
      problems.push(`${kind}: product ${spec.productId} is missing.`);
      continue;
    }
    problems.push(...checkProduct(spec, product));
    const prices = await stripe.listPricesByLookupKey(spec.lookupKey);
    if (prices.length !== 1) {
      problems.push(`${kind}: expected one price ${spec.lookupKey}, found ${prices.length}.`);
      continue;
    }
    problems.push(...checkPrice(spec, prices[0], { meterId: matching[0].id, productId: product.id }));
    setup[kind] = { meterId: matching[0].id, priceId: prices[0].id };
  }
  if (problems.length > 0) {
    throw new Error(`Sandbox setup is not usable (fail closed). Run scripts/stripe-setup.ts. ${problems.join(" ")}`);
  }
  return setup;
}

async function waitForClockReady(clockId: string, target: number): Promise<stripe.StripeTestClock> {
  const deadline = Date.now() + CLOCK_WAIT_SECONDS * 1000;
  for (;;) {
    const clock = await stripe.retrieveTestClock(clockId);
    if (clock.status === "internal_failure") {
      throw new ManualRecoveryRequired(`Test clock ${clockId} reported internal_failure. Stop and review it in the Dashboard.`);
    }
    if (clock.status === "ready" && clock.frozen_time >= target) return clock;
    if (Date.now() > deadline) {
      throw new GateStepFailed(`Test clock ${clockId} is still ${clock.status} after ${CLOCK_WAIT_SECONDS}s. Re-run the same command later.`);
    }
    await sleep(5000);
  }
}

/** Advances the clock to `target` once, with the create-step recovery rules. */
async function advanceClockOnce(state: GateState, step: string, target: number): Promise<stripe.StripeTestClock> {
  const clockId = requireId(state, "testClockId", "start");
  await runCreateStep(state, step, {
    now,
    persist,
    recover: async () => {
      const clock = await stripe.retrieveTestClock(clockId);
      const advancingToTarget = clock.status === "advancing" && clock.status_details.advancing?.target_frozen_time === target;
      return clock.frozen_time >= target || advancingToTarget ? clock : null;
    },
    create: (key) => stripe.advanceTestClock(clockId, target, { idempotencyKey: key }),
    idOf: (clock) => clock.id,
    classify: classifyStripeError,
  });
  return waitForClockReady(clockId, target);
}

function readWebhookRecord(runId: string): GateWebhookRecord | null {
  const value = store.readJsonFile(`${runId}.webhooks.json`);
  if (value === null) return null;
  if (!isWebhookRecord(value, runId)) throw new Error("Webhook record has an unexpected shape.");
  return value;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdStart(runId: string, flags: Flags): Promise<void> {
  const scenarioFlag = flagString(flags, "scenario");
  let state = store.read(runId);
  if (!state) {
    if (scenarioFlag !== "success" && scenarioFlag !== "decline") {
      throw new Error('A new run needs --scenario success or --scenario decline.');
    }
    state = newGateState(runId, scenarioFlag, now());
    await persist(state);
  } else if (scenarioFlag && scenarioFlag !== state.scenario) {
    throw new Error(`Run ${runId} is a ${state.scenario} run; use a new run id for another scenario.`);
  }

  await loadLiveSetup();
  const clockName = `arrivewhole-gate-${runId}`;
  const s = state;

  const clock = await runCreateStep(s, "test-clock", {
    now,
    persist,
    recover: async () => {
      if (s.ids.testClockId) return stripe.retrieveTestClock(s.ids.testClockId);
      const named = (await stripe.listAllTestClocks()).filter((c) => c.name === clockName);
      if (named.length > 1) throw new ManualRecoveryRequired(`${named.length} test clocks are named ${clockName}. Review by hand.`);
      return named[0] ?? null;
    },
    create: (key) => stripe.createTestClock({ frozenTime: unixNow(), name: clockName }, { idempotencyKey: key }),
    idOf: (c) => c.id,
    classify: classifyStripeError,
  });
  s.ids.testClockId = clock.objectId;
  await persist(s);

  const customer = await runCreateStep(s, "customer", {
    now,
    persist,
    recover: async () => {
      const mine = (await stripe.listCustomersOnTestClock(clock.objectId)).filter((c) => c.metadata.gate_run === runId);
      if (mine.length > 1) throw new ManualRecoveryRequired(`${mine.length} gate customers exist on clock ${clock.objectId}. Review by hand.`);
      return mine[0] ?? null;
    },
    create: (key) =>
      stripe.createCustomerOnTestClock(
        {
          name: `arrivewhole-gate-buyer-${runId}`,
          testClockId: clock.objectId,
          metadata: { ...ARRIVEWHOLE_METADATA, purpose: "stripe-gate", gate_run: runId, synthetic: "true" },
        },
        { idempotencyKey: key },
      ),
    idOf: (c) => c.id,
    classify: classifyStripeError,
  });
  s.ids.customerId = customer.objectId;
  const liveClock = await stripe.retrieveTestClock(clock.objectId);
  observe(s, "start", `test clock ${clock.objectId} (${clock.how}) frozen_time=${liveClock.frozen_time} status=${liveClock.status}; customer ${customer.objectId} (${customer.how}).`);
  await persist(s);
}

async function cmdCheckout(state: GateState): Promise<void> {
  const customerId = requireId(state, "customerId", "start");
  if (state.ids.paymentMethodId) {
    console.log("A card is already saved for this run. Run subscribe next.");
    return;
  }
  if (state.ids.checkoutSessionId) {
    const existing = await stripe.retrieveCheckoutSessionWithSetupIntent(state.ids.checkoutSessionId);
    if (existing.status === "open" && existing.url) {
      console.log(`Checkout session still open. Open this URL in your browser:\n${existing.url}`);
      console.log(`Enter test card ${TEST_CARD[state.scenario]} yourself, any future expiry, any CVC.`);
      return;
    }
    if (existing.status === "complete") {
      console.log("Checkout session is complete. Run confirm-card next.");
      return;
    }
  }
  // A new session per attempt (an expired one cannot be reused). Sessions in
  // setup mode cannot charge anything, so a spare session is harmless.
  let attempt = 1;
  while (state.steps[`checkout-session-${attempt}`]?.status === "done") attempt += 1;
  const step = `checkout-session-${attempt}`;
  const session = await runCreateStep(state, step, {
    now,
    persist,
    recover: async () => null,
    create: (key) =>
      stripe.createCardSetupCheckoutSession(
        {
          customerId,
          successUrl: `http://127.0.0.1:${RECEIVER_PORT}/checkout-done?session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: `http://127.0.0.1:${RECEIVER_PORT}/checkout-cancelled`,
          metadata: { ...ARRIVEWHOLE_METADATA, purpose: "stripe-gate", gate_run: state.runId },
        },
        { idempotencyKey: key },
      ),
    idOf: (s) => s.id,
    classify: classifyStripeError,
  });
  state.ids.checkoutSessionId = session.objectId;
  await persist(state);
  const created = await stripe.retrieveCheckoutSessionWithSetupIntent(session.objectId);
  observe(state, "checkout", `Checkout session ${session.objectId} created in setup mode (status ${created.status}).`);
  await persist(state);
  console.log(`\nOpen this URL in your browser:\n${created.url}\n`);
  console.log(`Enter test card ${TEST_CARD[state.scenario]} yourself, any future expiry, any CVC.`);
  console.log("Do not paste card numbers anywhere else. The success page confirms nothing; run confirm-card afterwards.");
}

async function cmdConfirmCard(state: GateState): Promise<void> {
  const customerId = requireId(state, "customerId", "start");
  const sessionId = requireId(state, "checkoutSessionId", "checkout");
  const session = await stripe.retrieveCheckoutSessionWithSetupIntent(sessionId);
  const sessionCustomer = typeof session.customer === "string" ? session.customer : session.customer?.id;
  if (session.mode !== "setup" || sessionCustomer !== customerId) {
    throw new Error("Checkout session does not belong to this run's customer in setup mode.");
  }
  if (session.status !== "complete") {
    throw new Error(`Checkout session status is ${session.status}. Finish it in the browser, or run checkout for a new one if it expired.`);
  }
  const setupIntent = session.setup_intent;
  if (!setupIntent || typeof setupIntent === "string") throw new Error("Checkout session has no expanded SetupIntent.");
  if (setupIntent.status !== "succeeded") throw new Error(`SetupIntent status is ${setupIntent.status}, not succeeded.`);
  const paymentMethodId =
    typeof setupIntent.payment_method === "string" ? setupIntent.payment_method : setupIntent.payment_method?.id;
  if (!paymentMethodId) throw new Error("SetupIntent has no payment method.");

  await runCreateStep(state, "default-payment-method", {
    now,
    persist,
    recover: async () => {
      const customer = await stripe.retrieveCustomerOrNull(customerId);
      const current = customer?.invoice_settings.default_payment_method;
      const currentId = typeof current === "string" ? current : current?.id;
      return currentId === paymentMethodId && customer ? customer : null;
    },
    create: (key) => stripe.setCustomerDefaultPaymentMethod(customerId, paymentMethodId, { idempotencyKey: key }),
    idOf: (c) => c.id,
    classify: classifyStripeError,
  });

  const customer = await stripe.retrieveCustomerOrNull(customerId);
  const saved = customer?.invoice_settings.default_payment_method;
  const savedId = typeof saved === "string" ? saved : saved?.id;
  if (savedId !== paymentMethodId) throw new Error("Customer default payment method does not match after update.");
  state.ids.paymentMethodId = paymentMethodId;
  const record = readWebhookRecord(state.runId);
  const webhookNote = record?.cardSetup?.checkoutSessionId === sessionId
    ? `verified checkout.session.completed ${record.cardSetup.byEventId} was received`
    : "no verified checkout.session.completed recorded yet";
  observe(state, "confirm-card", `SetupIntent ${setupIntent.id} succeeded; payment method ${paymentMethodId} set as invoice default (read back from Stripe); ${webhookNote}.`);
  await persist(state);
}

async function cmdSubscribe(state: GateState): Promise<void> {
  const customerId = requireId(state, "customerId", "start");
  const clockId = requireId(state, "testClockId", "start");
  requireId(state, "paymentMethodId", "confirm-card");
  const setup = await loadLiveSetup();
  const priceIds = [setup.FULL.priceId, setup.REDUCED.priceId];

  const result = await runCreateStep(state, "subscription", {
    now,
    persist,
    recover: async () => {
      const mine = (await stripe.listSubscriptionsForCustomer(customerId)).filter((s) => s.metadata.gate_run === state.runId);
      if (mine.length > 1) throw new ManualRecoveryRequired(`${mine.length} gate subscriptions exist for ${customerId}. Review by hand.`);
      return mine[0] ?? null;
    },
    create: (key) =>
      stripe.createMeteredSubscription(
        { customerId, priceIds, metadata: { ...ARRIVEWHOLE_METADATA, purpose: "stripe-gate", gate_run: state.runId } },
        { idempotencyKey: key },
      ),
    idOf: (s) => s.id,
    classify: classifyStripeError,
  });
  state.ids.subscriptionId = result.objectId;

  const sub = await stripe.retrieveSubscription(result.objectId);
  const subClock = typeof sub.test_clock === "string" ? sub.test_clock : sub.test_clock?.id;
  const items = sub.items.data;
  const itemPrices = items.map((item) => item.price.id).sort();
  const problems: string[] = [];
  if (subClock !== clockId) problems.push(`subscription test clock is ${subClock}, expected ${clockId}`);
  if (JSON.stringify(itemPrices) !== JSON.stringify([...priceIds].sort())) problems.push("subscription items do not match the two fixed prices");
  const starts = new Set(items.map((item) => item.current_period_start));
  const ends = new Set(items.map((item) => item.current_period_end));
  if (starts.size !== 1 || ends.size !== 1) problems.push("subscription items have different service periods");
  if (problems.length > 0) throw new ManualRecoveryRequired(`Subscription ${sub.id} is not as expected: ${problems.join("; ")}.`);

  state.period = { start: items[0].current_period_start, end: items[0].current_period_end };
  const invoices = await stripe.listInvoicesForCustomer(customerId);
  observe(
    state,
    "subscribe",
    `subscription ${sub.id} (${result.how}) status=${sub.status} billing_mode=${sub.billing_mode.type} period=${state.period.start}..${state.period.end}; invoices for customer right after creation: ${invoices.length}${invoices.length ? ` (${invoices.map(describeInvoice).join("; ")})` : ""}.`,
  );
  await persist(state);
}

async function sendOneEvent(state: GateState, event: MeterEventRecord, customerId: string): Promise<void> {
  if (event.status === "uncertain" && event.firstAttemptAt) {
    const age = Date.now() - Date.parse(event.firstAttemptAt);
    if (!(age < SAME_IDENTIFIER_WINDOW_MS)) {
      throw new ManualRecoveryRequired(
        `Meter event ${event.identifier} has been uncertain since ${event.firstAttemptAt}; Stripe's identifier window may have passed. ` +
          "Compare meter totals (check-usage) before sending anything else.",
      );
    }
  }
  if (event.attempts >= MAX_EVENT_ATTEMPTS) {
    throw new ManualRecoveryRequired(`Meter event ${event.identifier} reached ${MAX_EVENT_ATTEMPTS} attempts. Stop and review.`);
  }
  const params = buildMeterEventParams({ kind: event.kind, stripeCustomerId: customerId, identifier: event.identifier, timestamp: event.timestamp });
  const attemptAt = now().toISOString();
  event.attempts += 1;
  event.firstAttemptAt ??= attemptAt;
  event.lastAttemptAt = attemptAt;
  await persist(state);
  try {
    const created = await stripe.createMeterEvent(params, {
      idempotencyKey: `arrivewhole-gate-${state.runId}-me-${event.identifier}`,
    });
    if (created.identifier !== event.identifier) {
      event.status = "uncertain";
      event.lastError = `Stripe returned identifier ${created.identifier}`;
    } else {
      event.status = "accepted";
      event.lastError = undefined;
    }
    await persist(state);
  } catch (error) {
    const failure = classifyStripeError(error);
    event.status = failure.kind === "REJECTED" || failure.kind === "AUTH" ? "rejected" : "uncertain";
    event.lastError = `${failure.kind}${failure.code ? ` ${failure.code}` : ""}: ${failure.message}`;
    await persist(state);
    throw new GateStepFailed(
      event.status === "rejected"
        ? `Meter event ${event.identifier} was rejected: ${event.lastError}. Stopping.`
        : `Meter event ${event.identifier} outcome is uncertain (${failure.kind}). Re-run send-usage: it resends with the same identifier and timestamp.`,
    );
  }
}

async function cmdSendUsage(state: GateState, flags: Flags): Promise<void> {
  const customerId = requireId(state, "customerId", "start");
  const clockId = requireId(state, "testClockId", "start");
  requireId(state, "subscriptionId", "subscribe");
  if (!state.period) throw new Error("No service period recorded. Run subscribe first.");
  const period = state.period;

  const clock = await stripe.retrieveTestClock(clockId);
  if (clock.status !== "ready") throw new Error(`Test clock is ${clock.status}; wait until it is ready.`);
  if (clock.frozen_time >= period.end) throw new Error("The service period has already closed on the test clock. No more usage can be sent for it.");
  const cycleInvoices = (await stripe.listInvoicesForCustomer(customerId)).filter((i) => i.billing_reason === "subscription_cycle");
  if (cycleInvoices.length > 0) throw new Error("A period-close invoice already exists. Refusing to send more usage.");

  if (state.meterEvents.length === 0) {
    const timestamp = billingEventTimestamp(period);
    state.meterEvents = SYNTHETIC_CARTONS.filter((carton) => carton.result !== "REVIEW").map((carton) => ({
      identifier: randomUUID(),
      cartonId: carton.cartonId,
      kind: carton.result as BillableKind,
      timestamp,
      status: "pending",
      attempts: 0,
    }));
    const excluded = SYNTHETIC_CARTONS.filter((carton) => carton.result === "REVIEW").map((carton) => carton.cartonId);
    observe(
      state,
      "send-usage",
      `planned ${state.meterEvents.length} events (FULL ${PLANNED_COUNTS.full}, REDUCED ${PLANNED_COUNTS.reduced}); REVIEW carton(s) ${excluded.join(", ")} excluded; billing timestamp ${timestamp} = period start + 1s (no reading time used).`,
    );
    const realProblem = timestampWindowProblem(timestamp, unixNow());
    const clockProblem = timestampWindowProblem(timestamp, clock.frozen_time);
    observe(state, "send-usage", `timestamp window vs real time: ${realProblem ?? "ok"}; vs clock time: ${clockProblem ?? "ok"}.`);
    await persist(state);
  }

  for (const event of state.meterEvents) {
    if (event.status === "pending" || event.status === "uncertain") {
      await sendOneEvent(state, event, customerId);
    } else if (event.status === "rejected") {
      throw new ManualRecoveryRequired(`Meter event ${event.identifier} was rejected earlier (${event.lastError}). Review before continuing.`);
    }
  }
  const counts = acceptedCounts(state.meterEvents);
  observe(state, "send-usage", `accepted by Stripe: FULL ${counts.full}, REDUCED ${counts.reduced}.`);
  await persist(state);

  if (flags.has("resend-duplicates")) {
    // Same identifier and timestamp, but a NEW idempotency key, so Stripe has
    // to apply its identifier rule instead of replaying a cached response.
    const responses = new Map<string, number>();
    const round = state.observations.filter((o) => o.step === "duplicate-send").length + 1;
    for (const event of state.meterEvents.filter((e) => e.status === "accepted")) {
      const params = buildMeterEventParams({ kind: event.kind, stripeCustomerId: customerId, identifier: event.identifier, timestamp: event.timestamp });
      let outcome: string;
      try {
        await stripe.createMeterEvent(params, { idempotencyKey: `arrivewhole-gate-${state.runId}-me-${event.identifier}-dup${round}` });
        outcome = "200 accepted response";
      } catch (error) {
        const failure = classifyStripeError(error);
        outcome = `${failure.kind} ${failure.httpStatus ?? ""} ${failure.code ?? ""}`.trim();
      }
      responses.set(outcome, (responses.get(outcome) ?? 0) + 1);
    }
    observe(state, "duplicate-send", `resent ${[...responses.values()].reduce((a, b) => a + b, 0)} accepted events with the same identifiers; Stripe responses: ${[...responses].map(([k, v]) => `${v} x ${k}`).join(", ")}. Run check-usage to see whether totals changed.`);
    await persist(state);
  }

  if (flags.has("invalid-probe")) {
    const params = buildMeterEventParams({
      kind: "FULL",
      stripeCustomerId: "cus_arrivewhole_gate_invalid_probe",
      identifier: `arrivewhole-gate-${state.runId}-invalid-probe`,
      timestamp: state.meterEvents[0].timestamp,
    });
    let outcome: string;
    try {
      await stripe.createMeterEvent(params, { idempotencyKey: `arrivewhole-gate-${state.runId}-invalid-probe` });
      outcome = "200 accepted response (any error would be reported asynchronously)";
    } catch (error) {
      const failure = classifyStripeError(error);
      outcome = `${failure.kind} ${failure.httpStatus ?? ""} ${failure.code ?? ""}: ${failure.message}`;
    }
    observe(state, "invalid-probe", `event for a non-existent customer: ${outcome}. It cannot count toward this run's customer.`);
    await persist(state);
  }
}

async function cmdCheckUsage(state: GateState, flags: Flags): Promise<void> {
  const customerId = requireId(state, "customerId", "start");
  if (!state.period) throw new Error("No service period recorded.");
  const local = acceptedCounts(state.meterEvents);
  if (local.full + local.reduced === 0) throw new Error("No accepted meter events yet. Run send-usage first.");
  const setup = await loadLiveSetup();
  const waitSeconds = Math.min(Number(flagString(flags, "wait") ?? "300"), 900);
  const deadline = Date.now() + waitSeconds * 1000;
  const startTime = floorToMinute(state.period.start);
  let endTime = ceilToMinute(state.period.end);

  const sum = async (kind: BillableKind): Promise<number> =>
    stripe.sumMeterUsage({ meterId: setup[kind].meterId, customerId, startTime, endTime });

  for (;;) {
    let stripeCounts: Counts;
    try {
      stripeCounts = { full: await sum("FULL"), reduced: await sum("REDUCED") };
    } catch (error) {
      const failure = classifyStripeError(error);
      if (failure.kind === "REJECTED" && endTime !== ceilToMinute(unixNow())) {
        observe(state, "check-usage", `summary query with end_time=period end was rejected (${failure.message}); retrying with end_time=now rounded up.`);
        endTime = ceilToMinute(unixNow());
        continue;
      }
      throw error;
    }
    const comparison = compareUsage(local, stripeCounts);
    if (comparison.state === "OVERCOUNT") {
      observe(state, "check-usage", `OVERCOUNT: Stripe FULL ${stripeCounts.full}, REDUCED ${stripeCounts.reduced} vs accepted FULL ${local.full}, REDUCED ${local.reduced}. Do not close or invoice.`);
      await persist(state);
      throw new ManualRecoveryRequired("Meter totals exceed accepted events. Stop and investigate.");
    }
    if (comparison.state === "MATCH") {
      const lastSend = Math.max(...state.meterEvents.map((e) => Date.parse(e.lastAttemptAt ?? state.createdAt)));
      state.usageMatchedAt = now().toISOString();
      observe(state, "check-usage", `MATCH: Stripe FULL ${stripeCounts.full}, REDUCED ${stripeCounts.reduced} over [${startTime}, ${endTime}); about ${Math.round((Date.now() - lastSend) / 1000)}s after the last send.`);
      await persist(state);
      return;
    }
    if (Date.now() > deadline) {
      observe(state, "check-usage", `still PENDING after ${waitSeconds}s: Stripe FULL ${stripeCounts.full}, REDUCED ${stripeCounts.reduced}.`);
      await persist(state);
      process.exitCode = 1;
      return;
    }
    await sleep(15_000);
  }
}

async function findCycleInvoice(state: GateState): Promise<stripe.StripeInvoice | null> {
  const customerId = requireId(state, "customerId", "start");
  const subscriptionId = requireId(state, "subscriptionId", "subscribe");
  const deadline = Date.now() + 60_000;
  for (;;) {
    const invoices = await stripe.listInvoicesForCustomer(customerId);
    const cycle = invoices.filter(
      (i) => i.billing_reason === "subscription_cycle" && i.status !== "void" && subscriptionIdOf(i) === subscriptionId,
    );
    if (cycle.length > 1) throw new ManualRecoveryRequired(`${cycle.length} period-close invoices exist. Stop and review.`);
    if (cycle.length === 1) return cycle[0];
    if (Date.now() > deadline) return null;
    await sleep(5000);
  }
}

async function cmdClose(state: GateState): Promise<void> {
  const customerId = requireId(state, "customerId", "start");
  if (!state.period) throw new Error("No service period recorded.");
  if (!state.usageMatchedAt) throw new Error("Meter totals have not matched yet. Run check-usage first.");
  const setup = await loadLiveSetup();
  const target = state.period.end + 60;
  const clock = await advanceClockOnce(state, "advance-close", target);
  observe(state, "close", `test clock ${clock.id} ready at frozen_time=${clock.frozen_time} (period end ${state.period.end}).`);

  const invoice = await findCycleInvoice(state);
  const all = await stripe.listInvoicesForCustomer(customerId);
  observe(state, "close", `invoices for customer: ${all.length ? all.map(describeInvoice).join("; ") : "none"}.`);
  if (!invoice) {
    await persist(state);
    throw new GateStepFailed("No period-close invoice found. Record this as a gate result; do not collect.");
  }
  const others = all.filter((i) => i.id !== invoice.id && i.status !== "void" && i.amount_due > 0);
  if (others.length > 0) {
    await persist(state);
    throw new ManualRecoveryRequired(`Other collectible invoices exist: ${others.map((i) => i.id).join(", ")}. Stop.`);
  }

  state.ids.invoiceId = invoice.id;
  const lines = (await stripe.listInvoiceLines(invoice.id)).map(toLineSnapshot);
  const counts = acceptedCounts(state.meterEvents);
  const problems = reconcileInvoiceLines(toInvoiceSnapshot(invoice), lines, {
    counts,
    rates: RATES,
    priceIds: { full: setup.FULL.priceId, reduced: setup.REDUCED.priceId },
    currency: STRIPE_CURRENCY,
  });
  observe(
    state,
    "close",
    `invoice ${invoice.id} status=${invoice.status} automatically_finalizes_at=${invoice.automatically_finalizes_at}; lines: ${lines.map((l) => `${l.priceId}: qty ${l.quantity}, ${l.amount}c`).join("; ")}; expected subtotal ${expectedSubtotalCents(counts, RATES)}c.`,
  );
  state.closeReconciled = problems.length === 0;
  observe(state, "close", problems.length === 0 ? "invoice lines reconcile with accepted usage." : `RECONCILIATION FAILED: ${problems.join(" ")} Do not collect.`);
  await persist(state);
  if (problems.length > 0) process.exitCode = 1;
}

async function cmdCollect(state: GateState): Promise<void> {
  const customerId = requireId(state, "customerId", "start");
  const invoiceId = requireId(state, "invoiceId", "close");
  if (!state.period) throw new Error("No service period recorded.");
  if (state.closeReconciled !== true) throw new Error("The period-close invoice did not reconcile. Refusing to advance to collection.");
  const setup = await loadLiveSetup();

  let invoice = await stripe.retrieveInvoice(invoiceId);
  if (invoice.status === "draft") {
    const clock = await stripe.retrieveTestClock(requireId(state, "testClockId", "start"));
    const finalizeAt = invoice.automatically_finalizes_at ?? state.period.end + 3600;
    const target = Math.max(finalizeAt + 300, clock.frozen_time + 60);
    await advanceClockOnce(state, "advance-collect", target);
  }

  const deadline = Date.now() + 120_000;
  for (;;) {
    invoice = await stripe.retrieveInvoice(invoiceId);
    // Settled: no longer a draft, and if open then a payment was attempted.
    const settled = invoice.status !== "draft" && !(invoice.status === "open" && invoice.attempt_count === 0);
    if (settled || Date.now() > deadline) break;
    await sleep(5000);
  }

  const counts = acceptedCounts(state.meterEvents);
  const expectedCents = expectedSubtotalCents(counts, RATES);
  const lines = (await stripe.listInvoiceLines(invoiceId)).map(toLineSnapshot);
  const lineProblems = reconcileInvoiceLines(toInvoiceSnapshot(invoice), lines, {
    counts,
    rates: RATES,
    priceIds: { full: setup.FULL.priceId, reduced: setup.REDUCED.priceId },
    currency: STRIPE_CURRENCY,
  });
  const payments = await stripe.listInvoicePayments(invoiceId);
  const charges = await stripe.listChargesForCustomer(customerId);
  const assessment = assessCollection(
    toInvoiceSnapshot(invoice),
    payments.map((p) => ({ status: p.status, amount_paid: p.amount_paid, currency: p.currency })),
    charges.map(toChargeSnapshot),
    expectedCents,
  );
  observe(
    state,
    "collect",
    `invoice ${invoice.id} status=${invoice.status} amount_paid=${invoice.amount_paid} amount_remaining=${invoice.amount_remaining} attempt_count=${invoice.attempt_count}; ` +
      `invoice payments: ${payments.map((p) => `${p.status}/${p.amount_paid}`).join(", ") || "none"}; ` +
      `charges: ${charges.map((c) => `${c.status}/${c.amount_captured}${c.failure_code ? `/${c.failure_code}` : ""}`).join(", ") || "none"}.`,
  );
  observe(state, "collect", `line reconciliation after finalization: ${lineProblems.length ? lineProblems.join(" ") : "ok"}.`);
  const expectedOutcome = EXPECTED_OUTCOME[state.scenario];
  observe(
    state,
    "collect",
    `collection outcome observed through Stripe API reads (diagnostic only; local status comes only from verified webhooks): ${assessment.outcome}${assessment.problems.length ? ` (${assessment.problems.join(" ")})` : ""}; this ${state.scenario} run expects ${expectedOutcome}.`,
  );
  const record = readWebhookRecord(state.runId);
  const local = record?.invoices[invoiceId];
  observe(
    state,
    "collect",
    local
      ? `local state from verified webhooks: ${local.status} (event ${local.byEventId}).`
      : "no verified invoice webhook recorded yet. Check the receiver, then run the webhooks command.",
  );
  await persist(state);
  if (assessment.outcome !== expectedOutcome || lineProblems.length > 0) process.exitCode = 1;
}

function cmdWebhooks(state: GateState): void {
  const record = readWebhookRecord(state.runId);
  if (!record) {
    console.log("No verified deliveries recorded for this run.");
    return;
  }
  for (const receipt of record.receipts) {
    console.log(`${receipt.receivedAt} ${receipt.via.padEnd(12)} ${receipt.outcome.padEnd(12)} ${receipt.type} ${receipt.eventId} ${receipt.objectId ?? ""}`);
  }
  for (const [invoiceId, entry] of Object.entries(record.invoices)) {
    console.log(`local invoice state: ${invoiceId} ${entry.status} (by ${entry.byEventId})`);
  }
}

async function cmdReplayLocal(state: GateState, flags: Flags): Promise<void> {
  const eventId = flagString(flags, "event");
  if (!eventId) throw new Error("replay-local needs --event <evt_id> of a delivery the receiver captured.");
  const captures = store.readJsonFile(`${state.runId}.captures.json`) as Record<
    string,
    { signatureHeader: string; rawBody: string; receivedAt: string }
  > | null;
  const capture = captures?.[eventId];
  if (!capture) throw new Error(`No captured delivery ${eventId} for run ${state.runId}.`);
  const tamper = flags.has("tamper");
  const body = tamper ? `${capture.rawBody} ` : capture.rawBody;
  const ageSeconds = Math.round((Date.now() - Date.parse(capture.receivedAt)) / 1000);
  console.log("LOCAL REPLAY of a captured delivery to the local receiver. This is NOT a Stripe redelivery.");
  if (ageSeconds > 300) {
    console.log(`The capture is ${ageSeconds}s old; signature tolerance is 300s, so the receiver should reject it as stale (that tests the tolerance, not duplicate handling).`);
  }
  const response = await fetch(`http://127.0.0.1:${RECEIVER_PORT}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": capture.signatureHeader,
      "x-arrivewhole-local-replay": "1",
    },
    body,
  });
  const record = readWebhookRecord(state.runId);
  const duplicates = record?.receipts.filter((r) => r.eventId === eventId && r.outcome === "duplicate").length ?? 0;
  observe(
    state,
    "replay-local",
    `LOCAL REPLAY${tamper ? " (tampered body)" : ""} of ${eventId} (captured ${ageSeconds}s earlier): receiver answered ${response.status}; duplicate receipts recorded for this event: ${duplicates}.`,
  );
  await persist(state);
}

function cmdStatus(state: GateState): void {
  console.log(JSON.stringify(state, null, 2));
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const runId = flagString(flags, "run");
  if (!command || !runId) {
    console.log("Usage: node --env-file=.env scripts/stripe-gate.ts <command> --run <run-id> [options]. See docs/stripe-gate-runbook.md.");
    process.exitCode = 1;
    return;
  }
  assertRunId(runId);

  if (command === "unlock") {
    if (!flags.has("confirm")) throw new Error("unlock removes a lock only if its process is gone. Add --confirm.");
    for (const name of [runId, `${runId}.webhooks`]) console.log(`${name}: ${store.breakStaleLock(name).reason}`);
    return;
  }

  await store.withLock(runId, command, async () => {
    if (command === "start") return cmdStart(runId, flags);
    const state = store.read(runId);
    if (!state) throw new Error(`No run ${runId}. Start it with: start --run ${runId} --scenario success|decline`);
    switch (command) {
      case "checkout":
        return cmdCheckout(state);
      case "confirm-card":
        return cmdConfirmCard(state);
      case "subscribe":
        return cmdSubscribe(state);
      case "send-usage":
        return cmdSendUsage(state, flags);
      case "check-usage":
        return cmdCheckUsage(state, flags);
      case "close":
        return cmdClose(state);
      case "collect":
        return cmdCollect(state);
      case "webhooks":
        return cmdWebhooks(state);
      case "replay-local":
        return cmdReplayLocal(state, flags);
      case "status":
        return cmdStatus(state);
      default:
        throw new Error(`Unknown command: ${command}`);
    }
  });
}

main().catch((error: unknown) => {
  if (error instanceof ManualRecoveryRequired || error instanceof GateStepFailed) {
    console.error(`${error.name}: ${redactSecrets(error.message)}`);
  } else {
    console.error(`stripe-gate failed: ${describeError(error)}`);
  }
  process.exitCode = 1;
});
