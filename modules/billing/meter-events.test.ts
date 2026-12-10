import { describe, expect, it } from "vitest";
import {
  billingEventTimestamp,
  buildMeterEventParams,
  ceilToMinute,
  checkIdentifier,
  floorToMinute,
  planCartonEvents,
  timestampWindowProblem,
} from "@/modules/billing/meter-events";

const UUID = "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69";

describe("billingEventTimestamp", () => {
  it("is one second after the service period starts", () => {
    expect(billingEventTimestamp({ start: 1_800_000_000, end: 1_802_592_000 })).toBe(1_800_000_001);
  });

  it("is stable for the same period (a retry sends the same value)", () => {
    const period = { start: 1_800_000_000, end: 1_802_592_000 };
    expect(billingEventTimestamp(period)).toBe(billingEventTimestamp(period));
  });

  it("refuses non-integer or too-short periods", () => {
    expect(() => billingEventTimestamp({ start: 1.5, end: 100 })).toThrow();
    expect(() => billingEventTimestamp({ start: 100, end: 101 })).toThrow();
  });

  it("never depends on a shipment reading time", () => {
    // A November reading is irrelevant: only the period is an input.
    const novemberReading = Date.UTC(2026, 10, 3) / 1000;
    const period = { start: Date.UTC(2026, 11, 11) / 1000, end: Date.UTC(2027, 0, 11) / 1000 };
    expect(billingEventTimestamp(period)).not.toBe(novemberReading);
    expect(billingEventTimestamp(period)).toBeGreaterThan(period.start);
  });
});

describe("timestampWindowProblem", () => {
  const now = 1_800_000_000;
  it("accepts times inside the window", () => {
    expect(timestampWindowProblem(now, now)).toBeNull();
    expect(timestampWindowProblem(now + 299, now)).toBeNull();
    expect(timestampWindowProblem(now - 34 * 86_400, now)).toBeNull();
  });

  it("flags times over 35 days old or over 5 minutes ahead", () => {
    expect(timestampWindowProblem(now - 36 * 86_400, now)).toMatch(/35 days/);
    expect(timestampWindowProblem(now + 301, now)).toMatch(/5 minutes/);
  });
});

describe("checkIdentifier", () => {
  it("accepts a RatedLine-style UUID", () => {
    expect(checkIdentifier(UUID)).toBeNull();
  });

  it("refuses empty, over-long and odd identifiers", () => {
    expect(checkIdentifier("")).not.toBeNull();
    expect(checkIdentifier("a".repeat(101))).not.toBeNull();
    expect(checkIdentifier("has space")).not.toBeNull();
  });
});

describe("buildMeterEventParams", () => {
  it("builds one unit on the meter for the carton's category", () => {
    expect(
      buildMeterEventParams({ kind: "REDUCED", stripeCustomerId: "cus_123", identifier: UUID, timestamp: 1_800_000_001 }),
    ).toEqual({
      eventName: "arrivewhole_reduced_carton",
      payload: { stripe_customer_id: "cus_123", value: "1" },
      identifier: UUID,
      timestamp: 1_800_000_001,
    });
  });

  it("refuses a bad customer id, identifier or timestamp", () => {
    expect(() => buildMeterEventParams({ kind: "FULL", stripeCustomerId: "123", identifier: UUID, timestamp: 1 })).toThrow();
    expect(() => buildMeterEventParams({ kind: "FULL", stripeCustomerId: "cus_1", identifier: "", timestamp: 1 })).toThrow();
    expect(() => buildMeterEventParams({ kind: "FULL", stripeCustomerId: "cus_1", identifier: UUID, timestamp: 1.5 })).toThrow();
  });
});

describe("planCartonEvents", () => {
  it("plans five FULL then two REDUCED events with unique identifiers", () => {
    let n = 0;
    const plan = planCartonEvents({ full: 5, reduced: 2 }, () => `id-${(n += 1)}`);
    expect(plan.map((event) => event.kind)).toEqual(["FULL", "FULL", "FULL", "FULL", "FULL", "REDUCED", "REDUCED"]);
    expect(new Set(plan.map((event) => event.identifier)).size).toBe(7);
  });

  it("plans nothing for a shipment with zero billable cartons", () => {
    expect(planCartonEvents({ full: 0, reduced: 0 }, () => "x")).toEqual([]);
  });

  it("refuses duplicate identifiers and bad counts", () => {
    expect(() => planCartonEvents({ full: 2, reduced: 0 }, () => "same")).toThrow();
    expect(() => planCartonEvents({ full: -1, reduced: 0 }, () => "x")).toThrow();
  });
});

describe("minute rounding", () => {
  it("floors and ceils to minute boundaries", () => {
    expect(floorToMinute(125)).toBe(120);
    expect(ceilToMinute(121)).toBe(180);
    expect(ceilToMinute(120)).toBe(120);
  });
});
