// Deterministic times and test-clock targets (docs/LLD-billing.md sections 5,
// 6.3, 8, 10, 11 and 12). Pure: no SDK, no database, no environment and no
// hidden clock. Every time-dependent decision takes `now` explicitly.
//
// Stripe-facing values are whole Unix seconds. Database values arrive as Date
// and are converted here, so every caller derives the same number.
//
// These functions only compute and refuse. They do not prove that Stripe
// accepts a value: AT-1 must still confirm a recent-past frozen_time, and a
// rejected parameter fails closed instead of being replaced by another value.
import { billingEventTimestamp, floorToMinute } from "./meter-events.ts";

export const SECONDS_PER_MINUTE = 60;
export const SECONDS_PER_HOUR = 3600;
export const SECONDS_PER_DAY = 86_400;

/** Unix seconds accepted as a plausible billing time: 2000-01-01 to 2100-01-01 UTC. */
export const MIN_SAFE_UNIX_SECONDS = 946_684_800;
export const MAX_SAFE_UNIX_SECONDS = 4_102_444_800;

/** Section 7: checkout requires a shipment under 30 days old (meter events allow 35 days in the past). */
export const MAX_SHIPMENT_AGE_SECONDS = 30 * SECONDS_PER_DAY;

/** Section 5: Checkout Session windows are 30 minutes; expires_at = windowStart + 3600. */
export const CHECKOUT_WINDOW_SECONDS = 30 * SECONDS_PER_MINUTE;
export const CHECKOUT_EXPIRES_AFTER_WINDOW_START_SECONDS = SECONDS_PER_HOUR;

/** Section 5: close advances to period end + 60 s; collect to period end + 3600 + 300 s. */
export const CLOSE_TARGET_OFFSET_SECONDS = 60;
export const COLLECT_TARGET_OFFSET_SECONDS = SECONDS_PER_HOUR + 300;
/** Section 10: collect requires automatically_finalizes_at <= collect target - 60. */
export const FINALIZE_MARGIN_SECONDS = 60;

/**
 * The prices are monthly (checkPrice requires interval month, count 1), so a
 * stored service period must be one calendar month: 28 to 31 days. Anything
 * else is refused, because every clock target must stay before the next period
 * ends (section 12: no second cycle is billed).
 */
export const MIN_PERIOD_SECONDS = 28 * SECONDS_PER_DAY;
export const MAX_PERIOD_SECONDS = 31 * SECONDS_PER_DAY;

export type Result<T> = { ok: true; value: T } | { ok: false; problem: string };

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

function fail<T>(problem: string): Result<T> {
  return { ok: false, problem };
}

function isSafeUnixSeconds(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_SAFE_UNIX_SECONDS && value <= MAX_SAFE_UNIX_SECONDS;
}

/**
 * A Date to whole Unix seconds (floored). Throws on an invalid or out-of-range
 * Date: callers pass database values, and an impossible one is a bug.
 */
export function toUnixSeconds(date: Date, label = "time"): number {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Error(`${label} must be a valid Date.`);
  }
  const seconds = Math.floor(date.getTime() / 1000);
  if (!isSafeUnixSeconds(seconds)) throw new Error(`${label} is outside the supported range.`);
  return seconds;
}

/** Throws unless `value` is whole Unix seconds in the supported range. */
export function assertUnixSeconds(value: number, label = "time"): number {
  if (!isSafeUnixSeconds(value)) throw new Error(`${label} must be whole Unix seconds in the supported range.`);
  return value;
}

// ---------------------------------------------------------------------------
// Test clock frozen_time and shipment age
// ---------------------------------------------------------------------------

/**
 * Section 5: the clock's frozen_time is Shipment.createdAt floored to the
 * minute. It is derived from a stored value, so every retry sends the same one.
 */
export function clockFrozenTime(shipmentCreatedAt: Date): number {
  return floorToMinute(toUnixSeconds(shipmentCreatedAt, "Shipment.createdAt"));
}

/**
 * Section 7 precondition: the shipment is under 30 days old, so meter events
 * stamped inside its first period stay within Stripe's 35-day window. Returns
 * a problem, or null. A creation time in the future is also refused.
 */
export function shipmentAgeProblem(shipmentCreatedAt: Date, now: Date): string | null {
  const created = toUnixSeconds(shipmentCreatedAt, "Shipment.createdAt");
  const current = toUnixSeconds(now, "now");
  if (created > current) return "Shipment.createdAt is in the future.";
  if (current - created >= MAX_SHIPMENT_AGE_SECONDS) return "The shipment is 30 days old or older.";
  return null;
}

// ---------------------------------------------------------------------------
// Checkout Session window
// ---------------------------------------------------------------------------

export type CheckoutWindow = { windowStart: number; expiresAt: number };

/**
 * Section 5: windowStart is `now` floored to 30 minutes and expires_at is
 * windowStart + 3600, so a session created in the window lives 30 to 60
 * minutes. Two requests in the same window build the identical request.
 *
 * Limitation: in a window's last seconds, network delay can make Stripe see
 * less than 30 minutes and reject the create (a definite REJECTED, nothing
 * created). The next operator call is in the next window and succeeds.
 */
export function checkoutWindow(now: Date): CheckoutWindow {
  const current = toUnixSeconds(now, "now");
  const windowStart = Math.floor(current / CHECKOUT_WINDOW_SECONDS) * CHECKOUT_WINDOW_SECONDS;
  return { windowStart, expiresAt: windowStart + CHECKOUT_EXPIRES_AFTER_WINDOW_START_SECONDS };
}

// ---------------------------------------------------------------------------
// Service period, meter timestamp and clock targets
// ---------------------------------------------------------------------------

