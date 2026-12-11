import { describe, expect, it } from "vitest";
import {
  CLAIM_EXPIRY_SECONDS,
  SUBMISSION_WINDOW_SECONDS,
  adoptedError,
  claimError,
  claimValues,
  deriveOutboxState,
  errorPrefix,
  isExactClaim,
  meterCounts,
  rejectedOrDuplicateError,
  sendEligibility,
  summarizeOutbox,
  uncertainError,
  type OutboxRow,
} from "@/modules/billing/outbox-state";

const NOW = new Date("2026-12-12T12:00:00Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const STAMP = new Date("2026-12-01T00:00:01Z");
const TOKEN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER_TOKEN = "aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff";

function row(overrides: Partial<OutboxRow> = {}): OutboxRow {
  return { meter: "FULL", sentAt: null, firstAttemptAt: null, meterTimestamp: null, error: null, updatedAt: ago(3600), ...overrides };
}
const attempted = (overrides: Partial<OutboxRow> = {}) =>
  row({ firstAttemptAt: ago(600), meterTimestamp: STAMP, updatedAt: ago(600), ...overrides });

describe("deriveOutboxState: the six agreed states", () => {
  it("PENDING: never attempted", () => {
    expect(deriveOutboxState(row(), NOW)).toMatchObject({ state: "PENDING", stale: false });
  });

  it("SENDING: an active claim", () => {
    expect(deriveOutboxState(attempted({ error: `SENDING: ${TOKEN}`, updatedAt: ago(10) }), NOW)).toMatchObject({
      state: "SENDING",
      activeClaim: true,
    });
  });

  it("UNCERTAIN: explicit, or an expired SENDING claim", () => {
    expect(deriveOutboxState(attempted({ error: "UNCERTAIN: timeout" }), NOW)).toMatchObject({ state: "UNCERTAIN", expiredClaim: false });
    expect(deriveOutboxState(attempted({ error: `SENDING: ${TOKEN}`, updatedAt: ago(91) }), NOW)).toMatchObject({
      state: "UNCERTAIN",
      expiredClaim: true,
    });
  });

  it("REJECTED_OR_DUPLICATE, SENT and ADOPTED", () => {
    expect(deriveOutboxState(attempted({ error: "REJECTED_OR_DUPLICATE: 400" }), NOW)).toMatchObject({ state: "REJECTED_OR_DUPLICATE" });
    expect(deriveOutboxState(attempted({ sentAt: ago(500) }), NOW)).toMatchObject({ state: "SENT" });
    expect(deriveOutboxState(attempted({ sentAt: ago(500), error: "ADOPTED: totals" }), NOW)).toMatchObject({ state: "ADOPTED" });
  });
});

describe("deriveOutboxState: time boundaries", () => {
  it("a claim is active at exactly 90 s and expired after it", () => {
    expect(deriveOutboxState(attempted({ error: `SENDING: ${TOKEN}`, updatedAt: ago(CLAIM_EXPIRY_SECONDS) }), NOW)).toMatchObject({
      state: "SENDING",
    });
    expect(deriveOutboxState(attempted({ error: `SENDING: ${TOKEN}`, updatedAt: ago(CLAIM_EXPIRY_SECONDS + 0.001) }), NOW)).toMatchObject({
      state: "UNCERTAIN",
    });
  });

  it("an unresolved row is stale at exactly 23 hours", () => {
    const under = attempted({ error: "UNCERTAIN: x", firstAttemptAt: ago(SUBMISSION_WINDOW_SECONDS - 1) });
    const at = attempted({ error: "UNCERTAIN: x", firstAttemptAt: ago(SUBMISSION_WINDOW_SECONDS) });
    expect(deriveOutboxState(under, NOW)).toMatchObject({ stale: false });
    expect(deriveOutboxState(at, NOW)).toMatchObject({ stale: true });
  });

  it("sent rows are never stale", () => {
    expect(deriveOutboxState(attempted({ sentAt: ago(1), firstAttemptAt: ago(SUBMISSION_WINDOW_SECONDS * 2) }), NOW)).toMatchObject({
      state: "SENT",
      stale: false,
    });
  });
});

describe("deriveOutboxState: inconsistent combinations fail closed", () => {
  const cases: [string, OutboxRow][] = [
    ["unknown prefix", attempted({ error: "BOOM: x" })],
    ["prefix without colon", attempted({ error: "UNCERTAIN" })],
    ["never attempted but has an error", row({ error: "UNCERTAIN: x" })],
    ["attempted and unsent with no prefix", attempted()],
    ["ADOPTED without sentAt", attempted({ error: "ADOPTED: x" })],
    ["sent with an unresolved prefix", attempted({ sentAt: ago(1), error: "UNCERTAIN: x" })],
    ["sent without firstAttemptAt", row({ sentAt: ago(1) })],
    ["firstAttemptAt without meterTimestamp", row({ firstAttemptAt: ago(1), error: "UNCERTAIN: x" })],
    ["meterTimestamp without firstAttemptAt", row({ meterTimestamp: STAMP })],
    ["invalid date", attempted({ error: "UNCERTAIN: x", firstAttemptAt: new Date(Number.NaN) })],
    ["REVIEW meter", row({ meter: "REVIEW" as never })],
  ];
  for (const [name, r] of cases) {
    it(name, () => {
      expect(deriveOutboxState(r, NOW).state).toBe("INCONSISTENT");
      expect(sendEligibility(r, NOW).eligible).toBe(false);
    });
  }
});

describe("sendEligibility", () => {
  it("PENDING is a first attempt; fresh UNCERTAIN and expired claims are re-attempts", () => {
    expect(sendEligibility(row(), NOW)).toEqual({ eligible: true, attempt: "FIRST" });
    expect(sendEligibility(attempted({ error: "UNCERTAIN: 503" }), NOW)).toEqual({ eligible: true, attempt: "RE_ATTEMPT" });
    expect(sendEligibility(attempted({ error: `SENDING: ${TOKEN}`, updatedAt: ago(120) }), NOW)).toEqual({ eligible: true, attempt: "RE_ATTEMPT" });
  });

  it("never sends an active claim, a rejected row, a stale row or a sent row", () => {
    expect(sendEligibility(attempted({ error: `SENDING: ${TOKEN}`, updatedAt: ago(5) }), NOW).eligible).toBe(false);
    expect(sendEligibility(attempted({ error: "REJECTED_OR_DUPLICATE: 400" }), NOW).eligible).toBe(false);
    expect(sendEligibility(attempted({ error: "REJECTED_OR_DUPLICATE: 400", firstAttemptAt: ago(60) }), NOW).eligible).toBe(false);
    expect(sendEligibility(attempted({ error: "UNCERTAIN: x", firstAttemptAt: ago(SUBMISSION_WINDOW_SECONDS) }), NOW).eligible).toBe(false);
    expect(
      sendEligibility(attempted({ error: `SENDING: ${TOKEN}`, updatedAt: ago(120), firstAttemptAt: ago(SUBMISSION_WINDOW_SECONDS) }), NOW).eligible,
    ).toBe(false);
    expect(sendEligibility(attempted({ sentAt: ago(1) }), NOW).eligible).toBe(false);
    expect(sendEligibility(attempted({ sentAt: ago(1), error: "ADOPTED: x" }), NOW).eligible).toBe(false);
  });
});

describe("claimValues: firstAttemptAt and meterTimestamp are immutable", () => {
  const claimedAt = new Date("2026-12-12T12:00:00Z");
  const period = Date.parse("2026-12-01T00:00:01Z") / 1000;

  it("fills both from null on the first claim", () => {
    expect(claimValues({ row: { firstAttemptAt: null, meterTimestamp: null }, claimedAt, periodMeterTimestamp: period, claimToken: TOKEN })).toEqual({
      error: `SENDING: ${TOKEN}`,
      firstAttemptAt: claimedAt,
      meterTimestamp: new Date(period * 1000),
    });
  });

  it("keeps the stored values on a re-attempt", () => {
    const first = ago(7200);
    const v = claimValues({ row: { firstAttemptAt: first, meterTimestamp: STAMP }, claimedAt, periodMeterTimestamp: period, claimToken: TOKEN });
    expect(v.firstAttemptAt).toBe(first);
    expect(v.meterTimestamp).toBe(STAMP);
  });

  it("refuses to overwrite a stored meterTimestamp that differs", () => {
    expect(() =>
      claimValues({ row: { firstAttemptAt: ago(60), meterTimestamp: new Date(STAMP.getTime() + 1000) }, claimedAt, periodMeterTimestamp: period, claimToken: TOKEN }),
    ).toThrow(/never overwritten/);
  });

  it("refuses a malformed claim token", () => {
    expect(() => claimValues({ row: { firstAttemptAt: null, meterTimestamp: null }, claimedAt, periodMeterTimestamp: period, claimToken: "x" })).toThrow();
  });
});

describe("error column values", () => {
  it("matches only the exact claim token", () => {
    expect(isExactClaim(claimError(TOKEN), TOKEN)).toBe(true);
    expect(isExactClaim(claimError(TOKEN), OTHER_TOKEN)).toBe(false);
    expect(isExactClaim(null, TOKEN)).toBe(false);
    expect(isExactClaim(`SENDING: ${TOKEN} `, TOKEN)).toBe(false);
  });

  it("writes one redacted, bounded line with the agreed prefixes", () => {
    // Synthetic, built at runtime so no key-shaped literal is committed.
    const fakeKey = ["sk", "test", "synthetic0"].join("_");
    const u = uncertainError(`timeout\nkey ${fakeKey} leaked`);
    expect(u).toBe("UNCERTAIN: timeout key [redacted] leaked");
    expect(rejectedOrDuplicateError(null)).toBe("REJECTED_OR_DUPLICATE: no code");
    expect(adoptedError("x".repeat(500)).length).toBeLessThanOrEqual("ADOPTED: ".length + 200);
    expect(errorPrefix(u)).toBe("UNCERTAIN");
    expect(errorPrefix(rejectedOrDuplicateError("400"))).toBe("REJECTED_OR_DUPLICATE");
  });
});

describe("summarizeOutbox", () => {
  it("counts every state per meter, stale rows and the last write", () => {
    const latest = ago(30);
    const summary = summarizeOutbox(
      [
        row(),
        attempted({ sentAt: ago(100) }),
        attempted({ sentAt: ago(100), error: "ADOPTED: x" }),
        attempted({ error: `SENDING: ${TOKEN}`, updatedAt: latest }),
        attempted({ error: "UNCERTAIN: x" }),
        attempted({ error: "UNCERTAIN: x", firstAttemptAt: ago(SUBMISSION_WINDOW_SECONDS) }),
        attempted({ meter: "REDUCED", error: "REJECTED_OR_DUPLICATE: 400" }),
        row({ meter: "REDUCED", error: "BOOM: x" }),
      ],
      NOW,
    );
    expect(summary.FULL).toEqual({
      total: 6, pending: 1, sending: 1, uncertain: 2, rejectedOrDuplicate: 0, sent: 1, adopted: 1,
      stale: 1, activeClaims: 1, freshUncertain: 1, inconsistent: 0,
    });
    expect(summary.REDUCED).toMatchObject({ total: 2, rejectedOrDuplicate: 1, inconsistent: 1 });
    expect(summary.lastWriteAt).toBe(latest);
    expect(meterCounts(summary.FULL)).toEqual({ S: 2, U: 3, P: 1 });
  });

  it("refuses a non-billable meter", () => {
    expect(() => summarizeOutbox([row({ meter: "REVIEW" as never })], NOW)).toThrow();
  });
});
