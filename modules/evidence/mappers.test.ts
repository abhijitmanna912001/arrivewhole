import { describe, expect, it } from "vitest";
import {
  MAX_CARTON_ID_CHARS,
  buildEvidencePersistence,
  checkParsedEvidence,
  countResults,
  shipmentRowToView,
  sortCartons,
  toRatingAgreement,
  toUploadResponse,
  uploadGate,
  type ShipmentRow,
} from "./mappers.ts";
import {
  parseEvidenceCsv,
  type EvidenceFileError,
  type ParsedEvidence,
} from "./parse-evidence-csv.ts";
import { rateShipment, type RatingAgreement } from "./rate-carton.ts";

const HEADER = "carton_id,recorded_at,shock_g,tilted";
const SHIPMENT_ID = "6f1c2b9e-0d4a-4c5e-9b1a-2f3e4d5c6b7a";

const approved: RatingAgreement = {
  status: "APPROVED",
  shockLimitG: 10,
  tiltCounts: true,
};

function parse(...lines: string[]): ParsedEvidence {
  const result: ParsedEvidence | EvidenceFileError = parseEvidenceCsv(
    [HEADER, ...lines].join("\n"),
  );
  if ("fileError" in result) throw new Error(result.fileError);
  return result;
}

function counter(): () => string {
  let n = 0;
  return () => `line-${++n}`;
}

// C1 FULL, C2 REDUCED (shock), C3 REDUCED (tilt), C4 REVIEW (a rejected row),
// C5 REVIEW (only a rejected row, no valid readings).
function mixedShipment() {
  const parsed = parse(
    "C1,2025-01-31T10:00:00Z,2,false",
    "C1,2025-01-31T10:05:00Z,3,false",
    "C2,2025-01-31T10:00:00Z,25,false",
    "C3,2025-01-31T10:00:00Z,1,true",
    "C4,2025-01-31T10:00:00Z,1,false",
    "C4,not-a-date,1,false",
    "C5,2025-01-31T10:00:00Z,abc,false",
  );
  const lines = rateShipment(approved, parsed.readingsByCartonId, parsed.reviewCartonIds);
  return { parsed, lines };
}

describe("uploadGate", () => {
  it("is OK only for an APPROVED shipment with an APPROVED agreement", () => {
    expect(uploadGate("APPROVED", "APPROVED")).toBe("OK");
  });

  it("is NOT_APPROVED for a DRAFT shipment or a DRAFT agreement", () => {
    expect(uploadGate("DRAFT", "APPROVED")).toBe("NOT_APPROVED");
    expect(uploadGate("DRAFT", "DRAFT")).toBe("NOT_APPROVED");
    expect(uploadGate("APPROVED", "DRAFT")).toBe("NOT_APPROVED");
  });

  it("is ALREADY_RATED for every status after APPROVED", () => {
    for (const status of ["RATED", "METERED", "INVOICED", "PAID", "FAILED"] as const) {
      expect(uploadGate(status, "APPROVED")).toBe("ALREADY_RATED");
    }
  });
});

describe("toRatingAgreement", () => {
  it("returns the rating terms when they are set", () => {
    expect(
      toRatingAgreement({ status: "APPROVED", shockLimitG: 8.5, tiltCounts: false }),
    ).toEqual({
      ok: true,
      agreement: { status: "APPROVED", shockLimitG: 8.5, tiltCounts: false },
    });
  });

  it("fails when a rating term is null", () => {
    expect(
      toRatingAgreement({ status: "APPROVED", shockLimitG: null, tiltCounts: true }),
    ).toEqual({ ok: false });
    expect(
      toRatingAgreement({ status: "APPROVED", shockLimitG: 8.5, tiltCounts: null }),
    ).toEqual({ ok: false });
  });
});

