// Pure mapping for evidence upload and the shipment view (FR3, FR4). No I/O,
// no database client: only types come from the generated Prisma client, so
// Vitest never loads it. service.ts is the one evidence file that touches the
// database.
import type {
  AgreementStatus,
  MeterKind,
  Prisma,
  RatedResult,
  ShipmentStatus,
} from "@/app/generated/prisma/client";
import type { ParsedEvidence, RejectedRow } from "./parse-evidence-csv.ts";
import type {
  RatingAgreement,
  ShipmentRatingLine,
} from "./rate-carton.ts";

// ---------------------------------------------------------------------------
// Can evidence be uploaded for this shipment?
// ---------------------------------------------------------------------------

export type UploadGate = "OK" | "NOT_APPROVED" | "ALREADY_RATED";

/**
 * Evidence is accepted exactly once, while the shipment is APPROVED and its
 * agreement is APPROVED. A DRAFT shipment or a non-approved agreement means
 * the terms are not approved yet; any later shipment status means evidence
 * was already uploaded.
 */
export function uploadGate(
  shipmentStatus: ShipmentStatus,
  agreementStatus: AgreementStatus,
): UploadGate {
  if (shipmentStatus === "DRAFT" || agreementStatus !== "APPROVED") {
    return "NOT_APPROVED";
  }
  if (shipmentStatus !== "APPROVED") return "ALREADY_RATED";
  return "OK";
}

export type RatingAgreementResult =
  | { ok: true; agreement: RatingAgreement }
  | { ok: false };

/** An approved agreement always has its rating terms set; null means corrupt data. */
export function toRatingAgreement(agreement: {
  status: AgreementStatus;
  shockLimitG: number | null;
  tiltCounts: boolean | null;
}): RatingAgreementResult {
  if (agreement.shockLimitG === null || agreement.tiltCounts === null) {
    return { ok: false };
  }
  return {
    ok: true,
    agreement: {
      status: agreement.status,
      shockLimitG: agreement.shockLimitG,
      tiltCounts: agreement.tiltCounts,
    },
  };
}

// ---------------------------------------------------------------------------
// Checks on the parsed file, before rating. Any failure means the whole file
// is rejected and nothing is saved, so a corrected file can be uploaded.
// ---------------------------------------------------------------------------

export const MAX_CARTON_ID_CHARS = 200;
const MAX_ROWS_IN_MESSAGE = 10;

export type EvidenceCheck =
  | { ok: true }
  | { ok: false; error: string; rows?: number[] };

