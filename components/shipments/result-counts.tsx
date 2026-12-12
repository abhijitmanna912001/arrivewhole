import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import { expectedSubtotalCents, formatAmount } from "@/lib/display-amounts"
import type { ResultCounts as Counts, ShipmentView } from "@/modules/evidence/mappers"

type Props = {
  counts: Counts
  rates: ShipmentView["rates"]
  currency: string | null
  /** null means GET cannot recover the upload's rejected-row count. */
  rejectedRowsCount: number | null
}

const NO_CARTONS: Counts = { full: 0, reduced: 0, review: 0 }

function ResultCounts({ counts, rates, currency, rejectedRowsCount }: Props) {
  // Amounts are shown only for USD, and only through the shared helper, so a
  // line and the subtotal can never disagree.
  const usd = currency === "USD"
  const subtotal = usd ? expectedSubtotalCents(counts, rates) : null
  const fullLine = usd ? expectedSubtotalCents({ ...NO_CARTONS, full: counts.full }, rates) : null
  const reducedLine = usd
    ? expectedSubtotalCents({ ...NO_CARTONS, reduced: counts.reduced }, rates)
    : null

  return (
    <div className="flex flex-col gap-6">
      <ul aria-label="Carton ratings" className="grid gap-3 sm:grid-cols-3">
        <li>
          <Card className="h-full">
            <CardContent className="flex h-full flex-col gap-2">
              <Badge variant="full">Full</Badge>
              <p className="font-mono text-4xl tabular-nums">{counts.full}</p>
              <p className="text-sm text-ink-muted">Cartons at the full rate</p>
              <p className="mt-auto border-t border-rule pt-2 font-mono text-sm tabular-nums">
                {fullLine === null ? (
                  "Amount unavailable"
                ) : (
                  <>
                    {counts.full} × {formatAmount(rates.fullRateCents)} = {formatAmount(fullLine)}
                  </>
                )}
              </p>
            </CardContent>
          </Card>
        </li>
        <li>
          <Card className="h-full">
            <CardContent className="flex h-full flex-col gap-2">
              <Badge variant="reduced">Reduced</Badge>
              <p className="font-mono text-4xl tabular-nums">{counts.reduced}</p>
              <p className="text-sm text-ink-muted">Cartons at the reduced rate</p>
              <p className="mt-auto border-t border-rule pt-2 font-mono text-sm tabular-nums">
                {reducedLine === null ? (
                  "Amount unavailable"
                ) : (
                  <>
                    {counts.reduced} × {formatAmount(rates.reducedRateCents)} ={" "}
                    {formatAmount(reducedLine)}
                  </>
                )}
              </p>
            </CardContent>
          </Card>
        </li>
        <li>
          <Card className="h-full bg-highlight">
            <CardContent className="flex h-full flex-col gap-2">
              <Badge variant="review">Review</Badge>
              <p className="font-mono text-4xl tabular-nums">{counts.review}</p>
              <p className="text-sm text-ink-muted">Cartons held for human review</p>
              <p className="mt-auto border-t border-rule pt-2 text-sm">
                Not billed, and not waived. Needs human follow-up outside this version.
              </p>
            </CardContent>
          </Card>
        </li>
      </ul>

      <div className="flex flex-col gap-3 border-y border-brass py-4 sm:flex-row sm:items-end sm:justify-between sm:gap-8">
        <div className="flex max-w-prose flex-col gap-1">
          <p className="font-heading text-lg">Expected subtotal</p>
          <p className="text-sm text-ink-muted">
            Full and Reduced cartons at the approved rates. Review cartons are not included.
          </p>
        </div>
        <p className="font-mono text-3xl tabular-nums">
          {subtotal === null ? (
            <span className="text-base">Not available</span>
          ) : (
            formatAmount(subtotal)
          )}
        </p>
      </div>

      <p className="max-w-prose text-sm text-ink-muted">
        <span className="font-medium text-ink">This is not the Stripe invoice.</span> It is a
        calculation from the rated cartons. The invoice amount comes from Stripe and is shown only
        in Billing.
      </p>

      <p className="text-sm text-ink-muted">
        Rejected CSV rows (rows, not cartons):{" "}
        <span className="font-mono tabular-nums text-ink">
          {rejectedRowsCount === null ? "not available after reload" : rejectedRowsCount}
        </span>
      </p>
    </div>
  )
}

export { ResultCounts }
