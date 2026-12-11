// Building meter events (FR6). Pure: no SDK, no clock, no I/O.
//
// Two separate times exist and must never be mixed:
// - Shipment time: Reading.recordedAt, when a shock or tilt happened. It can
//   be weeks old and belongs to the evidence, not to billing.
// - Billing-event time: the meter event `timestamp`, which places usage in a
//   subscription service period. It is derived from that period only.
// Nothing in this file accepts a reading timestamp.
import { DEMO_PRICES, type BillableKind } from "./demo-pricing.ts";

/** One carton is one unit on a SUM meter. */
export const UNITS_PER_CARTON = 1;

const MAX_IDENTIFIER_CHARS = 100;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Stripe accepts timestamps up to 35 days in the past and 5 minutes ahead. */
export const MAX_PAST_SECONDS = 35 * 24 * 60 * 60;
export const MAX_FUTURE_SECONDS = 5 * 60;

export type ServicePeriod = { start: number; end: number };

/**
 * The billing-event timestamp for usage in this service period: one second
 * after the period starts. It is stable (a retry sends the same value), it is
 * inside the period, and with a test clock frozen at the period start it is
 * at most one second ahead of the clock.
 */
export function billingEventTimestamp(period: ServicePeriod): number {
  if (!Number.isInteger(period.start) || !Number.isInteger(period.end)) {
    throw new Error("Service period bounds must be whole Unix seconds.");
  }
  const timestamp = period.start + 1;
  if (timestamp >= period.end) {
    throw new Error("Service period is too short to hold a billing event.");
  }
  return timestamp;
}

/**
 * Checks a timestamp against Stripe's accepted window relative to `nowSeconds`.
 * Returns a reason, or null if it fits. Whether Stripe measures this against
 * real time or test-clock time is not documented; the gate records which.
 */
export function timestampWindowProblem(timestamp: number, nowSeconds: number): string | null {
  if (timestamp < nowSeconds - MAX_PAST_SECONDS) return "timestamp is more than 35 days in the past";
  if (timestamp > nowSeconds + MAX_FUTURE_SECONDS) return "timestamp is more than 5 minutes in the future";
  return null;
}

export function checkIdentifier(identifier: string): string | null {
  if (identifier.length === 0 || identifier.length > MAX_IDENTIFIER_CHARS) {
    return `identifier must be 1 to ${MAX_IDENTIFIER_CHARS} characters`;
  }
  if (!IDENTIFIER_PATTERN.test(identifier)) return "identifier may only contain letters, digits, - and _";
  return null;
}

export type MeterEventParams = {
  eventName: string;
  payload: { stripe_customer_id: string; value: string };
  identifier: string;
  timestamp: number;
};

/**
 * One carton, one event. In the application the identifier is RatedLine.id
 * (a UUID), so Stripe can drop a repeat of the same carton.
 */
export function buildMeterEventParams(input: {
  kind: BillableKind;
  stripeCustomerId: string;
  identifier: string;
  timestamp: number;
}): MeterEventParams {
  const problem = checkIdentifier(input.identifier);
  if (problem) throw new Error(`Invalid meter event: ${problem}.`);
  if (!input.stripeCustomerId.startsWith("cus_")) {
    throw new Error("Invalid meter event: stripeCustomerId must be a Stripe customer id.");
  }
  if (!Number.isInteger(input.timestamp) || input.timestamp <= 0) {
    throw new Error("Invalid meter event: timestamp must be whole Unix seconds.");
  }
  return {
    eventName: DEMO_PRICES[input.kind].meterEventName,
    payload: { stripe_customer_id: input.stripeCustomerId, value: String(UNITS_PER_CARTON) },
    identifier: input.identifier,
    timestamp: input.timestamp,
  };
}

/** The planned events for a count of billable cartons: FULL first, then REDUCED. */
export function planCartonEvents(
  counts: { full: number; reduced: number },
  newId: () => string,
): { identifier: string; kind: BillableKind }[] {
  for (const value of [counts.full, counts.reduced]) {
    if (!Number.isInteger(value) || value < 0) throw new Error("Carton counts must be non-negative integers.");
  }
  const events: { identifier: string; kind: BillableKind }[] = [];
  for (let i = 0; i < counts.full; i += 1) events.push({ identifier: newId(), kind: "FULL" });
  for (let i = 0; i < counts.reduced; i += 1) events.push({ identifier: newId(), kind: "REDUCED" });
  const ids = new Set(events.map((event) => event.identifier));
  if (ids.size !== events.length) throw new Error("Planned meter event identifiers must be unique.");
  return events;
}

/** Floors to a minute boundary (meter event summaries require minute-aligned bounds). */
export function floorToMinute(seconds: number): number {
  return Math.floor(seconds / 60) * 60;
}

export function ceilToMinute(seconds: number): number {
  return Math.ceil(seconds / 60) * 60;
}
