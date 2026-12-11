// Deterministic idempotency keys and immutable create parameters
// (docs/LLD-billing.md sections 5, 6.1 and 6.3). Pure: no SDK, no database, no
// environment and no hidden clock.
//
// Every Stripe write uses a key derived from local ids and parameters derived
// only from stored values, so a retry always sends the identical request. The
// parameter objects use the camelCase shapes of lib/stripe.ts.
//
// A lookup that finds nothing is never proof that an earlier uncertain create
// had no effect. A create after an empty lookup is allowed only while the
// object's key is certainly still retained by Stripe (decideAfterLookup).
import { BILLABLE_KINDS, DEMO_PRICES, type BillableKind } from "./demo-pricing.ts";
import { buildMeterEventParams, type MeterEventParams } from "./meter-events.ts";
import {
  SECONDS_PER_HOUR,
  assertUnixSeconds,
  checkoutWindow,
  clockFrozenTime,
  clockName,
  clockTargets,
  toUnixSeconds,
  type Period,
} from "./clock-targets.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
const MAX_CUSTOMER_NAME_LENGTH = 120;
// Control characters (C0, DEL, C1) are refused in names sent to Stripe.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

/** Section 6.3: a create after an empty lookup is allowed only within 23 hours of its anchor. */
export const CREATE_WINDOW_SECONDS = 23 * SECONDS_PER_HOUR;

/** Section 5: metadata on every object, so we only ever touch our own. */
export const OBJECT_METADATA = { app: "arrivewhole", synthetic: "true" } as const;
export const NAME_PREFIX = "arrivewhole-";

export type IdempotentCreate<P> = { idempotencyKey: string; params: P };

function assertLocalId(value: string, label: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new Error(`${label} must be a lowercase UUID.`);
  }
  return value;
}

function assertStripeId(value: string, prefix: string, label: string): string {
  if (typeof value !== "string" || !value.startsWith(prefix) || !/^[A-Za-z0-9_]+$/.test(value) || value.length > 255) {
    throw new Error(`${label} must be a Stripe id starting with ${prefix}.`);
  }
  return value;
}

function key(value: string): string {
  if (value.length === 0 || value.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new Error("Idempotency key length is out of range.");
  }
  return value;
}