describe("checkParsedEvidence", () => {
  it("passes a file whose rejected rows all have a carton id", () => {
    expect(checkParsedEvidence(mixedShipment().parsed)).toEqual({ ok: true });
  });

  it("rejects the file and lists the data rows with a blank or unusable carton_id", () => {
    const parsed = parse(
      "C1,2025-01-31T10:00:00Z,2,false",
      "   ,2025-01-31T10:00:00Z,2,false",
      "C2,2025-01-31T10:00:00Z,2,false",
      ",2025-01-31T10:00:00Z", // too few values and no carton id
      "C3,bad-date,2,false",
    );
    const check = checkParsedEvidence(parsed);
    expect(check).toMatchObject({ ok: false, rows: [2, 4] });
    if (check.ok) throw new Error("expected a failure");
    expect(check.error).toContain("2, 4");
    expect(check.error).toContain("Nothing was saved");
  });

  it("checks unidentified rows before anything else", () => {
    const longId = "X".repeat(MAX_CARTON_ID_CHARS + 1);
    const parsed = parse(`${longId},2025-01-31T10:00:00Z,2,false`, ",2025-01-31T10:00:00Z,2,false");
    expect(checkParsedEvidence(parsed)).toMatchObject({ ok: false, rows: [2] });
  });

  it("shortens a long list of rows in the message but returns every row", () => {
    const blanks = Array.from({ length: 12 }, () => ",2025-01-31T10:00:00Z,2,false");
    const check = checkParsedEvidence(parse("C1,2025-01-31T10:00:00Z,2,false", ...blanks));
    if (check.ok) throw new Error("expected a failure");
    expect(check.rows).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(check.error).toContain("2, 3, 4, 5, 6, 7, 8, 9, 10, 11 and 2 more");
  });

  it(`accepts a carton_id of exactly ${MAX_CARTON_ID_CHARS} characters`, () => {
    const id = "X".repeat(MAX_CARTON_ID_CHARS);
    expect(checkParsedEvidence(parse(`${id},2025-01-31T10:00:00Z,2,false`))).toEqual({
      ok: true,
    });
  });

  it("counts characters, not UTF-16 code units", () => {
    const id = "📦".repeat(MAX_CARTON_ID_CHARS); // 400 code units, 200 characters
    expect(checkParsedEvidence(parse(`${id},2025-01-31T10:00:00Z,2,false`))).toEqual({
      ok: true,
    });
  });

  it(`rejects a carton_id over ${MAX_CARTON_ID_CHARS} characters, in a valid or a rejected row`, () => {
    const id = "X".repeat(MAX_CARTON_ID_CHARS + 1);
    for (const row of [`${id},2025-01-31T10:00:00Z,2,false`, `${id},bad-date,2,false`]) {
      const check = checkParsedEvidence(parse("C1,2025-01-31T10:00:00Z,2,false", row));
      expect(check).toMatchObject({ ok: false });
      expect(check).not.toHaveProperty("rows");
      if (check.ok) throw new Error("expected a failure");
      expect(check.error).toContain(`longer than ${MAX_CARTON_ID_CHARS} characters`);
    }
  });

  it("rejects evidence with no cartons at all", () => {
    const empty: ParsedEvidence = {
      readings: [],
      readingsByCartonId: {},
      rejected: [],
      reviewCartonIds: [],
    };
    expect(checkParsedEvidence(empty)).toEqual({
      ok: false,
      error: "The file has no cartons to rate. Nothing was saved.",
    });
  });
});

describe("buildEvidencePersistence", () => {
  it("makes one reading row per accepted reading, tagged with the shipment", () => {
    const { parsed, lines } = mixedShipment();
    const data = buildEvidencePersistence(SHIPMENT_ID, parsed, lines, counter());
    expect(data.readings).toHaveLength(parsed.readings.length);
    expect(data.readings[0]).toEqual({
      shipmentId: SHIPMENT_ID,
      cartonId: "C1",
      recordedAt: new Date("2025-01-31T10:00:00Z"),
      shockG: 2,
      tilted: false,
    });
    expect(data.readings.every((r) => r.shipmentId === SHIPMENT_ID)).toBe(true);
  });

  it("makes a rated line for every carton, FULL, REDUCED and REVIEW, each with a new id", () => {
    const { parsed, lines } = mixedShipment();
    const data = buildEvidencePersistence(SHIPMENT_ID, parsed, lines, counter());
    expect(data.ratedLines.map((l) => [l.id, l.cartonId, l.result])).toEqual([
      ["line-1", "C1", "FULL"],
      ["line-2", "C2", "REDUCED"],
      ["line-3", "C3", "REDUCED"],
      ["line-4", "C4", "REVIEW"],
      ["line-5", "C5", "REVIEW"],
    ]);
    expect(data.ratedLines.every((l) => l.shipmentId === SHIPMENT_ID)).toBe(true);
    expect(data.ratedLines.every((l) => l.reason !== "")).toBe(true);
  });

  it("gives REVIEW lines no outbox row", () => {
    const { parsed, lines } = mixedShipment();
    const data = buildEvidencePersistence(SHIPMENT_ID, parsed, lines, counter());
    const reviewIds = data.ratedLines.filter((l) => l.result === "REVIEW").map((l) => l.id);
    expect(reviewIds).toHaveLength(2);
    expect(data.outbox.some((o) => reviewIds.includes(o.ratedLineId))).toBe(false);
  });

  it("makes exactly FULL + REDUCED outbox rows, each pointing at its own rated line", () => {
    const { parsed, lines } = mixedShipment();
    const data = buildEvidencePersistence(SHIPMENT_ID, parsed, lines, counter());
    const counts = countResults(data.ratedLines);
    expect(data.outbox).toHaveLength(counts.full + counts.reduced);
    expect(data.outbox).toEqual([
      { ratedLineId: "line-1", meter: "FULL", quantity: 1, sentAt: null },
      { ratedLineId: "line-2", meter: "REDUCED", quantity: 1, sentAt: null },
      { ratedLineId: "line-3", meter: "REDUCED", quantity: 1, sentAt: null },
    ]);
    const lineIds = new Set(data.ratedLines.map((l) => l.id));
    expect(data.outbox.every((o) => lineIds.has(o.ratedLineId))).toBe(true);
    expect(new Set(data.outbox.map((o) => o.ratedLineId)).size).toBe(data.outbox.length);
  });

  it("makes no outbox rows when every carton is REVIEW", () => {
    const parsed = parse("C1,bad-date,2,false", "C2,2025-01-31T10:00:00Z,-1,false");
    const lines = rateShipment(approved, parsed.readingsByCartonId, parsed.reviewCartonIds);
    const data = buildEvidencePersistence(SHIPMENT_ID, parsed, lines, counter());
    expect(data.readings).toEqual([]);
    expect(data.ratedLines.map((l) => l.result)).toEqual(["REVIEW", "REVIEW"]);
    expect(data.outbox).toEqual([]);
  });

  it("uses the injected id generator once per rated line", () => {
    const { parsed, lines } = mixedShipment();
    let calls = 0;
    buildEvidencePersistence(SHIPMENT_ID, parsed, lines, () => `id-${++calls}`);
    expect(calls).toBe(lines.length);
  });
});

