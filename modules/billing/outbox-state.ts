// Outbox row state, derived from existing columns (docs/LLD-billing.md section
// 4.1 and section 8). Pure: no database, no SDK, no hidden clock. There is no
// state or attempts column: the state comes from sentAt, firstAttemptAt and a
// machine-readable prefix in the existing `error` column.
//
// Fail closed: a combination the LLD does not define is INCONSISTENT, which is
// never eligible to send and is reported by every caller as an unexpected
// error. Nothing here reads a payload or a secret.
import { BILLABLE_KINDS, type BillableKind } from "./demo-pricing.ts";
import { redactSecrets } from "../../lib/stripe-safety.ts";

/** Section 4.1: a SENDING claim expires 90 s after the row's updatedAt. */
export const CLAIM_EXPIRY_SECONDS = 90;
/** Section 4.1: unresolved rows whose firstAttemptAt is 23 hours old or older are stale. */
export const SUBMISSION_WINDOW_SECONDS = 23 * 3600;

const MAX_ERROR_DETAIL = 200;

export type OutboxState = "PENDING" | "SENDING" | "UNCERTAIN" | "REJECTED_OR_DUPLICATE" | "SENT" | "ADOPTED";
export type UnresolvedState = "SENDING" | "UNCERTAIN" | "REJECTED_OR_DUPLICATE";

export type OutboxRow = {
  meter: BillableKind;
  sentAt: Date | null;
  firstAttemptAt: Date | null;
  meterTimestamp: Date | null;
  error: string | null;
  updatedAt: Date;
};

export type DerivedOutboxState =
  | {
      state: OutboxState;
      /** SENDING only: the claim is within its 90 seconds. */
      activeClaim: boolean;
      /** UNCERTAIN only: it was an expired SENDING claim. */
      expiredClaim: boolean;
      /** Unresolved and firstAttemptAt is 23 hours old or older. */
      stale: boolean;
    }
  | { state: "INCONSISTENT"; problem: string };

const PREFIXES = ["SENDING", "UNCERTAIN", "REJECTED_OR_DUPLICATE", "ADOPTED"] as const;
type Prefix = (typeof PREFIXES)[number];

/** The `<STATE>:` prefix of the error column, matching the SQL `LIKE '<STATE>:%'`. */
export function errorPrefix(error: string | null): Prefix | null | "UNKNOWN" {
  if (error === null) return null;
  for (const prefix of PREFIXES) {
    if (error.startsWith(`${prefix}:`)) return prefix;
  }
  return "UNKNOWN";
}

function ageSeconds(time: Date, now: Date): number {
  return (now.getTime() - time.getTime()) / 1000;
}

function validDate(value: Date | null): boolean {
  return value === null || (value instanceof Date && !Number.isNaN(value.getTime()));
}

/**
 * Section 4.1, plus the two time rules:
 * - a SENDING claim is active while updatedAt is at most 90 s old (the claim
 *   SQL takes over only when `updatedAt < now() - 90 s`); an expired claim is
 *   UNCERTAIN;
 * - an unresolved row is stale once firstAttemptAt is 23 hours old or older
 *   (the claim SQL only claims rows with `firstAttemptAt > now() - 23 h`).
 */
