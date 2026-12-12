import { Badge } from "@/components/ui/badge"
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { cartonAmountCents, formatAmount } from "@/lib/display-amounts"
import type { CartonView, ShipmentView } from "@/modules/evidence/mappers"

function ResultBadge({ result }: { result: CartonView["result"] }) {
  if (result === "FULL") return <Badge variant="full">Full</Badge>
  if (result === "REDUCED") return <Badge variant="reduced">Reduced</Badge>
  return <Badge variant="review">Review</Badge>
}

function CartonTable({
  cartons,
  rates,
}: {
  cartons: CartonView[]
  rates: ShipmentView["rates"]
}) {
  const hasReview = cartons.some((carton) => carton.result === "REVIEW")

  return (
    <div className="flex flex-col gap-3">
      <Table>
        <TableCaption>
          Rated cartons ({cartons.length}). Amounts are the per-carton rates from the approved
          agreement, not invoice lines.
        </TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead>Carton</TableHead>
            <TableHead>Result</TableHead>
            <TableHead>Reason</TableHead>
            <TableHead className="text-right">Amount</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {cartons.map((carton) => {
            const amount = cartonAmountCents(carton.result, rates)
            return (
              <TableRow
                key={carton.cartonId}
                className={carton.result === "REVIEW" ? "bg-highlight" : undefined}
              >
                <TableCell className="font-mono">{carton.cartonId}</TableCell>
                <TableCell>
                  <ResultBadge result={carton.result} />
                </TableCell>
                <TableCell>{carton.reason}</TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {carton.result === "REVIEW" ? "Not billed" : formatAmount(amount)}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
      {hasReview ? (
        <p className="max-w-prose text-sm text-ink-muted">
          Review: Excluded from the current invoice. Needs human follow-up outside this version.
        </p>
      ) : null}
    </div>
  )
}

export { CartonTable }