describe("countResults", () => {
  it("counts each result", () => {
    expect(
      countResults([
        { result: "FULL" },
        { result: "REVIEW" },
        { result: "REDUCED" },
        { result: "FULL" },
      ]),
    ).toEqual({ full: 2, reduced: 1, review: 1 });
  });

  it("is all zeros for no lines", () => {
    expect(countResults([])).toEqual({ full: 0, reduced: 0, review: 0 });
  });
});

describe("sortCartons", () => {
  it("sorts by cartonId in code-unit order and keeps only the view fields", () => {
    const sorted = sortCartons([
      { cartonId: "b", result: "FULL", reason: "r1" },
      { cartonId: "B", result: "REVIEW", reason: "r2" },
      { cartonId: "a10", result: "REDUCED", reason: "r3" },
      { cartonId: "a2", result: "FULL", reason: "r4" },
      { cartonId: "x", result: "FULL", reason: "r5", id: "secret" } as never,
    ]);
    expect(sorted.map((c) => c.cartonId)).toEqual(["B", "a10", "a2", "b", "x"]);
    expect(sorted[4]).toEqual({ cartonId: "x", result: "FULL", reason: "r5" });
  });
});

describe("toUploadResponse", () => {
  it("returns RATED, the counts, sorted cartons and the parser's rejected rows", () => {
    const { parsed, lines } = mixedShipment();
    const response = toUploadResponse(SHIPMENT_ID, [...lines].reverse(), parsed.rejected);
    expect(response.shipmentId).toBe(SHIPMENT_ID);
    expect(response.status).toBe("RATED");
    expect(response.counts).toEqual({ full: 1, reduced: 2, review: 2 });
    expect(response.cartons.map((c) => [c.cartonId, c.result])).toEqual([
      ["C1", "FULL"],
      ["C2", "REDUCED"],
      ["C3", "REDUCED"],
      ["C4", "REVIEW"],
      ["C5", "REVIEW"],
    ]);
    expect(response.cartons[0]).toEqual({
      cartonId: "C1",
      result: "FULL",
      reason: "highest shock 3g within limit 10g",
    });
    expect(response.rejectedRows).toEqual([
      { row: 6, cartonId: "C4", reason: expect.stringContaining("Data row 6: recorded_at") },
      { row: 7, cartonId: "C5", reason: expect.stringContaining("Data row 7: shock_g") },
    ]);
  });
});

describe("shipmentRowToView", () => {
  const row: ShipmentRow = {
    id: SHIPMENT_ID,
    status: "APPROVED",
    agreementId: "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d",
    customer: { name: "arrivewhole-Test Retailer" },
    agreement: { currency: "USD", fullRateCents: 250, reducedRateCents: 175 },
    ratedLines: [],
  };

  it("shows zero counts and no cartons before evidence is uploaded", () => {
    expect(shipmentRowToView(row)).toEqual({
      id: SHIPMENT_ID,
      status: "APPROVED",
      agreementId: "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d",
      customerName: "arrivewhole-Test Retailer",
      currency: "USD",
      rates: { fullRateCents: 250, reducedRateCents: 175 },
      counts: { full: 0, reduced: 0, review: 0 },
      cartons: [],
    });
  });

  it("counts and sorts rated lines the same way as the upload response", () => {
    const { parsed, lines } = mixedShipment();
    const view = shipmentRowToView({ ...row, status: "RATED", ratedLines: [...lines].reverse() });
    const response = toUploadResponse(SHIPMENT_ID, lines, parsed.rejected);
    expect(view.status).toBe("RATED");
    expect(view.counts).toEqual(response.counts);
    expect(view.cartons).toEqual(response.cartons);
  });

  it("has no invoice fields", () => {
    expect(Object.keys(shipmentRowToView(row)).sort()).toEqual(
      ["agreementId", "cartons", "counts", "currency", "customerName", "id", "rates", "status"],
    );
  });
});
