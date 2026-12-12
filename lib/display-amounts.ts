// Display-only money helpers (docs/LLD-ui.md sections 1 and 7). Components
// call formatAmount, never formatCents directly: formatCents throws for
// anything that is not a safe integer, and a page must never crash on bad data.
import { formatCents } from "@/lib/utils";
import type { ResultCounts, ShipmentView } from "@/modules/evidence/mappers";

export const AMOUNT_UNAVAILABLE = "Amount unavailable";

type Rates = ShipmentView["rates"];
type Result = ShipmentView["cartons"][number]["result"];

/** Integer cents as USD ("$12.50"), or "Amount unavailable". Never throws. */
export function formatAmount(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return AMOUNT_UNAVAILABLE;
  return formatCents(value);
}

/** The display-only per-carton rate. REVIEW cartons are never billed. */
export function cartonAmountCents(result: Result, rates: Rates): number | null {
  if (result === "REVIEW") return null;
  const amount = result === "FULL" ? rates.fullRateCents : rates.reducedRateCents;
  return Number.isSafeInteger(amount) ? amount : null;
}

/**
 * FULL count × full rate plus REDUCED count × reduced rate. REVIEW cartons add
 * nothing. Returns null rather than displaying a rounded or unsafe amount.
 */
export function expectedSubtotalCents(counts: ResultCounts, rates: Rates): number | null {
  const values = [counts.full, counts.reduced, counts.review];
  if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) return null;
  const fullRate = rates.fullRateCents;
  const reducedRate = rates.reducedRateCents;
  if (!Number.isSafeInteger(fullRate) || !Number.isSafeInteger(reducedRate)) return null;
  // Number.isSafeInteger does not narrow nullable numbers for TypeScript.
  if (fullRate === null || reducedRate === null) return null;

  const full = counts.full * fullRate;
  const reduced = counts.reduced * reducedRate;
  const subtotal = full + reduced;
  return Number.isSafeInteger(full) && Number.isSafeInteger(reduced) && Number.isSafeInteger(subtotal)
    ? subtotal
    : null;
}
