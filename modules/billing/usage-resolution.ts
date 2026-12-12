// Usage reconciliation decision (docs/LLD-billing.md section 9). Pure: no
// database, no SDK, no hidden clock. It decides; the R6 service reads the
// submission snapshot, asks Stripe for the totals, and performs the writes this
// decision allows.
//
// Inputs per meter (from the database snapshot): S = SENT + ADOPTED rows,
// U = unresolved rows (SENDING, UNCERTAIN, REJECTED_OR_DUPLICATE), P = PENDING
// rows (never attempted, so they cannot have landed). From Stripe: T, or null
// when the total could not be read.
//
// Evaluation order (each step only runs if the previous did not decide):
//  1. Invalid input fails closed: a thrown error (the route answers 500).
//  2. Snapshot changed between the two reads, or any claim unexpired:
//     PENDING for the whole call, nothing written (section 9, snapshot rule).
//  3. Either meter T > S + U: MANUAL_REVIEW_REQUIRED USAGE_OVERCOUNT, nothing
//     written for either meter.
//  4. Per meter, in table order:
//     a. T unknown: PENDING. Missing totals never offer a resend.
//     b. T = S + U and U > 0: RESOLVED, adopt this meter's unresolved rows.
//     c. T = S, U = 0, P = 0: MATCH.
//     d. Otherwise not conclusive:
//        - not quiet (a row written in the last 10 minutes): PENDING;
//        - T < S and 60 minutes or more since the last write:
//          MANUAL_REVIEW_REQUIRED USAGE_NOT_AGGREGATED (see PRECEDENCE NOTE 1);
//        - U > 0 and every unresolved row is UNCERTAIN and not stale:
//          SEND_AVAILABLE;
//        - U = 0 and P > 0: SEND_AVAILABLE (see PRECEDENCE NOTE 2);
//        - U > 0 and any unresolved row is stale or REJECTED_OR_DUPLICATE:
//          MANUAL_REVIEW_REQUIRED STALE_SUBMISSIONS;
//        - otherwise (U = 0, P = 0, T < S, under 60 minutes): PENDING.
//  5. The response is the most severe meter state: manual review > PENDING >
//     SEND_AVAILABLE > RESOLVED > MATCH. RESOLVED meters are adopted even when
//     the other meter needs review (each meter independently), except under
//     step 2 or 3.
//
// PRECEDENCE NOTE 1 (needs confirmation): the section 9 table lists the
// SEND_AVAILABLE and STALE_SUBMISSIONS rows before the USAGE_NOT_AGGREGATED
// row and says rows are evaluated in table order, so read literally a meter
// with T < S after 60 minutes and fresh UNCERTAIN rows (or only PENDING rows)
// would offer a resend. But T < S means events Stripe already accepted are
// still not counted, and resending other rows cannot fix that. The agreed R3
// requirement is that USAGE_NOT_AGGREGATED must not be bypassed by
// SEND_AVAILABLE, so it is checked first here. The result is the fail-closed
// one (manual review, nothing sent); it is recorded in the R3 PR for review.
//
// PRECEDENCE NOTE 2 (needs confirmation): T = S, U = 0, P > 0 (everything sent
// is counted, some rows were never attempted) matches no row of the table
// literally. It is treated as the table's "U = 0, P > 0" case: PENDING while not
// quiet, SEND_AVAILABLE once quiet. Sending never-attempted rows is safe (no
// earlier attempt can have landed), and nothing is written by reconciliation.
import { BILLABLE_KINDS, type BillableKind } from "./demo-pricing.ts";
import { meterCounts, type MeterSummary, type OutboxSummary } from "./outbox-state.ts";

/** Section 9: quiet = no Outbox row of the shipment written in the last 10 minutes. */
export const QUIET_SECONDS = 10 * 60;
/** Section 9: USAGE_NOT_AGGREGATED applies 60 minutes after the last write. */
export const NOT_AGGREGATED_SECONDS = 60 * 60;
export const PENDING_RETRY_AFTER_SECONDS = 15;

