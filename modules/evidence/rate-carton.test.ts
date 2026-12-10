import { describe, expect, it } from "vitest";
import {
  rateCarton,
  rateShipment,
  type RatingAgreement,
} from "@/modules/evidence/rate-carton";

const approved: RatingAgreement = {
  status: "APPROVED",
  shockLimitG: 10,
  tiltCounts: true,
};

describe("rateCarton", () => {
  it("is FULL when every shock is under the limit", () => {
    const rating = rateCarton(approved, [
      { shockG: 3, tilted: false },
      { shockG: 9.9, tilted: false },
    ]);
    expect(rating.result).toBe("FULL");
  });

  it("is REDUCED when a shock is over the limit, and names the highest shock and the limit", () => {
    const rating = rateCarton(approved, [
      { shockG: 4, tilted: false },
      { shockG: 12.5, tilted: false },
      { shockG: 11, tilted: false },
    ]);
    expect(rating.result).toBe("REDUCED");
    expect(rating.reason).toContain("12.5");
    expect(rating.reason).toContain("10");
  });

  it("stays FULL when the shock is exactly at the limit", () => {
    const rating = rateCarton(approved, [{ shockG: 10, tilted: false }]);
    expect(rating.result).toBe("FULL");
  });

  it("is REDUCED by tilt when tiltCounts is true", () => {
    const rating = rateCarton(approved, [
      { shockG: 2, tilted: false },
      { shockG: 2, tilted: true },
    ]);
    expect(rating.result).toBe("REDUCED");
    expect(rating.reason.toLowerCase()).toContain("tilt");
  });

  it("ignores tilt when tiltCounts is false", () => {
    const rating = rateCarton({ ...approved, tiltCounts: false }, [
      { shockG: 2, tilted: true },
    ]);
    expect(rating.result).toBe("FULL");
  });

  it("is REVIEW with a reason when there are no readings", () => {
    const rating = rateCarton(approved, []);
    expect(rating.result).toBe("REVIEW");
    expect(rating.reason).not.toBe("");
  });

  it("is REVIEW when a shock is NaN, even if another reading is over the limit", () => {
    const rating = rateCarton(approved, [
      { shockG: Number.NaN, tilted: false },
      { shockG: 50, tilted: false },
    ]);
    expect(rating.result).toBe("REVIEW");
    expect(rating.reason).not.toBe("");
  });

  it("is REVIEW when a shock is Infinity", () => {
    const rating = rateCarton(approved, [
      { shockG: Number.POSITIVE_INFINITY, tilted: false },
    ]);
    expect(rating.result).toBe("REVIEW");
  });

  it("is REVIEW with reason 'invalid shock limit' when the limit is not finite", () => {
    for (const shockLimitG of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const rating = rateCarton({ ...approved, shockLimitG }, [
        { shockG: 1, tilted: false },
      ]);
      expect(rating).toEqual({ result: "REVIEW", reason: "invalid shock limit" });
    }
  });

  it("throws when the agreement is not APPROVED", () => {
    expect(() =>
      rateCarton({ ...approved, status: "DRAFT" }, [
        { shockG: 1, tilted: false },
      ]),
    ).toThrow(Error);
  });

  it("puts shock in the reason, not tilt, when both apply", () => {
    const rating = rateCarton(approved, [{ shockG: 15, tilted: true }]);
    expect(rating.result).toBe("REDUCED");
    expect(rating.reason.toLowerCase()).toContain("shock");
    expect(rating.reason.toLowerCase()).not.toContain("tilt");
  });
});

describe("rateShipment", () => {
  it("returns one line per carton", () => {
    const lines = rateShipment(
      approved,
      {
        "carton-1": [{ shockG: 2, tilted: false }],
        "carton-2": [{ shockG: 20, tilted: false }],
        "carton-3": [{ shockG: 1, tilted: true }],
      },
      [],
    );
    expect(lines.map((l) => [l.cartonId, l.result])).toEqual([
      ["carton-1", "FULL"],
      ["carton-2", "REDUCED"],
      ["carton-3", "REDUCED"],
    ]);
  });

  it("gives a review carton with no readings REVIEW with reason 'no valid readings'", () => {
    const lines = rateShipment(
      approved,
      { "carton-1": [{ shockG: 2, tilted: false }] },
      ["carton-9"],
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toEqual({
      cartonId: "carton-9",
      result: "REVIEW",
      reason: "no valid readings",
    });
  });

  it("gives a review carton that has readings REVIEW, not the rating its readings would earn", () => {
    const lines = rateShipment(
      approved,
      {
        "carton-1": [{ shockG: 2, tilted: false }],
        "carton-2": [{ shockG: 50, tilted: true }],
      },
      ["carton-1", "carton-2"],
    );
    expect(lines).toEqual([
      {
        cartonId: "carton-1",
        result: "REVIEW",
        reason: "some rows rejected, evidence incomplete",
      },
      {
        cartonId: "carton-2",
        result: "REVIEW",
        reason: "some rows rejected, evidence incomplete",
      },
    ]);
  });

  it("returns one line when a carton id is repeated in reviewCartonIds", () => {
    const lines = rateShipment(approved, {}, ["carton-9", "carton-9"]);
    expect(lines).toHaveLength(1);
  });

  it("throws when the agreement is not APPROVED, even with no cartons", () => {
    expect(() =>
      rateShipment({ ...approved, status: "DRAFT" }, {}, []),
    ).toThrow(Error);
  });
});