function assertAbsoluteUrl(value: string, label: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be an absolute URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${label} must use http or https.`);
  if (url.username !== "" || url.password !== "") throw new Error(`${label} must not contain credentials.`);
  return value;
}

// ---------------------------------------------------------------------------
// Test clock
// ---------------------------------------------------------------------------

export type TestClockCreateParams = { frozenTime: number; name: string };

/** Section 5: `aw-clock-<customerId>`, name `arrivewhole-<customerId>`, frozen_time from Shipment.createdAt. */
export function testClockCreate(input: { customerId: string; shipmentCreatedAt: Date }): IdempotentCreate<TestClockCreateParams> {
  const customerId = assertLocalId(input.customerId, "customerId");
  return {
    idempotencyKey: key(`aw-clock-${customerId}`),
    params: { frozenTime: clockFrozenTime(input.shipmentCreatedAt), name: clockName(customerId) },
  };
}

// ---------------------------------------------------------------------------
// Customer
// ---------------------------------------------------------------------------

export type CustomerCreateParams = {
  name: string;
  testClockId: string;
  metadata: Record<string, string>;
};

/**
 * Section 5: `aw-cus-<customerId>`; name `arrivewhole-<Customer.name>` on the
 * stored test clock, with metadata naming the local customer and shipment.
 */
export function customerCreate(input: {
  customerId: string;
  shipmentId: string;
  customerName: string;
  testClockId: string;
}): IdempotentCreate<CustomerCreateParams> {
  const customerId = assertLocalId(input.customerId, "customerId");
  const shipmentId = assertLocalId(input.shipmentId, "shipmentId");
  const name = input.customerName;
  if (typeof name !== "string" || name.trim() !== name || name.length === 0 || name.length > MAX_CUSTOMER_NAME_LENGTH) {
    throw new Error("Customer name must be 1 to 120 characters with no surrounding spaces.");
  }
  if (CONTROL_CHARACTERS.test(name)) throw new Error("Customer name must not contain control characters.");
  return {
    idempotencyKey: key(`aw-cus-${customerId}`),
    params: {
      name: `${NAME_PREFIX}${name}`,
      testClockId: assertStripeId(input.testClockId, "clock_", "testClockId"),
      metadata: {
        ...OBJECT_METADATA,
        arrivewhole_customer_id: customerId,
        arrivewhole_shipment_id: shipmentId,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Checkout Session (setup mode, replaceable)
// ---------------------------------------------------------------------------

export type CheckoutSessionCreateParams = {
  customerId: string;
  successUrl: string;
  cancelUrl: string;
  expiresAt: number;
  metadata: Record<string, string>;
};

/**
 * Section 5: `aw-cs-<shipmentId>-<windowStart>`, expires_at = windowStart +
 * 3600. Requests in the same 30-minute window are identical. The success and
 * cancel URLs are passed in: the caller derives them from fixed configuration,
 * never from the request.
 */
export function checkoutSessionCreate(input: {
  shipmentId: string;
  stripeCustomerId: string;
  successUrl: string;
  cancelUrl: string;
  now: Date;
}): IdempotentCreate<CheckoutSessionCreateParams> & { windowStart: number } {
  const shipmentId = assertLocalId(input.shipmentId, "shipmentId");
  const window = checkoutWindow(input.now);
  return {
    windowStart: window.windowStart,
    idempotencyKey: key(`aw-cs-${shipmentId}-${window.windowStart}`),
    params: {
      customerId: assertStripeId(input.stripeCustomerId, "cus_", "stripeCustomerId"),
      successUrl: assertAbsoluteUrl(input.successUrl, "successUrl"),
      cancelUrl: assertAbsoluteUrl(input.cancelUrl, "cancelUrl"),
      expiresAt: window.expiresAt,
      metadata: { ...OBJECT_METADATA, arrivewhole_shipment_id: shipmentId },
    },
  };
}

// ---------------------------------------------------------------------------
// Subscription (canonical, money-bearing)
// ---------------------------------------------------------------------------

export type SubscriptionCreateParams = {
  customerId: string;
  /** FULL then REDUCED, always in that order. */
  priceIds: string[];
  metadata: Record<string, string>;
};

/** Section 5: `aw-sub-<shipmentId>` with the two fixed prices, in a fixed order. */
export function subscriptionCreate(input: {
  shipmentId: string;
  stripeCustomerId: string;
  priceIds: { full: string; reduced: string };
}): IdempotentCreate<SubscriptionCreateParams> {
  const shipmentId = assertLocalId(input.shipmentId, "shipmentId");
  const full = assertStripeId(input.priceIds.full, "price_", "FULL price id");
  const reduced = assertStripeId(input.priceIds.reduced, "price_", "REDUCED price id");
  if (full === reduced) throw new Error("The FULL and REDUCED price ids must differ.");
  return {
    idempotencyKey: key(`aw-sub-${shipmentId}`),
    params: {
      customerId: assertStripeId(input.stripeCustomerId, "cus_", "stripeCustomerId"),
      priceIds: [full, reduced],
      metadata: { ...OBJECT_METADATA, arrivewhole_shipment_id: shipmentId },
    },
  };
}

// ---------------------------------------------------------------------------
// Meter events (money-bearing)
// ---------------------------------------------------------------------------

/**
 * FIRST: the row had no firstAttemptAt before this claim. RE_ATTEMPT: it had
 * one, so an earlier attempt may have landed or its 5xx may be cached under the
 * first key; a new key avoids replaying that cached result while the identifier
 * stays the same.
 */
export type MeterEventAttempt = { kind: "FIRST" } | { kind: "RE_ATTEMPT"; claimedAt: Date };

export type MeterEventSend = { idempotencyKey: string; params: MeterEventParams };

/**
 * Section 8: identifier = RatedLine.id; timestamp = the stored
 * Outbox.meterTimestamp (identical on every attempt); key `aw-me-<id>` for the
 * first attempt and `aw-me-<id>-r<claim unix seconds>` for a re-attempt.
 */
export function meterEventSend(input: {
  ratedLineId: string;
  meter: BillableKind;
  stripeCustomerId: string;
  meterTimestamp: Date;
  attempt: MeterEventAttempt;
}): MeterEventSend {
  const ratedLineId = assertLocalId(input.ratedLineId, "ratedLineId");
  if (!BILLABLE_KINDS.includes(input.meter)) throw new Error("meter must be FULL or REDUCED.");
  const timestamp = toUnixSeconds(input.meterTimestamp, "Outbox.meterTimestamp");
  if (input.meterTimestamp.getTime() % 1000 !== 0) throw new Error("Outbox.meterTimestamp must be whole seconds.");
  let idempotencyKey: string;
  if (input.attempt.kind === "FIRST") {
    idempotencyKey = `aw-me-${ratedLineId}`;
  } else if (input.attempt.kind === "RE_ATTEMPT") {
    idempotencyKey = `aw-me-${ratedLineId}-r${toUnixSeconds(input.attempt.claimedAt, "claimedAt")}`;
  } else {
    throw new Error("Unknown meter event attempt kind.");
  }
  const params = buildMeterEventParams({
    kind: input.meter,
    stripeCustomerId: assertStripeId(input.stripeCustomerId, "cus_", "stripeCustomerId"),
    identifier: ratedLineId,
    timestamp,
  });
  if (params.eventName !== DEMO_PRICES[input.meter].meterEventName) throw new Error("Meter event name mismatch.");
  return { idempotencyKey: key(idempotencyKey), params };
}

// ---------------------------------------------------------------------------
// Clock advances (money-bearing)
// ---------------------------------------------------------------------------

export type ClockAdvance = { idempotencyKey: string; frozenTime: number };

/** Section 5: `aw-adv-close-<shipmentId>` to period end + 60. */
export function closeClockAdvance(input: { shipmentId: string; period: Period }): ClockAdvance {
  const shipmentId = assertLocalId(input.shipmentId, "shipmentId");
  return { idempotencyKey: key(`aw-adv-close-${shipmentId}`), frozenTime: clockTargets(input.period).close };
}

/** Section 5: `aw-adv-collect-<shipmentId>` to period end + 3600 + 300. */
export function collectClockAdvance(input: { shipmentId: string; period: Period }): ClockAdvance {
  const shipmentId = assertLocalId(input.shipmentId, "shipmentId");
  return { idempotencyKey: key(`aw-adv-collect-${shipmentId}`), frozenTime: clockTargets(input.period).collect };
}

// ---------------------------------------------------------------------------
// Lookup before create (sections 6.1 and 6.3)
// ---------------------------------------------------------------------------

export type LookupResult = { kind: "NONE" } | { kind: "ONE"; id: string } | { kind: "SEVERAL"; ids: string[] };

/**
 * Reduces a lookup's matches (already filtered to our objects: exact clock
 * name, or exact metadata id) to none, exactly one, or several. Duplicate ids
 * from paging count once.
 */
export function resolveLookup(matches: readonly { id: string }[]): LookupResult {
  const ids = [...new Set(matches.map((match) => match.id))].sort();
  if (ids.length === 0) return { kind: "NONE" };
  if (ids.length === 1) return { kind: "ONE", id: ids[0] };
  return { kind: "SEVERAL", ids };
}

export type CanonicalObject = "TEST_CLOCK" | "CUSTOMER" | "SUBSCRIPTION";

export type CreateDecision =
  | { kind: "ADOPT"; id: string }
  | { kind: "CREATE" }
  | {
      kind: "MANUAL_REVIEW_REQUIRED";
      reason: "AMBIGUOUS_OBJECTS" | "CUSTOMER_WINDOW_EXPIRED" | "SUBSCRIPTION_WINDOW_EXPIRED";
    };

/**
 * Section 6.1 step 2 and section 6.3.
 * - Exactly one match: adopt it (then compare-and-set).
 * - Several: AMBIGUOUS_OBJECTS. Never pick one, never the earliest.
 * - None: a test clock may be created. A customer only while
 *   now < clock.created + 23 h, a subscription only while
 *   now < paymentMethodSavedAt + 23 h. Outside the window the empty lookup is
 *   not proof, so the answer is manual review, never a create.
 */
export function decideAfterLookup(input: {
  object: CanonicalObject;
  lookup: LookupResult;
  now: Date;
  /** CUSTOMER: the stored clock's Stripe `created` (Unix seconds). SUBSCRIPTION: Customer.paymentMethodSavedAt. Ignored for TEST_CLOCK. */
  windowAnchor?: number | Date | null;
}): CreateDecision {
  const { lookup } = input;
  if (lookup.kind === "ONE") return { kind: "ADOPT", id: lookup.id };
  if (lookup.kind === "SEVERAL") return { kind: "MANUAL_REVIEW_REQUIRED", reason: "AMBIGUOUS_OBJECTS" };
  if (lookup.kind !== "NONE") throw new Error("Unknown lookup result.");

  if (input.object === "TEST_CLOCK") return { kind: "CREATE" };

  const expiredReason = input.object === "CUSTOMER" ? "CUSTOMER_WINDOW_EXPIRED" : "SUBSCRIPTION_WINDOW_EXPIRED";
  if (input.object !== "CUSTOMER" && input.object !== "SUBSCRIPTION") throw new Error("Unknown object kind.");
  const anchor = input.windowAnchor;
  if (anchor === null || anchor === undefined) {
    // Without the anchor the window cannot be shown to be open: fail closed.
    return { kind: "MANUAL_REVIEW_REQUIRED", reason: expiredReason };
  }
  const anchorSeconds = anchor instanceof Date ? toUnixSeconds(anchor, "window anchor") : assertUnixSeconds(anchor, "window anchor");
  const now = toUnixSeconds(input.now, "now");
  if (now < anchorSeconds + CREATE_WINDOW_SECONDS) return { kind: "CREATE" };
  return { kind: "MANUAL_REVIEW_REQUIRED", reason: expiredReason };
}

/** The exact lookup filters of section 5, so every caller matches the same way. */
export const lookupMatchers = {
  testClock: (customerId: string) => (clock: { name: string | null }) => clock.name === clockName(customerId),
  customer: (customerId: string) => (customer: { metadata?: Record<string, string> | null }) =>
    customer.metadata?.arrivewhole_customer_id === customerId,
  shipmentObject: (shipmentId: string) => (object: { metadata?: Record<string, string> | null }) =>
    object.metadata?.arrivewhole_shipment_id === shipmentId,
};
