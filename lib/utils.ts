export { cn } from "cn"

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

/**
 * Formats integer cents as USD, e.g. 123456 -> "$1,234.56", -500 -> "-$5.00".
 * Render the result in the mono font with tabular-nums (docs/DESIGN.md).
 *
 * Throws a RangeError for NaN, Infinity, fractional or unsafe integers: money is
 * integer cents everywhere, so any other value is an upstream bug and must not be
 * shown as a plausible amount.
 */
export function formatCents(cents: number): string {
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError(`formatCents expects integer cents, got ${String(cents)}`)
  }
  return usd.format(cents / 100)
}
