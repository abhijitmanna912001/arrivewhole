// Pure rating functions (FR4). No database, network, Prisma or clock access.
// Rating applies only the approved agreement's explicit conditions: the shock
// limit and the tilt rule. Missing or uncertain evidence is REVIEW, never billed.

export type RatingAgreement = {
  status: string;
  shockLimitG: number;
  tiltCounts: boolean;
};

export type RatingReading = {
  shockG: number;
  tilted: boolean;
};

export type RatingResult = "FULL" | "REDUCED" | "REVIEW";

export type CartonRating = {
  result: RatingResult;
  reason: string;
};

export type ShipmentRatingLine = CartonRating & {
  cartonId: string;
};

function assertApproved(agreement: RatingAgreement): void {
  if (agreement.status !== "APPROVED") {
    throw new Error(
      `Cannot rate: agreement status is "${agreement.status}", expected "APPROVED"`,
    );
  }
}

export function rateCarton(
  agreement: RatingAgreement,
  readings: readonly RatingReading[],
): CartonRating {
  assertApproved(agreement);

  if (!Number.isFinite(agreement.shockLimitG)) {
    return { result: "REVIEW", reason: "invalid shock limit" };
  }
  if (readings.length === 0) {
    return { result: "REVIEW", reason: "no readings" };
  }
  if (readings.some((r) => !Number.isFinite(r.shockG))) {
    return { result: "REVIEW", reason: "invalid shock reading" };
  }

  const highestShockG = Math.max(...readings.map((r) => r.shockG));
  if (highestShockG > agreement.shockLimitG) {
    return {
      result: "REDUCED",
      reason: `highest shock ${highestShockG}g exceeds limit ${agreement.shockLimitG}g`,
    };
  }

  if (agreement.tiltCounts && readings.some((r) => r.tilted)) {
    return {
      result: "REDUCED",
      reason: "tilt recorded and the agreement counts tilt",
    };
  }

  return {
    result: "FULL",
    reason: `highest shock ${highestShockG}g within limit ${agreement.shockLimitG}g`,
  };
}

/**
 * Rates every carton in the shipment and returns one line per carton.
 *
 * `reviewCartonIds` means cartons with at least one rejected CSV row. Their
 * evidence is incomplete, so they always get REVIEW, even when they also have
 * valid readings. A review carton with no readings at all gets "no valid
 * readings". Lines follow the order of `readingsByCartonId`, then any review
 * cartons that have no entry there.
 */
export function rateShipment(
  agreement: RatingAgreement,
  readingsByCartonId: Readonly<Record<string, readonly RatingReading[]>>,
  reviewCartonIds: readonly string[],
): ShipmentRatingLine[] {
  assertApproved(agreement);

  const review = new Set(reviewCartonIds);
  const cartonIds = [
    ...new Set([...Object.keys(readingsByCartonId), ...reviewCartonIds]),
  ];

  return cartonIds.map((cartonId): ShipmentRatingLine => {
    const readings = Object.hasOwn(readingsByCartonId, cartonId)
      ? readingsByCartonId[cartonId]
      : [];

    if (review.has(cartonId)) {
      return {
        cartonId,
        result: "REVIEW",
        reason:
          readings.length === 0
            ? "no valid readings"
            : "some rows rejected, evidence incomplete",
      };
    }
    return { cartonId, ...rateCarton(agreement, readings) };
  });
}