function listRows(rows: number[]): string {
  const shown = rows.slice(0, MAX_ROWS_IN_MESSAGE).join(", ");
  const more = rows.length - MAX_ROWS_IN_MESSAGE;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/** Length in Unicode code points, so an emoji counts as one character. */
function charCount(text: string): number {
  return [...text].length;
}

export function checkParsedEvidence(parsed: ParsedEvidence): EvidenceCheck {
  // A rejected row with no usable carton id cannot be tied to a carton, so
  // no carton can be shown to have complete evidence.
  const unidentified = parsed.rejected
    .filter((rejected) => rejected.cartonId === null)
    .map((rejected) => rejected.row);
  if (unidentified.length > 0) {
    return {
      ok: false,
      error: `Data row(s) ${listRows(unidentified)} have a blank or unreadable carton_id, so their readings cannot be matched to a carton. Fix these rows and upload the file again. Nothing was saved.`,
      rows: unidentified,
    };
  }

  const cartonIds = new Set([
    ...parsed.readings.map((reading) => reading.cartonId),
    ...parsed.reviewCartonIds,
  ]);
  const tooLong = [...cartonIds].filter(
    (cartonId) => charCount(cartonId) > MAX_CARTON_ID_CHARS,
  ).length;
  if (tooLong > 0) {
    return {
      ok: false,
      error: `${tooLong} carton_id value(s) are longer than ${MAX_CARTON_ID_CHARS} characters. Shorten them and upload the file again. Nothing was saved.`,
    };
  }

  if (cartonIds.size === 0) {
    return {
      ok: false,
      error: "The file has no cartons to rate. Nothing was saved.",
    };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Rows to save in one transaction.
// ---------------------------------------------------------------------------

export type EvidencePersistence = {
  readings: Prisma.ReadingCreateManyInput[];
  ratedLines: (Prisma.RatedLineCreateManyInput & {
    id: string;
    result: RatedResult;
  })[];
  outbox: Prisma.OutboxCreateManyInput[];
};

function meterFor(result: RatedResult): MeterKind | null {
  return result === "REVIEW" ? null : result;
}

/**
 * Every carton gets a rated line, whose id is generated here so the outbox
 * row can reference it (it is also the Stripe meter event identifier). Only
 * FULL and REDUCED lines get an outbox row; REVIEW lines are never billed.
 */
export function buildEvidencePersistence(
  shipmentId: string,
  parsed: ParsedEvidence,
  lines: readonly ShipmentRatingLine[],
  newId: () => string,
): EvidencePersistence {
  const readings = parsed.readings.map((reading) => ({
    shipmentId,
    cartonId: reading.cartonId,
    recordedAt: reading.recordedAt,
    shockG: reading.shockG,
    tilted: reading.tilted,
  }));

  const ratedLines = lines.map((line) => ({
    id: newId(),
    shipmentId,
    cartonId: line.cartonId,
    result: line.result,
    reason: line.reason,
  }));

  const outbox: Prisma.OutboxCreateManyInput[] = [];
  for (const line of ratedLines) {
    const meter = meterFor(line.result);
    if (meter === null) continue;
    outbox.push({ ratedLineId: line.id, meter, quantity: 1, sentAt: null });
  }

  return { readings, ratedLines, outbox };
}

// ---------------------------------------------------------------------------
// Responses. POST and GET sort cartons the same way, by cartonId in plain
// code-unit order (not database collation), so both show the same list.
// ---------------------------------------------------------------------------

export type CartonView = {
  cartonId: string;
  result: RatedResult;
  reason: string;
};

export type ResultCounts = { full: number; reduced: number; review: number };

export function sortCartons(lines: readonly CartonView[]): CartonView[] {
  return lines
    .map(({ cartonId, result, reason }) => ({ cartonId, result, reason }))
    .sort((a, b) =>
      a.cartonId < b.cartonId ? -1 : a.cartonId > b.cartonId ? 1 : 0,
    );
}

export function countResults(lines: readonly { result: RatedResult }[]): ResultCounts {
  const counts: ResultCounts = { full: 0, reduced: 0, review: 0 };
  for (const line of lines) {
    if (line.result === "FULL") counts.full += 1;
    else if (line.result === "REDUCED") counts.reduced += 1;
    else counts.review += 1;
  }
  return counts;
}

export type UploadResponse = {
  shipmentId: string;
  status: "RATED";
  counts: ResultCounts;
  cartons: CartonView[];
  rejectedRows: RejectedRow[];
};

export function toUploadResponse(
  shipmentId: string,
  lines: readonly CartonView[],
  rejected: readonly RejectedRow[],
): UploadResponse {
  return {
    shipmentId,
    status: "RATED",
    counts: countResults(lines),
    cartons: sortCartons(lines),
    rejectedRows: rejected.map(({ row, cartonId, reason }) => ({
      row,
      cartonId,
      reason,
    })),
  };
}

export type ShipmentRow = {
  id: string;
  status: ShipmentStatus;
  agreementId: string;
  customer: { name: string };
  agreement: {
    currency: string | null;
    fullRateCents: number | null;
    reducedRateCents: number | null;
  };
  ratedLines: CartonView[];
};

export type ShipmentView = {
  id: string;
  status: ShipmentStatus;
  agreementId: string;
  customerName: string;
  currency: string | null;
  /** Integer cents. */
  rates: { fullRateCents: number | null; reducedRateCents: number | null };
  counts: ResultCounts;
  cartons: CartonView[];
};

export function shipmentRowToView(row: ShipmentRow): ShipmentView {
  return {
    id: row.id,
    status: row.status,
    agreementId: row.agreementId,
    customerName: row.customer.name,
    currency: row.agreement.currency,
    rates: {
      fullRateCents: row.agreement.fullRateCents,
      reducedRateCents: row.agreement.reducedRateCents,
    },
    counts: countResults(row.ratedLines),
    cartons: sortCartons(row.ratedLines),
  };
}
