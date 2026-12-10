// Agreement service (FR1, FR2). The only file in this module that touches the
// database. Expected failures come back as typed results; only unexpected
// errors (for example a database outage) are thrown, and the route logs them
// and answers with a generic 500.
import { prisma } from "@/lib/db";
import { extractAgreementTerms } from "./extract-agreement.ts";
import {
  agreementRowToView,
  approvalToUpdateData,
  customerNameForSave,
  extractionToCreateData,
  parseStoredTerms,
  toCreateResponse,
  type AgreementView,
  type CreateResponse,
} from "./mappers.ts";
import { resolveApproval } from "./resolve-approval.ts";
import type { ApprovalBody } from "./schemas.ts";

export type CreateDraftResult =
  | { ok: true; response: CreateResponse }
  | { ok: false; reason: "EXTRACTION_FAILED" };

/** Extracts terms from the PDF and saves a DRAFT agreement. */
export async function createDraftAgreement(
  pdfBytes: Uint8Array,
): Promise<CreateDraftResult> {
  let outcome;
  try {
    outcome = await extractAgreementTerms({ kind: "pdf", bytes: pdfBytes });
  } catch (error) {
    // The real error stays in the server log. It may contain provider text.
    console.error("Agreement extraction failed:", error);
    return { ok: false, reason: "EXTRACTION_FAILED" };
  }
  const row = await prisma.agreement.create({
    data: extractionToCreateData(outcome),
    select: { id: true },
  });
  return { ok: true, response: toCreateResponse(row.id, outcome) };
}

export type GetAgreementResult =
  | { ok: true; view: AgreementView }
  | { ok: false; reason: "NOT_FOUND" | "CORRUPT_DATA" };

export async function getAgreement(id: string): Promise<GetAgreementResult> {
  const row = await prisma.agreement.findUnique({
    where: { id },
    select: {
      id: true,
      status: true,
      clauses: true,
      approvedAt: true,
      // One agreement has one shipment in the MVP. Empty until approval.
      shipments: { select: { id: true }, orderBy: { createdAt: "asc" }, take: 1 },
    },
  });
  if (!row) return { ok: false, reason: "NOT_FOUND" };
  const mapped = agreementRowToView(row);
  if (!mapped.ok) {
    console.error(`Agreement ${id} has unreadable clauses.`);
    return { ok: false, reason: "CORRUPT_DATA" };
  }
  return { ok: true, view: mapped.view };
}

export type ApproveResult =
  | {
      ok: true;
      agreementId: string;
      customerId: string;
      shipmentId: string;
    }
  | { ok: false; reason: "NOT_FOUND" | "NOT_DRAFT" | "CORRUPT_DATA" }
  | { ok: false; reason: "PROBLEMS"; problems: string[] };

/**
 * Approves a DRAFT agreement and creates its customer and shipment in one
 * transaction. The agreement UPDATE only matches while the status is still
 * DRAFT, so a double click or a race cannot approve twice.
 */
export async function approveAgreement(
  id: string,
  body: ApprovalBody,
): Promise<ApproveResult> {
  const draft = await prisma.agreement.findUnique({
    where: { id },
    select: { status: true, clauses: true, sourceText: true },
  });
  if (!draft) return { ok: false, reason: "NOT_FOUND" };
  if (draft.status !== "DRAFT") return { ok: false, reason: "NOT_DRAFT" };

  const stored = parseStoredTerms(draft.clauses);
  if (!stored.ok) {
    console.error(`Agreement ${id} has unreadable clauses.`);
    return { ok: false, reason: "CORRUPT_DATA" };
  }

  const { customerName, ...submittedTerms } = body;
  const resolved = resolveApproval(stored.terms, draft.sourceText, submittedTerms);
  if (!resolved.ok) {
    return { ok: false, reason: "PROBLEMS", problems: resolved.problems };
  }

  const updateData = approvalToUpdateData(resolved, new Date());
  const name = customerNameForSave(customerName);

  // Interactive transaction: the PrismaNeon (WebSocket pool) adapter supports
  // it. If the guarded update matches no row, nothing was written, so
  // returning null leaves nothing to undo.
  const created = await prisma.$transaction(async (tx) => {
    const updated = await tx.agreement.updateMany({
      where: { id, status: "DRAFT" },
      data: updateData,
    });
    if (updated.count === 0) return null;
    const customer = await tx.customer.create({
      data: { name },
      select: { id: true },
    });
    const shipment = await tx.shipment.create({
      data: { agreementId: id, customerId: customer.id, status: "APPROVED" },
      select: { id: true },
    });
    return { customerId: customer.id, shipmentId: shipment.id };
  });
  if (!created) return { ok: false, reason: "NOT_DRAFT" };
  return { ok: true, agreementId: id, ...created };
}
