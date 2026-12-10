// Zod schemas for the agreement approval request body (FR2). Unknown keys are
// stripped (not rejected). Rates are integer cents.
import { z } from "zod";

export const MAX_RATE_CENTS = 1_000_000;
export const MAX_SHOCK_LIMIT_G = 1000;
export const MAX_CUSTOMER_NAME_CHARS = 120;

const ClausesSchema = z.object({
  currency: z.string().optional(),
  fullRateCents: z.string().optional(),
  reducedRateCents: z.string().optional(),
  shockLimitG: z.string().optional(),
  tiltCounts: z.string().optional(),
});

export const ApprovalBodySchema = z.object({
  customerName: z.string().trim().min(1).max(MAX_CUSTOMER_NAME_CHARS),
  currency: z.string().regex(/^[A-Z]{3}$/, "Currency must be 3 uppercase letters"),
  fullRateCents: z.number().int().min(1).max(MAX_RATE_CENTS),
  reducedRateCents: z.number().int().min(1).max(MAX_RATE_CENTS),
  // z.number() already rejects NaN and Infinity in Zod 4.
  shockLimitG: z.number().gt(0).max(MAX_SHOCK_LIMIT_G),
  tiltCounts: z.boolean(),
  clauses: ClausesSchema.optional(),
});

export type ApprovalBody = z.infer<typeof ApprovalBodySchema>;

/** The [id] route segment. Every id is a uuid (docs/ARCHITECTURE.md). */
export const AgreementIdSchema = z.uuid();

/** The terms part of the approval body (everything resolveApproval needs). */
export type SubmittedTerms = Omit<ApprovalBody, "customerName">;
