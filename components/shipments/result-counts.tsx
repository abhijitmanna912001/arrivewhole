import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { expectedSubtotalCents, formatAmount } from "@/lib/display-amounts"
import type { ResultCounts as Counts, ShipmentView } from "@/modules/evidence/mappers"

type Props = {
  counts: Counts
  rates: ShipmentView["rates"]
  currency: string | null
  /** null means GET cannot recover the upload's rejected-row count. */
  rejectedRowsCount: number | null
}

const CARDS = [
  { key: "full", label: "Full", note: "Cartons at the full rate" },
  { key: "reduced", label: "Reduced", note: "Cartons at the reduced rate" },
  {
    key: "review",
    label: "Review",
    note: "Excluded from the current invoice. Needs human follow-up outside this version.",
  },
] as const

function ResultCounts({ counts, rates, currency, rejectedRowsCount }: Props) {
  const subtotal = currency === "USD" ? expectedSubtotalCents(counts, rates) : null

  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {CARDS.map(({ key, label, note }) => (
          <Card key={key} size="sm">
            <CardHeader>
              <CardTitle>{label}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-1">
              <p className="font-mono text-2xl tabular-nums">{counts[key]}</p>
              <CardDescription>{note}</CardDescription>
            </CardContent>
          </Card>
        ))}
        <Card size="sm">
          <CardHeader>
            <CardTitle>Rejected rows</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-1">
            <p className="font-mono text-2xl tabular-nums">
              {rejectedRowsCount === null ? "Not available after reload" : rejectedRowsCount}
            </p>
            <CardDescription>CSV rows, not cartons</CardDescription>
          </CardContent>
        </Card>
      </div>

      {subtotal === null ? (
        <p className="font-medium">Expected subtotal not available</p>
      ) : (
        <div className="flex max-w-prose flex-col gap-1">
          <p>
            Expected subtotal (not an invoice amount):{" "}
            <span className="font-mono font-medium tabular-nums">{formatAmount(subtotal)}</span>
          </p>
          <p className="text-sm text-ink-muted">
            Full <span className="font-mono tabular-nums">{counts.full}</span> ×{" "}
            <span className="font-mono tabular-nums">{formatAmount(rates.fullRateCents)}</span>, Reduced{" "}
            <span className="font-mono tabular-nums">{counts.reduced}</span> ×{" "}
            <span className="font-mono tabular-nums">{formatAmount(rates.reducedRateCents)}</span>
          </p>
        </div>
      )}
      <p className="max-w-prose text-sm text-ink-muted">
        The invoice amount comes from Stripe and is shown only in Billing.
      </p>
    </div>
  )
}

export { ResultCounts }