export type UsageResolutionState = "MATCH" | "RESOLVED" | "PENDING" | "SEND_AVAILABLE" | "MANUAL_REVIEW_REQUIRED";
export type UsageReviewReason = "USAGE_OVERCOUNT" | "STALE_SUBMISSIONS" | "USAGE_NOT_AGGREGATED";

export type MeterResolution = {
  state: UsageResolutionState;
  reason?: UsageReviewReason;
  /** Adopt this meter's unresolved rows from the snapshot. */
  adopt: boolean;
  /** Which rule decided, for logs and tests. */
  rule: string;
  S: number;
  U: number;
  P: number;
  T: number | null;
};

export type UsageResolution = {
  state: UsageResolutionState;
  reason?: UsageReviewReason;
  retryAfterSeconds?: number;
  /** Meters whose unresolved snapshot rows may be marked ADOPTED. Both false unless allowed. */
  adopt: Record<BillableKind, boolean>;
  /** True if, after the allowed adoption, no billable row is left unsent (RATED -> METERED may follow). */
  allSentAfterAdoption: boolean;
  meters: Record<BillableKind, MeterResolution>;
};

const SEVERITY: Record<UsageResolutionState, number> = {
  MATCH: 0,
  RESOLVED: 1,
  SEND_AVAILABLE: 2,
  PENDING: 3,
  MANUAL_REVIEW_REQUIRED: 4,
};

