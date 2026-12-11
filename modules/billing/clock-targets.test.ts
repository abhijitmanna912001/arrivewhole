import { describe, expect, it } from "vitest";
import {
  CHECKOUT_WINDOW_SECONDS,
  MAX_SHIPMENT_AGE_SECONDS,
  checkPeriod,
  checkoutWindow,
  clockFrozenTime,
  clockTargets,
  decideClockAdvance,
  meterTimestampFor,
  shipmentAgeProblem,
  storedPeriod,
  toUnixSeconds,
  type ClockSnapshot,
} from "@/modules/billing/clock-targets";

const at = (iso: string) => new Date(iso);
const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);

// A synthetic one-month period (31 days).
const START = unix("2026-12-01T00:00:00Z");
const END = unix("2027-01-01T00:00:00Z");
const PERIOD = { start: START, end: END };

describe("toUnixSeconds", () => {
  it("floors milliseconds and is deterministic", () => {
    expect(toUnixSeconds(at("2026-12-12T10:15:42.999Z"))).toBe(unix("2026-12-12T10:15:42Z"));
    expect(toUnixSeconds(at("2026-12-12T10:15:42.999Z"))).toBe(toUnixSeconds(at("2026-12-12T10:15:42.001Z")));
  });

  it("refuses invalid and out-of-range dates", () => {
    expect(() => toUnixSeconds(new Date(Number.NaN))).toThrow(/valid Date/);
    expect(() => toUnixSeconds(at("1999-12-31T23:59:59Z"))).toThrow(/range/);
    expect(() => toUnixSeconds(at("2100-01-01T00:00:01Z"))).toThrow(/range/);
  });
});

describe("clockFrozenTime", () => {
  it("is Shipment.createdAt floored to the minute", () => {
    expect(clockFrozenTime(at("2026-12-12T10:15:42.123Z"))).toBe(unix("2026-12-12T10:15:00Z"));
    expect(clockFrozenTime(at("2026-12-12T10:15:00.000Z"))).toBe(unix("2026-12-12T10:15:00Z"));
  });

  it("is identical on every retry for the same stored time", () => {
    const created = at("2026-12-12T10:15:59.999Z");
    expect(clockFrozenTime(created)).toBe(clockFrozenTime(new Date(created.getTime())));
  });
});

describe("shipmentAgeProblem", () => {
  const created = at("2026-12-01T00:00:00Z");

  it("accepts a shipment just under 30 days old", () => {
    const now = new Date(created.getTime() + (MAX_SHIPMENT_AGE_SECONDS - 1) * 1000);
    expect(shipmentAgeProblem(created, now)).toBeNull();
  });

  it("refuses a shipment exactly 30 days old or older", () => {
    const now = new Date(created.getTime() + MAX_SHIPMENT_AGE_SECONDS * 1000);
    expect(shipmentAgeProblem(created, now)).toMatch(/30 days/);
  });

  it("refuses a creation time in the future", () => {
    expect(shipmentAgeProblem(created, at("2026-11-30T23:59:59Z"))).toMatch(/future/);
  });
});

describe("checkoutWindow", () => {
  it("floors now to 30 minutes and expires one hour after the window start", () => {
    const w = checkoutWindow(at("2026-12-12T10:44:59Z"));
    expect(w.windowStart).toBe(unix("2026-12-12T10:30:00Z"));
    expect(w.expiresAt).toBe(unix("2026-12-12T11:30:00Z"));
  });

  it("gives the same window to every request inside it", () => {
    expect(checkoutWindow(at("2026-12-12T10:30:00Z"))).toEqual(checkoutWindow(at("2026-12-12T10:59:59.999Z")));
  });

  it("starts a new window exactly on the boundary", () => {
    expect(checkoutWindow(at("2026-12-12T11:00:00Z")).windowStart).toBe(unix("2026-12-12T11:00:00Z"));
  });

  it("always leaves more than 30 and at most 60 minutes before expiry", () => {
    const base = unix("2026-12-12T10:30:00Z");
    for (const offset of [0, 1, 900, CHECKOUT_WINDOW_SECONDS - 1]) {
      const now = base + offset;
      const w = checkoutWindow(new Date(now * 1000));
      expect(w.expiresAt - now).toBeGreaterThan(30 * 60);
      expect(w.expiresAt - now).toBeLessThanOrEqual(60 * 60);
    }
  });
});