export function deriveOutboxState(row: OutboxRow, now: Date): DerivedOutboxState {
  const inconsistent = (problem: string): DerivedOutboxState => ({ state: "INCONSISTENT", problem });
  if (!BILLABLE_KINDS.includes(row.meter)) return inconsistent("The meter is not FULL or REDUCED.");
  if (![row.sentAt, row.firstAttemptAt, row.meterTimestamp, row.updatedAt, now].every(validDate) || row.updatedAt === null) {
    return inconsistent("A timestamp is not a valid time.");
  }
  // firstAttemptAt and meterTimestamp are written together by the claim, and never reset.
  if ((row.firstAttemptAt === null) !== (row.meterTimestamp === null)) {
    return inconsistent("firstAttemptAt and meterTimestamp must be both set or both null.");
  }
  const prefix = errorPrefix(row.error);
  if (prefix === "UNKNOWN") return inconsistent("The error column has an unknown prefix.");

  const plain = { activeClaim: false, expiredClaim: false, stale: false };

  if (row.sentAt !== null) {
    if (row.firstAttemptAt === null) return inconsistent("A sent row has no firstAttemptAt.");
    if (prefix === null) return { state: "SENT", ...plain };
    if (prefix === "ADOPTED") return { state: "ADOPTED", ...plain };
    return inconsistent("A sent row carries an unresolved error prefix.");
  }

  if (row.firstAttemptAt === null) {
    if (prefix === null) return { state: "PENDING", ...plain };
    return inconsistent("A never-attempted row carries an error prefix.");
  }

  if (prefix === null) return inconsistent("An attempted, unsent row has no state prefix.");
  if (prefix === "ADOPTED") return inconsistent("An ADOPTED row has no sentAt.");

  const stale = ageSeconds(row.firstAttemptAt, now) >= SUBMISSION_WINDOW_SECONDS;
  if (prefix === "SENDING") {
    const active = ageSeconds(row.updatedAt, now) <= CLAIM_EXPIRY_SECONDS;
    if (active) return { state: "SENDING", activeClaim: true, expiredClaim: false, stale };
    return { state: "UNCERTAIN", activeClaim: false, expiredClaim: true, stale };
  }
  if (prefix === "UNCERTAIN") return { state: "UNCERTAIN", activeClaim: false, expiredClaim: false, stale };
  return { state: "REJECTED_OR_DUPLICATE", activeClaim: false, expiredClaim: false, stale };
}

export function isUnresolved(state: DerivedOutboxState["state"]): state is UnresolvedState {
  return state === "SENDING" || state === "UNCERTAIN" || state === "REJECTED_OR_DUPLICATE";
}

export type SendEligibility =
  | { eligible: true; attempt: "FIRST" | "RE_ATTEMPT" }
  | { eligible: false; reason: string };

/**
 * Section 8 step 3: a row may be claimed and sent only if it is PENDING, or
 * UNCERTAIN (including an expired SENDING claim) and not stale. Never:
 * SENDING with an active claim, REJECTED_OR_DUPLICATE, stale, SENT, ADOPTED or
 * INCONSISTENT. A missing Stripe total never makes a row eligible: this
 * function does not take one.
 */
export function sendEligibility(row: OutboxRow, now: Date): SendEligibility {
  const derived = deriveOutboxState(row, now);
  if (derived.state === "INCONSISTENT") return { eligible: false, reason: derived.problem };
  switch (derived.state) {
    case "PENDING":
      return { eligible: true, attempt: "FIRST" };
    case "UNCERTAIN":
      if (derived.stale) return { eligible: false, reason: "Stale: Stripe's identifier protection may have lapsed." };
      return { eligible: true, attempt: "RE_ATTEMPT" };
    case "SENDING":
      return { eligible: false, reason: "Another request holds an active claim." };
    case "REJECTED_OR_DUPLICATE":
      return { eligible: false, reason: "Rejected or duplicate rows are never resent." };
    case "SENT":
    case "ADOPTED":
      return { eligible: false, reason: "Already sent." };
  }
}

/**
 * The values a claim writes (section 8 step 4). firstAttemptAt and
 * meterTimestamp are filled only from null and never reset or moved, matching
 * the SQL `COALESCE`. A stored meterTimestamp that differs from the period's
 * derived one is a bug and is refused rather than overwritten.
 */
export function claimValues(input: {
  row: Pick<OutboxRow, "firstAttemptAt" | "meterTimestamp">;
  claimedAt: Date;
  /** Unix seconds: the subscription period start + 1 (meterTimestampFor). */
  periodMeterTimestamp: number;
  claimToken: string;
}): { error: string; firstAttemptAt: Date; meterTimestamp: Date } {
  const derivedTimestamp = new Date(input.periodMeterTimestamp * 1000);
  if (!Number.isInteger(input.periodMeterTimestamp) || Number.isNaN(derivedTimestamp.getTime())) {
    throw new Error("The period meter timestamp must be whole Unix seconds.");
  }
  if (input.row.meterTimestamp !== null && input.row.meterTimestamp.getTime() !== derivedTimestamp.getTime()) {
    throw new Error("The stored meterTimestamp differs from the period's; it is never overwritten.");
  }
  return {
    error: claimError(input.claimToken),
    firstAttemptAt: input.row.firstAttemptAt ?? input.claimedAt,
    meterTimestamp: input.row.meterTimestamp ?? derivedTimestamp,
  };
}

