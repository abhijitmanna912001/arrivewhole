import { describe, expect, it } from "vitest";
import type { MeterSummary, OutboxSummary } from "@/modules/billing/outbox-state";
import { NOT_AGGREGATED_SECONDS, QUIET_SECONDS, resolveUsage } from "@/modules/billing/usage-resolution";

const NOW = new Date("2026-12-12T12:00:00Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const QUIET = ago(QUIET_SECONDS);
const BUSY = ago(QUIET_SECONDS - 1);
const OLD = ago(NOT_AGGREGATED_SECONDS);

type Parts = Partial<{
  sent: number;
  adopted: number;
  pending: number;
  freshUncertain: number;
  staleUncertain: number;
  rejected: number;
  staleRejected: number;
  activeSending: number;
}>;

function meter(p: Parts = {}): MeterSummary {
  const sent = p.sent ?? 0;
  const adopted = p.adopted ?? 0;
  const pending = p.pending ?? 0;
  const freshUncertain = p.freshUncertain ?? 0;
  const staleUncertain = p.staleUncertain ?? 0;
  const rejected = (p.rejected ?? 0) + (p.staleRejected ?? 0);
  const sending = p.activeSending ?? 0;
  const uncertain = freshUncertain + staleUncertain;
  return {
    total: sent + adopted + pending + uncertain + rejected + sending,
    pending, sending, uncertain, rejectedOrDuplicate: rejected, sent, adopted,
    stale: staleUncertain + (p.staleRejected ?? 0),
    activeClaims: sending,
    freshUncertain,
    inconsistent: 0,
  };
}

function summary(full: Parts, reduced: Parts, lastWriteAt: Date = QUIET): OutboxSummary {
  return { FULL: meter(full), REDUCED: meter(reduced), lastWriteAt };
}

const resolve = (
  s: OutboxSummary,
  totals: { FULL: number | null; REDUCED: number | null },
  snapshotUnchanged = true,
) => resolveUsage({ summary: s, totals, snapshotUnchanged, now: NOW });

// The demo: 5 FULL and 2 REDUCED billable cartons.
describe("each outcome of the section 9 table", () => {
  it("MATCH: everything sent is counted", () => {
    const r = resolve(summary({ sent: 5 }, { sent: 2 }), { FULL: 5, REDUCED: 2 });
    expect(r).toMatchObject({ state: "MATCH", adopt: { FULL: false, REDUCED: false }, allSentAfterAdoption: true });
  });

  it("RESOLVED: T = S + U adopts the unresolved rows", () => {
    const r = resolve(summary({ sent: 4, freshUncertain: 1 }, { sent: 2 }), { FULL: 5, REDUCED: 2 });
    expect(r).toMatchObject({ state: "RESOLVED", adopt: { FULL: true, REDUCED: false }, allSentAfterAdoption: true });
  });

  it("PENDING with retryAfterSeconds while not quiet", () => {
    const r = resolve(summary({ sent: 5 }, { sent: 2 }, BUSY), { FULL: 4, REDUCED: 2 });
    expect(r).toMatchObject({ state: "PENDING", retryAfterSeconds: 15 });
    expect(r.meters.FULL.rule).toBe("NOT_QUIET");
  });

  it("SEND_AVAILABLE: quiet, and every unresolved row is UNCERTAIN and fresh", () => {
    const r = resolve(summary({ sent: 4, freshUncertain: 1 }, { sent: 2 }), { FULL: 4, REDUCED: 2 });
    expect(r).toMatchObject({ state: "SEND_AVAILABLE", adopt: { FULL: false, REDUCED: false } });
  });

  it("SEND_AVAILABLE: quiet, U = 0 and P > 0", () => {
    const r = resolve(summary({ sent: 3, pending: 2 }, { sent: 2 }), { FULL: 2, REDUCED: 2 });
    expect(r.meters.FULL).toMatchObject({ state: "SEND_AVAILABLE", rule: "PENDING_ONLY" });
  });

  it("MANUAL_REVIEW_REQUIRED STALE_SUBMISSIONS: quiet with a stale row", () => {
    const r = resolve(summary({ sent: 4, staleUncertain: 1 }, { sent: 2 }), { FULL: 4, REDUCED: 2 });
    expect(r).toMatchObject({ state: "MANUAL_REVIEW_REQUIRED", reason: "STALE_SUBMISSIONS" });
  });

  it("MANUAL_REVIEW_REQUIRED STALE_SUBMISSIONS: quiet with a REJECTED_OR_DUPLICATE row", () => {
    const r = resolve(summary({ sent: 4, rejected: 1 }, { sent: 2 }), { FULL: 4, REDUCED: 2 });
    expect(r).toMatchObject({ state: "MANUAL_REVIEW_REQUIRED", reason: "STALE_SUBMISSIONS" });
  });

  it("MANUAL_REVIEW_REQUIRED USAGE_OVERCOUNT: T > S + U", () => {
    const r = resolve(summary({ sent: 5 }, { sent: 2 }), { FULL: 6, REDUCED: 2 });
    expect(r).toMatchObject({ state: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_OVERCOUNT" });
  });

  it("MANUAL_REVIEW_REQUIRED USAGE_NOT_AGGREGATED: T < S 60 minutes after the last write", () => {
    const r = resolve(summary({ sent: 5 }, { sent: 2 }, OLD), { FULL: 4, REDUCED: 2 });
    expect(r).toMatchObject({ state: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_NOT_AGGREGATED" });
  });
});

describe("mandatory precedence regressions", () => {
  it("an overcount in either meter prevents adoption and writes for both meters", () => {
    const r = resolve(summary({ sent: 4, freshUncertain: 1 }, { sent: 2 }), { FULL: 5, REDUCED: 3 });
    expect(r).toMatchObject({ state: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_OVERCOUNT", adopt: { FULL: false, REDUCED: false } });
    expect(r.meters.FULL.adopt).toBe(false);
    const r2 = resolve(summary({ sent: 5, freshUncertain: 0 }, { sent: 1, freshUncertain: 1 }), { FULL: 7, REDUCED: 2 });
    expect(r2.adopt).toEqual({ FULL: false, REDUCED: false });
  });

  it("exact positive evidence resolves uncertain, stale and rejected submissions", () => {
    const r = resolve(summary({ sent: 2, freshUncertain: 1, staleUncertain: 1, staleRejected: 1 }, { sent: 2 }), { FULL: 5, REDUCED: 2 });
    expect(r).toMatchObject({ state: "RESOLVED", adopt: { FULL: true, REDUCED: false } });
  });

  it("exact positive evidence adopts even before the quiet period, when the snapshot is stable", () => {
    const r = resolve(summary({ sent: 4, freshUncertain: 1 }, { sent: 2 }, BUSY), { FULL: 5, REDUCED: 2 });
    expect(r.adopt.FULL).toBe(true);
  });

  it("an active claim prevents adoption", () => {
    const r = resolve(summary({ sent: 3, freshUncertain: 1, activeSending: 1 }, { sent: 2 }), { FULL: 5, REDUCED: 2 });
    expect(r).toMatchObject({ state: "PENDING", adopt: { FULL: false, REDUCED: false } });
    expect(r.meters.FULL.rule).toBe("ACTIVE_CLAIM");
  });

  it("an active claim on the other meter also prevents adoption", () => {
    const r = resolve(summary({ sent: 4, freshUncertain: 1 }, { sent: 1, activeSending: 1 }), { FULL: 5, REDUCED: 2 });
    expect(r.adopt).toEqual({ FULL: false, REDUCED: false });
  });

  it("a changed submission snapshot prevents adoption", () => {
    const r = resolve(summary({ sent: 4, freshUncertain: 1 }, { sent: 2 }), { FULL: 5, REDUCED: 2 }, false);
    expect(r).toMatchObject({ state: "PENDING", adopt: { FULL: false, REDUCED: false } });
    expect(r.meters.FULL.rule).toBe("SNAPSHOT_CHANGED");
  });

  it("a changed snapshot is checked before an apparent overcount", () => {
    const r = resolve(summary({ sent: 4 }, { sent: 2 }), { FULL: 5, REDUCED: 2 }, false);
    expect(r.state).toBe("PENDING");
  });

  it("pending rows are never adopted as submitted", () => {
    // T counts 5 FULL but only S + U = 4 could have landed; the PENDING row cannot be one of them.
    const r = resolve(summary({ sent: 4, pending: 1 }, { sent: 2 }), { FULL: 5, REDUCED: 2 });
    expect(r).toMatchObject({ state: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_OVERCOUNT", adopt: { FULL: false, REDUCED: false } });
    const r2 = resolve(summary({ sent: 4, pending: 1 }, { sent: 2 }), { FULL: 4, REDUCED: 2 });
    expect(r2.adopt.FULL).toBe(false);
    expect(r2.allSentAfterAdoption).toBe(false);
  });

  it("stale and REJECTED_OR_DUPLICATE rows are never made resendable", () => {
    for (const parts of [{ sent: 4, staleUncertain: 1 }, { sent: 4, rejected: 1 }, { sent: 3, freshUncertain: 1, staleRejected: 1 }]) {
      const r = resolve(summary(parts, { sent: 2 }), { FULL: 4, REDUCED: 2 });
      expect(r.state).not.toBe("SEND_AVAILABLE");
      expect(r.meters.FULL.state).toBe("MANUAL_REVIEW_REQUIRED");
    }
  });

  it("missing or incomplete Stripe totals never authorize a resend", () => {
    const r = resolve(summary({ sent: 4, freshUncertain: 1 }, { pending: 2 }), { FULL: null, REDUCED: null });
    expect(r.state).toBe("PENDING");
    expect(r.meters.REDUCED).toMatchObject({ state: "PENDING", rule: "TOTAL_UNKNOWN" });
    const partial = resolve(summary({ sent: 4, freshUncertain: 1 }, { sent: 2 }), { FULL: null, REDUCED: 2 });
    expect(partial.meters.FULL.state).toBe("PENDING");
    expect(partial.adopt.FULL).toBe(false);
  });

  it("the 10-minute quiet boundary: 599 s is busy, 600 s is quiet", () => {
    const parts = { sent: 4, freshUncertain: 1 };
    expect(resolve(summary(parts, { sent: 2 }, ago(QUIET_SECONDS - 1)), { FULL: 4, REDUCED: 2 }).state).toBe("PENDING");
    expect(resolve(summary(parts, { sent: 2 }, ago(QUIET_SECONDS)), { FULL: 4, REDUCED: 2 }).state).toBe("SEND_AVAILABLE");
  });

  it("the 60-minute unresolved-undercount boundary: 3599 s waits, 3600 s needs review", () => {
    expect(resolve(summary({ sent: 5 }, { sent: 2 }, ago(NOT_AGGREGATED_SECONDS - 1)), { FULL: 4, REDUCED: 2 })).toMatchObject({
      state: "PENDING",
    });
    expect(resolve(summary({ sent: 5 }, { sent: 2 }, ago(NOT_AGGREGATED_SECONDS)), { FULL: 4, REDUCED: 2 })).toMatchObject({
      state: "MANUAL_REVIEW_REQUIRED",
      reason: "USAGE_NOT_AGGREGATED",
    });
  });

  it("USAGE_NOT_AGGREGATED is not bypassed by SEND_AVAILABLE (precedence note 1)", () => {
    const withFresh = resolve(summary({ sent: 4, freshUncertain: 1 }, { sent: 2 }, OLD), { FULL: 3, REDUCED: 2 });
    expect(withFresh).toMatchObject({ state: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_NOT_AGGREGATED" });
    const withPending = resolve(summary({ sent: 4, pending: 1 }, { sent: 2 }, OLD), { FULL: 3, REDUCED: 2 });
    expect(withPending).toMatchObject({ state: "MANUAL_REVIEW_REQUIRED", reason: "USAGE_NOT_AGGREGATED" });
  });

  it("S <= T < S + U after 60 minutes is not USAGE_NOT_AGGREGATED (T is not below S)", () => {
    const r = resolve(summary({ sent: 4, freshUncertain: 1 }, { sent: 2 }, OLD), { FULL: 4, REDUCED: 2 });
    expect(r.state).toBe("SEND_AVAILABLE");
  });

  it("T = S with only PENDING rows left waits while busy, then offers a send (precedence note 2)", () => {
    expect(resolve(summary({ sent: 3, pending: 2 }, { sent: 2 }, BUSY), { FULL: 3, REDUCED: 2 }).state).toBe("PENDING");
    expect(resolve(summary({ sent: 3, pending: 2 }, { sent: 2 }), { FULL: 3, REDUCED: 2 }).state).toBe("SEND_AVAILABLE");
  });

  it("cross-meter severity: manual review > PENDING > SEND_AVAILABLE > RESOLVED > MATCH", () => {
    const cases: [Parts, number, Parts, number, string][] = [
      [{ sent: 5 }, 5, { sent: 2 }, 2, "MATCH"],
      [{ sent: 5 }, 5, { sent: 1, freshUncertain: 1 }, 2, "RESOLVED"],
      [{ sent: 4, freshUncertain: 1 }, 5, { sent: 1, freshUncertain: 1 }, 1, "SEND_AVAILABLE"],
      [{ sent: 4, freshUncertain: 1 }, 4, { sent: 2 }, 1, "PENDING"],
      [{ sent: 4, staleUncertain: 1 }, 4, { sent: 2 }, 1, "MANUAL_REVIEW_REQUIRED"],
    ];
    for (const [full, tFull, reduced, tReduced, expected] of cases) {
      expect(resolve(summary(full, reduced), { FULL: tFull, REDUCED: tReduced }).state).toBe(expected);
    }
  });

  it("a RESOLVED meter still adopts while the other meter needs review (no overcount)", () => {
    const r = resolve(summary({ sent: 4, freshUncertain: 1 }, { sent: 1, staleUncertain: 1 }), { FULL: 5, REDUCED: 1 });
    expect(r).toMatchObject({ state: "MANUAL_REVIEW_REQUIRED", reason: "STALE_SUBMISSIONS", adopt: { FULL: true, REDUCED: false } });
    expect(r.allSentAfterAdoption).toBe(false);
  });
});

describe("invalid input fails closed", () => {
  const ok = summary({ sent: 5 }, { sent: 2 });
  it.each([
    ["negative total", { FULL: -1, REDUCED: 2 }],
    ["fractional total", { FULL: 4.5, REDUCED: 2 }],
    ["unsafe total", { FULL: Number.MAX_SAFE_INTEGER + 1, REDUCED: 2 }],
    ["NaN total", { FULL: Number.NaN, REDUCED: 2 }],
  ])("%s", (_name, totals) => {
    expect(() => resolve(ok, totals)).toThrow();
  });

  it("negative or fractional local counts", () => {
    expect(() => resolve({ ...ok, FULL: { ...ok.FULL, sent: -1, total: 4 } }, { FULL: 5, REDUCED: 2 })).toThrow();
    expect(() => resolve({ ...ok, FULL: { ...ok.FULL, sent: 4.5, total: 4.5 } }, { FULL: 5, REDUCED: 2 })).toThrow();
  });

  it("counts that do not add up, overlapping fresh and stale, or inconsistent rows", () => {
    expect(() => resolve({ ...ok, FULL: { ...ok.FULL, total: 6 } }, { FULL: 5, REDUCED: 2 })).toThrow();
    expect(() => resolve({ ...ok, FULL: { ...meter({ sent: 4, freshUncertain: 1 }), stale: 1 } }, { FULL: 5, REDUCED: 2 })).toThrow();
    expect(() => resolve({ ...ok, FULL: { ...ok.FULL, inconsistent: 1, total: 6 } }, { FULL: 5, REDUCED: 2 })).toThrow();
  });

  it("no billable rows, or no last write time", () => {
    expect(() => resolve(summary({}, {}), { FULL: 0, REDUCED: 0 })).toThrow();
    expect(() => resolve({ ...ok, lastWriteAt: null }, { FULL: 5, REDUCED: 2 })).toThrow();
  });
});
