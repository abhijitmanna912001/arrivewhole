// Pure mapping between the extractor/approval results, Prisma data and the API
// views. No I/O, no database client: only types come from the generated Prisma
// client, so Vitest never loads it. service.ts is the one place that touches
// the database.
import type { Agreement, Prisma } from "@/app/generated/prisma/client";
import { z } from "zod";
import type {
  AgreementTerms,
  ExtractionOutcome,
  TermName,
} from "./extract-agreement.ts";
import type { ApprovedClauses, ApprovedTerms } from "./resolve-approval.ts";

// ---------------------------------------------------------------------------
// NUL characters. Postgres rejects \u0000 in text and jsonb columns, and PDF
// text extraction can produce it.
// ---------------------------------------------------------------------------

export function stripNul(text: string): string {
  return text.replaceAll("\u0000", "");
}

/** Copy of a JSON-like value with \u0000 removed from every string and key. */
export function stripNulDeep<T>(value: T): T {
  return strip(value) as T;
}

function strip(value: unknown): unknown {
  if (typeof value === "string") return stripNul(value);
  if (Array.isArray(value)) return value.map(strip);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [stripNul(key), strip(inner)]),
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// Shape of Agreement.clauses. A draft holds the extractor's terms (with an
// optional "problem"); an approved agreement holds resolveApproval's terms
// (with "enteredByPerson"). One schema reads both.
// ---------------------------------------------------------------------------

function storedTerm<TValue extends z.ZodType>(value: TValue) {
  return z.object({
    value: value.nullable(),
    clause: z.string().nullable(),
    status: z.enum(["found", "unclear"]),
    verified: z.boolean(),
    problem: z.string().optional(),
    enteredByPerson: z.boolean().optional(),
  });
}

export const StoredTermsSchema = z.object({
  currency: storedTerm(z.string()),
  fullRateCents: storedTerm(z.number()),
  reducedRateCents: storedTerm(z.number()),
  shockLimitG: storedTerm(z.number()),
  tiltCounts: storedTerm(z.boolean()),
});

/** Assignable to AgreementTerms, so it can go straight into resolveApproval. */
export type StoredTerms = z.infer<typeof StoredTermsSchema>;

export type ParsedTerms =
  | { ok: true; terms: StoredTerms }
  | { ok: false };

export function parseStoredTerms(json: unknown): ParsedTerms {
  const parsed = StoredTermsSchema.safeParse(json);
  return parsed.success ? { ok: true, terms: parsed.data } : { ok: false };
}

// ---------------------------------------------------------------------------
// Summary of the terms, shared by POST (response) and GET (view).
// ---------------------------------------------------------------------------

export type TermsSummary = {
  /** Terms whose status is "unclear". */
  unclearFields: TermName[];
  /** Terms whose quoted clause was not found in the agreement text. */
  unverifiedClauses: TermName[];
  /** True only when every term is found and its clause is verified. */
  canApprove: boolean;
};

const TERM_NAMES: readonly TermName[] = [
  "currency",
  "fullRateCents",
  "reducedRateCents",
  "shockLimitG",
  "tiltCounts",
];

export function summarizeTerms(terms: AgreementTerms): TermsSummary {
  return {
    unclearFields: TERM_NAMES.filter((n) => terms[n].status === "unclear"),
    unverifiedClauses: TERM_NAMES.filter(
      (n) => terms[n].clause !== null && !terms[n].verified,
    ),
    canApprove: TERM_NAMES.every(
      (n) => terms[n].status === "found" && terms[n].verified,
    ),
  };
}

// ---------------------------------------------------------------------------
// POST /api/contracts: extractor outcome to Prisma data and response.
// ---------------------------------------------------------------------------

/** Term columns hold the extracted value, or null where the term is unclear. */
export function extractionToCreateData(
  outcome: ExtractionOutcome,
): Prisma.AgreementCreateInput {
  const { terms } = outcome;
  return {
    status: "DRAFT",
    currency: terms.currency.value,
    fullRateCents: terms.fullRateCents.value,
    reducedRateCents: terms.reducedRateCents.value,
    shockLimitG: terms.shockLimitG.value,
    tiltCounts: terms.tiltCounts.value,
    clauses: stripNulDeep(terms) as Prisma.InputJsonObject,
    sourceText: stripNul(outcome.sourceText),
  };
}

export type CreateResponse = TermsSummary & {
  id: string;
  terms: AgreementTerms;
};

export function toCreateResponse(
  id: string,
  outcome: ExtractionOutcome,
): CreateResponse {
  // Return what was stored, so POST and GET show the same text.
  const terms = stripNulDeep(outcome.terms);
  return { id, terms, ...summarizeTerms(terms) };
}

// ---------------------------------------------------------------------------
// GET /api/contracts/[id]: database row to API view.
// ---------------------------------------------------------------------------

export type AgreementRow = Pick<
  Agreement,
  "id" | "status" | "clauses" | "approvedAt"
> & { shipments: { id: string }[] };

export type AgreementView = Pick<TermsSummary, "unclearFields" | "canApprove"> & {
  id: string;
  status: Agreement["status"];
  terms: StoredTerms;
  /** ISO 8601, UTC. */
  approvedAt: string | null;
  /** null until the agreement is approved. */
  shipmentId: string | null;
};

export type AgreementViewResult =
  | { ok: true; view: AgreementView }
  | { ok: false; reason: "CORRUPT_CLAUSES" };

export function agreementRowToView(row: AgreementRow): AgreementViewResult {
  const parsed = parseStoredTerms(row.clauses);
  if (!parsed.ok) return { ok: false, reason: "CORRUPT_CLAUSES" };
  const { unclearFields, canApprove } = summarizeTerms(parsed.terms);
  return {
    ok: true,
    view: {
      id: row.id,
      status: row.status,
      terms: parsed.terms,
      unclearFields,
      canApprove,
      approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
      shipmentId: row.shipments[0]?.id ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// POST /api/contracts/[id]/approve: approval to Prisma data.
// ---------------------------------------------------------------------------

export function approvalToUpdateData(
  resolved: { terms: ApprovedTerms; clauses: ApprovedClauses },
  now: Date,
): Prisma.AgreementUpdateManyMutationInput {
  return {
    status: "APPROVED",
    approvedAt: now,
    currency: resolved.terms.currency,
    fullRateCents: resolved.terms.fullRateCents,
    reducedRateCents: resolved.terms.reducedRateCents,
    shockLimitG: resolved.terms.shockLimitG,
    tiltCounts: resolved.terms.tiltCounts,
    clauses: resolved.clauses as Prisma.InputJsonObject,
  };
}

/** The submitted name, with \u0000 removed (Postgres rejects it). */
export function customerNameForSave(name: string): string {
  return stripNul(name);
}

// ---------------------------------------------------------------------------
// Request validation messages.
// ---------------------------------------------------------------------------

/** One client-safe line from a Zod error: "path: message; path: message". */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path === "" ? issue.message : `${path}: ${issue.message}`;
    })
    .join("; ");
}