function assertCount(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative safe integer.`);
}

function validateMeter(kind: BillableKind, meter: MeterSummary): void {
  for (const [name, value] of Object.entries(meter)) assertCount(value, `${kind}.${name}`);
  if (meter.inconsistent > 0) throw new Error(`${kind} has Outbox rows in an undefined state.`);
  const parts = meter.pending + meter.sending + meter.uncertain + meter.rejectedOrDuplicate + meter.sent + meter.adopted;
  if (parts !== meter.total) throw new Error(`${kind} counts do not add up to its total.`);
  const { U } = meterCounts(meter);
  if (meter.activeClaims > meter.sending) throw new Error(`${kind} has more active claims than SENDING rows.`);
  if (meter.freshUncertain > meter.uncertain) throw new Error(`${kind} has more fresh UNCERTAIN rows than UNCERTAIN rows.`);
  if (meter.stale > U) throw new Error(`${kind} has more stale rows than unresolved rows.`);
  if (meter.freshUncertain + meter.stale > U) throw new Error(`${kind} fresh and stale counts overlap.`);
}

function secondsSince(time: Date, now: Date): number {
  return (now.getTime() - time.getTime()) / 1000;
}

function resolveMeter(meter: MeterSummary, T: number | null, quiet: boolean, sinceLastWrite: number): MeterResolution {
  const { S, U, P } = meterCounts(meter);
  const base = { S, U, P, T, adopt: false };
  if (T === null) return { ...base, state: "PENDING", rule: "TOTAL_UNKNOWN" };
  if (T > S + U) return { ...base, state: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_OVERCOUNT", rule: "OVERCOUNT" };
  if (T === S + U && U > 0) return { ...base, state: "RESOLVED", adopt: true, rule: "ALL_UNRESOLVED_LANDED" };
  if (T === S && U === 0 && P === 0) return { ...base, state: "MATCH", rule: "MATCH" };

  // Not conclusive: S <= T < S + U, T < S, or T = S with only PENDING rows left.
  if (!quiet) return { ...base, state: "PENDING", rule: "NOT_QUIET" };
  if (T < S && sinceLastWrite >= NOT_AGGREGATED_SECONDS) {
    return { ...base, state: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_NOT_AGGREGATED", rule: "NOT_AGGREGATED_AFTER_60_MIN" };
  }
  if (U > 0 && meter.freshUncertain === U) return { ...base, state: "SEND_AVAILABLE", rule: "FRESH_UNCERTAIN_ONLY" };
  if (U === 0 && P > 0) return { ...base, state: "SEND_AVAILABLE", rule: "PENDING_ONLY" };
  if (U > 0) return { ...base, state: "MANUAL_REVIEW_REQUIRED", reason: "STALE_SUBMISSIONS", rule: "STALE_OR_REJECTED" };
  return { ...base, state: "PENDING", rule: "AWAITING_AGGREGATION" };
}

export function resolveUsage(input: {
  /** The submission snapshot read before asking Stripe (summarizeOutbox). */
  summary: OutboxSummary;
  /** Stripe's totals for the period, per meter; null if not read. */
  totals: Record<BillableKind, number | null>;
  /** False if any snapshot row changed between the reads before and after asking Stripe. */
  snapshotUnchanged: boolean;
  now: Date;
}): UsageResolution {
  const { summary, totals, now } = input;
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error("now must be a valid Date.");
  if (typeof input.snapshotUnchanged !== "boolean") throw new Error("snapshotUnchanged must be a boolean.");
  for (const kind of BILLABLE_KINDS) {
    validateMeter(kind, summary[kind]);
    const T = totals[kind];
    if (T !== null) assertCount(T, `${kind} Stripe total`);
  }
  if (summary.FULL.total + summary.REDUCED.total === 0) throw new Error("There are no billable rows to reconcile.");
  const lastWrite = summary.lastWriteAt;
  if (!(lastWrite instanceof Date) || Number.isNaN(lastWrite.getTime())) throw new Error("lastWriteAt must be a valid Date.");

  const noAdoption = { FULL: false, REDUCED: false };
  const pendingAll = (rule: string): UsageResolution => {
    const meters = {} as Record<BillableKind, MeterResolution>;
    for (const kind of BILLABLE_KINDS) {
      meters[kind] = { ...meterCounts(summary[kind]), T: totals[kind], adopt: false, state: "PENDING", rule };
    }
    return { state: "PENDING", retryAfterSeconds: PENDING_RETRY_AFTER_SECONDS, adopt: noAdoption, allSentAfterAdoption: false, meters };
  };

  // Step 2: the snapshot rule.
  if (!input.snapshotUnchanged) return pendingAll("SNAPSHOT_CHANGED");
  if (BILLABLE_KINDS.some((kind) => summary[kind].activeClaims > 0)) return pendingAll("ACTIVE_CLAIM");

  const sinceLastWrite = secondsSince(lastWrite, now);
  const quiet = sinceLastWrite >= QUIET_SECONDS;
  const meters = {} as Record<BillableKind, MeterResolution>;
  for (const kind of BILLABLE_KINDS) meters[kind] = resolveMeter(summary[kind], totals[kind], quiet, sinceLastWrite);

  // Step 3: an overcount in either meter stops both.
  const overcount = BILLABLE_KINDS.find((kind) => meters[kind].reason === "USAGE_OVERCOUNT");
  if (overcount) {
    for (const kind of BILLABLE_KINDS) meters[kind] = { ...meters[kind], adopt: false };
    return { state: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_OVERCOUNT", adopt: noAdoption, allSentAfterAdoption: false, meters };
  }

  // Step 5: most severe state; RESOLVED meters adopt independently.
  let worst: BillableKind = BILLABLE_KINDS[0];
  for (const kind of BILLABLE_KINDS) {
    if (SEVERITY[meters[kind].state] > SEVERITY[meters[worst].state]) worst = kind;
  }
  const adopt = { FULL: meters.FULL.adopt, REDUCED: meters.REDUCED.adopt };
  const allSentAfterAdoption = BILLABLE_KINDS.every((kind) => meters[kind].P === 0 && (meters[kind].U === 0 || meters[kind].adopt));
  const state = meters[worst].state;
  return {
    state,
    ...(meters[worst].reason ? { reason: meters[worst].reason } : {}),
    ...(state === "PENDING" ? { retryAfterSeconds: PENDING_RETRY_AFTER_SECONDS } : {}),
    adopt,
    allSentAfterAdoption,
    meters,
  };
}
