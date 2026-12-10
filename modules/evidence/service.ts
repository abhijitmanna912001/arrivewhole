// Evidence service (FR3, FR4). The only file in this module that touches the
// database. Expected failures come back as typed results; only unexpected
// errors (for example a database outage) are thrown, and the route logs them
// and answers with a generic 500.
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import {
  buildEvidencePersistence,
  checkParsedEvidence,
  shipmentRowToView,
  toRatingAgreement,
  toUploadResponse,
  uploadGate,
  type ShipmentView,
  type UploadResponse,
} from "./mappers.ts";
import { parseEvidenceCsv } from "./parse-evidence-csv.ts";
import { rateShipment } from "./rate-carton.ts";
import { decodeCsv } from "./upload.ts";

// Milliseconds. A file at the 5,000-row limit means up to 15,000 inserts over
// the Neon WebSocket; Prisma's default of 5 s is too tight for that.
const TRANSACTION_TIMEOUT_MS = 15_000;

export type UploadEvidenceResult =
  | { ok: true; response: UploadResponse }
  | {
      ok: false;
      reason: "NOT_FOUND" | "NOT_APPROVED" | "ALREADY_RATED" | "CORRUPT_DATA";
    }
  | { ok: false; reason: "INVALID_FILE"; error: string; rows?: number[] };

/**
 * Parses and rates the evidence CSV, then saves the readings, one rated line
 * per carton and one outbox row per billable (FULL or REDUCED) line in one
 * transaction. The shipment UPDATE only matches while the status is still
 * APPROVED, so a double upload or a race cannot rate twice.
 */
export async function uploadEvidence(
  shipmentId: string,
  bytes: Uint8Array,
): Promise<UploadEvidenceResult> {
  const shipment = await prisma.shipment.findUnique({
    where: { id: shipmentId },
    select: {
      status: true,
      agreement: {
        select: { status: true, shockLimitG: true, tiltCounts: true },
      },
    },
  });
  if (!shipment) return { ok: false, reason: "NOT_FOUND" };

  const gate = uploadGate(shipment.status, shipment.agreement.status);
  if (gate !== "OK") return { ok: false, reason: gate };

  const rating = toRatingAgreement(shipment.agreement);
  if (!rating.ok) {
    console.error(`Shipment ${shipmentId} has an approved agreement with missing rating terms.`);
    return { ok: false, reason: "CORRUPT_DATA" };
  }

  const decoded = decodeCsv(bytes);
  if (!decoded.ok) {
    return { ok: false, reason: "INVALID_FILE", error: decoded.error };
  }

  const parsed = parseEvidenceCsv(decoded.text);
  if ("fileError" in parsed) {
    return { ok: false, reason: "INVALID_FILE", error: parsed.fileError };
  }

  const check = checkParsedEvidence(parsed);
  if (!check.ok) {
    return {
      ok: false,
      reason: "INVALID_FILE",
      error: check.error,
      ...(check.rows ? { rows: check.rows } : {}),
    };
  }

  const lines = rateShipment(
    rating.agreement,
    parsed.readingsByCartonId,
    parsed.reviewCartonIds,
  );
  const data = buildEvidencePersistence(shipmentId, parsed, lines, randomUUID);

  // Interactive transaction: the PrismaNeon (WebSocket pool) adapter supports
  // it. If the guarded update matches no row, nothing was written, so
  // returning false leaves nothing to undo.
  const saved = await prisma.$transaction(
    async (tx) => {
      const updated = await tx.shipment.updateMany({
        where: { id: shipmentId, status: "APPROVED" },
        data: { status: "RATED" },
      });
      if (updated.count === 0) return false;
      // Readings can be empty when every row was rejected (all cartons REVIEW).
      if (data.readings.length > 0) {
        await tx.reading.createMany({ data: data.readings });
      }
      await tx.ratedLine.createMany({ data: data.ratedLines });
      if (data.outbox.length > 0) {
        await tx.outbox.createMany({ data: data.outbox });
      }
      return true;
    },
    { timeout: TRANSACTION_TIMEOUT_MS },
  );
  if (!saved) return { ok: false, reason: "ALREADY_RATED" };

  return {
    ok: true,
    response: toUploadResponse(shipmentId, lines, parsed.rejected),
  };
}

export type GetShipmentResult =
  | { ok: true; view: ShipmentView }
  | { ok: false; reason: "NOT_FOUND" };

export async function getShipment(id: string): Promise<GetShipmentResult> {
  const row = await prisma.shipment.findUnique({
    where: { id },
    select: {
      id: true,
      status: true,
      agreementId: true,
      customer: { select: { name: true } },
      agreement: {
        select: { currency: true, fullRateCents: true, reducedRateCents: true },
      },
      ratedLines: { select: { cartonId: true, result: true, reason: true } },
    },
  });
  if (!row) return { ok: false, reason: "NOT_FOUND" };
  return { ok: true, view: shipmentRowToView(row) };
}