// ---------------------------------------------------------------------------
// error column values: `<STATE>: <redacted detail>`
// ---------------------------------------------------------------------------

const CLAIM_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function detail(text: string): string {
  // One line, redacted, bounded. Never a payload.
  return redactSecrets(text).replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_ERROR_DETAIL);
}

/** `SENDING: <claim token>`; the token is a fresh random UUID per claim. */
export function claimError(claimToken: string): string {
  if (!CLAIM_TOKEN_PATTERN.test(claimToken)) throw new Error("The claim token must be a lowercase UUID.");
  return `SENDING: ${claimToken}`;
}

/** True only for the exact claim (section 8: result writes match the exact token). */
export function isExactClaim(error: string | null, claimToken: string): boolean {
  return error !== null && CLAIM_TOKEN_PATTERN.test(claimToken) && error === `SENDING: ${claimToken}`;
}

export function uncertainError(reason: string): string {
  return `UNCERTAIN: ${detail(reason)}`;
}

export function rejectedOrDuplicateError(code: string | null): string {
  return `REJECTED_OR_DUPLICATE: ${detail(code ?? "no code")}`;
}

export function adoptedError(reason: string): string {
  return `ADOPTED: ${detail(reason)}`;
}

// ---------------------------------------------------------------------------
// Per-meter summary
// ---------------------------------------------------------------------------

export type MeterSummary = {
  total: number;
  pending: number;
  sending: number;
  uncertain: number;
  rejectedOrDuplicate: number;
  sent: number;
  adopted: number;
  /** Unresolved rows that are stale. */
  stale: number;
  /** SENDING rows within their 90 seconds. */
  activeClaims: number;
  /** UNCERTAIN rows that are not stale (resendable under the same identifier). */
  freshUncertain: number;
  inconsistent: number;
};

export type OutboxSummary = Record<BillableKind, MeterSummary> & {
  /** max(updatedAt) over every row of the shipment, or null with no rows. */
  lastWriteAt: Date | null;
};

function emptyMeter(): MeterSummary {
  return {
    total: 0, pending: 0, sending: 0, uncertain: 0, rejectedOrDuplicate: 0, sent: 0, adopted: 0,
    stale: 0, activeClaims: 0, freshUncertain: 0, inconsistent: 0,
  };
}

export function summarizeOutbox(rows: readonly OutboxRow[], now: Date): OutboxSummary {
  const summary: OutboxSummary = { FULL: emptyMeter(), REDUCED: emptyMeter(), lastWriteAt: null };
  for (const row of rows) {
    const meter = BILLABLE_KINDS.includes(row.meter) ? summary[row.meter] : null;
    if (validDate(row.updatedAt) && row.updatedAt !== null) {
      if (summary.lastWriteAt === null || row.updatedAt.getTime() > summary.lastWriteAt.getTime()) {
        summary.lastWriteAt = row.updatedAt;
      }
    }
    if (meter === null) throw new Error("An Outbox row has a meter other than FULL or REDUCED.");
    meter.total += 1;
    const derived = deriveOutboxState(row, now);
    switch (derived.state) {
      case "INCONSISTENT":
        meter.inconsistent += 1;
        break;
      case "PENDING":
        meter.pending += 1;
        break;
      case "SENT":
        meter.sent += 1;
        break;
      case "ADOPTED":
        meter.adopted += 1;
        break;
      case "SENDING":
        meter.sending += 1;
        if (derived.activeClaim) meter.activeClaims += 1;
        if (derived.stale) meter.stale += 1;
        break;
      case "UNCERTAIN":
        meter.uncertain += 1;
        if (derived.stale) meter.stale += 1;
        else meter.freshUncertain += 1;
        break;
      case "REJECTED_OR_DUPLICATE":
        meter.rejectedOrDuplicate += 1;
        if (derived.stale) meter.stale += 1;
        break;
    }
  }
  return summary;
}

/** S, U and P of section 9 for one meter. */
export function meterCounts(meter: MeterSummary): { S: number; U: number; P: number } {
  return { S: meter.sent + meter.adopted, U: meter.sending + meter.uncertain + meter.rejectedOrDuplicate, P: meter.pending };
}