export type Period = { start: number; end: number };

/**
 * Validates a stored service period: both bounds present, whole seconds in
 * range, start before end, and one calendar month long. Fails closed with a
 * problem instead of guessing.
 */
export function storedPeriod(start: Date | null, end: Date | null): Result<Period> {
  if (start === null && end === null) return fail("The billing period is not stored yet.");
  if (start === null || end === null) return fail("Only one billing period bound is stored.");
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return fail("A billing period bound is not a valid time.");
  if (start.getTime() % 1000 !== 0 || end.getTime() % 1000 !== 0) {
    return fail("Billing period bounds must be whole seconds.");
  }
  const s = Math.floor(start.getTime() / 1000);
  const e = Math.floor(end.getTime() / 1000);
  if (!isSafeUnixSeconds(s) || !isSafeUnixSeconds(e)) return fail("A billing period bound is outside the supported range.");
  return checkPeriod({ start: s, end: e });
}

export function checkPeriod(period: Period): Result<Period> {
  if (!isSafeUnixSeconds(period.start) || !isSafeUnixSeconds(period.end)) {
    return fail("Billing period bounds must be whole Unix seconds in the supported range.");
  }
  if (period.start >= period.end) return fail("The billing period must start before it ends.");
  const length = period.end - period.start;
  if (length < MIN_PERIOD_SECONDS || length > MAX_PERIOD_SECONDS) {
    return fail("The billing period is not one calendar month (28 to 31 days).");
  }
  return ok(period);
}

/**
 * Section 8: the meter event timestamp is the period start + 1 second, never a
 * reading time. Reuses the gate's billingEventTimestamp.
 */
export function meterTimestampFor(period: Period): number {
  const checked = checkPeriod(period);
  if (!checked.ok) throw new Error(checked.problem);
  return billingEventTimestamp(checked.value);
}

export type ClockTargets = {
  /** Section 10: period end + 60. */
  close: number;
  /** Section 11: period end + 3600 + 300. */
  collect: number;
  /** Section 10: the invoice must finalize no later than this (collect - 60). */
  latestFinalizeAt: number;
};

/**
 * Both targets come from the stored period end only. Each is far before the
 * next period could end (at least 28 days later), so advancing to them never
 * bills a second cycle.
 */
export function clockTargets(period: Period): ClockTargets {
  const checked = checkPeriod(period);
  if (!checked.ok) throw new Error(checked.problem);
  const close = checked.value.end + CLOSE_TARGET_OFFSET_SECONDS;
  const collect = checked.value.end + COLLECT_TARGET_OFFSET_SECONDS;
  if (collect - checked.value.end >= MIN_PERIOD_SECONDS) {
    throw new Error("A clock target would reach the next billing period.");
  }
  return { close, collect, latestFinalizeAt: collect - FINALIZE_MARGIN_SECONDS };
}

// ---------------------------------------------------------------------------
// Clock advance decision (section 12 safeguards)
// ---------------------------------------------------------------------------

export type ClockSnapshot = {
  id: string;
  name: string;
  /** Stripe statuses: ready, advancing, internal_failure. Anything else is unknown. */
  status: string;
  frozen_time: number;
};

export type ClockAdvanceDecision =
  /** Send the advance with this target. */
  | { kind: "ADVANCE"; target: number }
  /** frozen_time is at or past the target: nothing is sent (section 6.3). */
  | { kind: "AT_TARGET" }
  /** Stripe is still advancing: wait (202 ADVANCING), send nothing. */
  | { kind: "ADVANCING" }
  /** The clock reported internal_failure. */
  | { kind: "CLOCK_FAILED" }
  /** A section 12 safeguard does not hold: refuse, send nothing. */
  | { kind: "REFUSED"; problem: string };

/**
 * Decides whether one advance may be sent. Every section 12 safeguard must
 * hold; otherwise the advance is refused. The target comes from stored fields
 * only (clockTargets), and an advance is never sent when the clock is already
 * at or past it.
 *
 * Not decided here: the payment-attempt rule (no advance after attempt_count
 * >= 1) lives with the invoice checks, and the sandbox key check lives in the
 * adapter.
 */
export function decideClockAdvance(input: {
  simulatedTime: boolean;
  clock: ClockSnapshot;
  expected: { clockId: string; customerId: string };
  target: number;
}): ClockAdvanceDecision {
  const { clock, expected } = input;
  if (!input.simulatedTime) return { kind: "REFUSED", problem: "Simulated time is not enabled." };
  if (!isSafeUnixSeconds(input.target)) return { kind: "REFUSED", problem: "The clock target is not a valid time." };
  if (clock.id !== expected.clockId) return { kind: "REFUSED", problem: "The clock is not this customer's stored clock." };
  if (clock.name !== clockName(expected.customerId)) {
    return { kind: "REFUSED", problem: "The clock name does not match this customer." };
  }
  if (!isSafeUnixSeconds(clock.frozen_time)) return { kind: "REFUSED", problem: "The clock time is not a valid time." };
  switch (clock.status) {
    case "internal_failure":
      return { kind: "CLOCK_FAILED" };
    case "advancing":
      return { kind: "ADVANCING" };
    case "ready":
      if (clock.frozen_time >= input.target) return { kind: "AT_TARGET" };
      return { kind: "ADVANCE", target: input.target };
    default:
      return { kind: "REFUSED", problem: "The clock status is not recognised." };
  }
}

/** Section 5: the clock's name. Kept here so the advance check and the create parameters agree. */
export function clockName(customerId: string): string {
  return `arrivewhole-${customerId}`;
}
