// Display-only money helpers (docs/LLD-ui.md section 1). Components call
// formatAmount, never formatCents directly: formatCents throws for anything
// that is not a safe integer, and a page must never crash on a bad amount.
import { formatCents } from "@/lib/utils";

export const AMOUNT_UNAVAILABLE = "Amount unavailable";

/** Integer cents as USD ("$12.50"), or "Amount unavailable". Never throws. */
export function formatAmount(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return AMOUNT_UNAVAILABLE;
  return formatCents(value);
}