describe("storedPeriod and checkPeriod", () => {
  it("accepts a stored one-month period", () => {
    expect(storedPeriod(new Date(START * 1000), new Date(END * 1000))).toEqual({ ok: true, value: PERIOD });
  });

  it("refuses missing bounds", () => {
    expect(storedPeriod(null, null)).toMatchObject({ ok: false, problem: expect.stringMatching(/not stored/) });
    expect(storedPeriod(new Date(START * 1000), null)).toMatchObject({ ok: false, problem: expect.stringMatching(/one/) });
    expect(storedPeriod(null, new Date(END * 1000))).toMatchObject({ ok: false });
  });

  it("refuses invalid, fractional, reversed and empty periods", () => {
    expect(storedPeriod(new Date(Number.NaN), new Date(END * 1000))).toMatchObject({ ok: false });
    expect(storedPeriod(new Date(START * 1000 + 500), new Date(END * 1000))).toMatchObject({ ok: false });
    expect(checkPeriod({ start: END, end: START })).toMatchObject({ ok: false });
    expect(checkPeriod({ start: START, end: START })).toMatchObject({ ok: false });
    expect(checkPeriod({ start: START + 0.5, end: END })).toMatchObject({ ok: false });
  });

  it("refuses periods that are not one calendar month", () => {
    expect(checkPeriod({ start: START, end: START + 27 * 86_400 })).toMatchObject({ ok: false });
    expect(checkPeriod({ start: START, end: START + 28 * 86_400 })).toMatchObject({ ok: true });
    expect(checkPeriod({ start: START, end: START + 31 * 86_400 })).toMatchObject({ ok: true });
    expect(checkPeriod({ start: START, end: START + 31 * 86_400 + 1 })).toMatchObject({ ok: false });
  });

  it("refuses out-of-range bounds", () => {
    expect(checkPeriod({ start: 0, end: 31 * 86_400 })).toMatchObject({ ok: false });
  });
});

describe("meterTimestampFor", () => {
  it("is the period start plus one second", () => {
    expect(meterTimestampFor(PERIOD)).toBe(START + 1);
  });

  it("refuses an invalid period instead of substituting a time", () => {
    expect(() => meterTimestampFor({ start: END, end: START })).toThrow();
  });
});

describe("clockTargets", () => {
  it("derives close, collect and the finalize limit from the period end only", () => {
    expect(clockTargets(PERIOD)).toEqual({ close: END + 60, collect: END + 3600 + 300, latestFinalizeAt: END + 3600 + 240 });
  });

  it("keeps both targets far before the next period could end", () => {
    const targets = clockTargets({ start: START, end: START + 28 * 86_400 });
    expect(targets.collect).toBeLessThan(START + 28 * 86_400 + 28 * 86_400);
  });

  it("refuses an invalid period", () => {
    expect(() => clockTargets({ start: START, end: START + 3600 })).toThrow(/calendar month/);
  });
});

describe("decideClockAdvance", () => {
  const customerId = "11111111-1111-4111-8111-111111111111";
  const target = END + 60;
  const clock = (overrides: Partial<ClockSnapshot> = {}): ClockSnapshot => ({
    id: "clock_synthetic1",
    name: `arrivewhole-${customerId}`,
    status: "ready",
    frozen_time: START,
    ...overrides,
  });
  const decide = (c: ClockSnapshot, extra: { simulatedTime?: boolean; target?: number } = {}) =>
    decideClockAdvance({
      simulatedTime: extra.simulatedTime ?? true,
      clock: c,
      expected: { clockId: "clock_synthetic1", customerId },
      target: extra.target ?? target,
    });

  it("advances a ready clock below the target to exactly that target", () => {
    expect(decide(clock())).toEqual({ kind: "ADVANCE", target });
  });

  it("sends nothing when the clock is already at or past the target", () => {
    expect(decide(clock({ frozen_time: target }))).toEqual({ kind: "AT_TARGET" });
    expect(decide(clock({ frozen_time: target + 1 }))).toEqual({ kind: "AT_TARGET" });
  });

  it("waits while advancing and reports internal_failure", () => {
    expect(decide(clock({ status: "advancing" }))).toEqual({ kind: "ADVANCING" });
    expect(decide(clock({ status: "internal_failure" }))).toEqual({ kind: "CLOCK_FAILED" });
  });

  it("refuses without simulated time", () => {
    expect(decide(clock(), { simulatedTime: false })).toMatchObject({ kind: "REFUSED" });
  });

  it("refuses another customer's clock, by id or by name", () => {
    expect(decide(clock({ id: "clock_other" }))).toMatchObject({ kind: "REFUSED" });
    expect(decide(clock({ name: "arrivewhole-22222222-2222-4222-8222-222222222222" }))).toMatchObject({ kind: "REFUSED" });
  });

  it("refuses an unknown status, an invalid clock time and an invalid target", () => {
    expect(decide(clock({ status: "paused" }))).toMatchObject({ kind: "REFUSED" });
    expect(decide(clock({ frozen_time: Number.NaN }))).toMatchObject({ kind: "REFUSED" });
    expect(decide(clock(), { target: 1.5 })).toMatchObject({ kind: "REFUSED" });
  });
});
