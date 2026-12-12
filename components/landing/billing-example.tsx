"use client"

import { useId, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { SimulatedBadge } from "@/components/ui/simulated-badge"
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { expectedSubtotalCents, formatAmount } from "@/lib/display-amounts"

// Landing page only: a local illustration of how handling evidence changes the
// expected subtotal. Fixed synthetic figures and one boolean of React state.
// It calls nothing (no API, Stripe, database or OpenAI), stores nothing, and
// never shows a payment or a paid state. Nothing moves unless the button is
// used, and the only transition is skipped under prefers-reduced-motion.

const RATES = { fullRateCents: 400, reducedRateCents: 250 } as const

type Rating = "FULL" | "REDUCED" | "REVIEW"

const CARTONS: readonly { id: string; rating: Rating; evidence: string }[] = [
  { id: "C001", rating: "FULL", evidence: "No shock above the limit, not tilted" },
  { id: "C002", rating: "REDUCED", evidence: "Shock above the limit" },
  { id: "C003", rating: "REDUCED", evidence: "Tilted, and the agreement counts a tilt" },
  { id: "C004", rating: "FULL", evidence: "No shock above the limit, not tilted" },
  { id: "C005", rating: "FULL", evidence: "No shock above the limit, not tilted" },
  { id: "C006", rating: "REVIEW", evidence: "Readings incomplete" },
  { id: "C007", rating: "FULL", evidence: "No shock above the limit, not tilted" },
  { id: "C008", rating: "FULL", evidence: "No shock above the limit, not tilted" },
]

const count = (rating: Rating) => CARTONS.filter((carton) => carton.rating === rating).length
const COUNTS = { full: count("FULL"), reduced: count("REDUCED"), review: count("REVIEW") }
const NONE = { full: 0, reduced: 0, review: 0 }

// Every amount goes through the same helper the shipment screen uses.
const HYPOTHETICAL = expectedSubtotalCents({ ...NONE, full: CARTONS.length }, RATES)
const FULL_LINE = expectedSubtotalCents({ ...NONE, full: COUNTS.full }, RATES)
const REDUCED_LINE = expectedSubtotalCents({ ...NONE, reduced: COUNTS.reduced }, RATES)
const SUBTOTAL = expectedSubtotalCents(COUNTS, RATES)
// What the reduced cartons would have added at the full rate, and what the review carton would have.
const REDUCED_AT_FULL = expectedSubtotalCents({ ...NONE, full: COUNTS.reduced }, RATES)
const REVIEW_AT_FULL = expectedSubtotalCents({ ...NONE, full: COUNTS.review }, RATES)

function difference(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a - b
}

const STAMP: Record<Rating, { variant: "full" | "reduced" | "review"; label: string }> = {
  FULL: { variant: "full", label: "Full" },
  REDUCED: { variant: "reduced", label: "Reduced" },
  REVIEW: { variant: "review", label: "Review" },
}

function BillingExample() {
  const id = useId()
  const [applied, setApplied] = useState(false)

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>Eight cartons, one shipment</span>
          <SimulatedBadge />
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <p className="max-w-prose text-sm text-ink-muted">
          A simulated illustration. It runs only in this page: nothing is sent, saved, invoiced or
          paid.
        </p>

        <div className="grid gap-8 lg:grid-cols-2">
          <div className="flex flex-col gap-3">
            <h3 id={`${id}-cartons`} className="text-lg">
              Cartons
            </h3>
            <ul aria-labelledby={`${id}-cartons`} className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {CARTONS.map((carton) => {
                const stamp = STAMP[carton.rating]
                return (
                  <li
                    key={carton.id}
                    className={`flex flex-col gap-2 rounded-lg border border-rule p-2 motion-safe:transition-colors motion-safe:duration-300 ${
                      applied && carton.rating === "REVIEW" ? "bg-highlight" : ""
                    }`}
                  >
                    <span className="font-mono text-sm tabular-nums">{carton.id}</span>
                    {applied ? (
                      <Badge variant={stamp.variant}>{stamp.label}</Badge>
                    ) : (
                      <Badge variant="outline">Not rated</Badge>
                    )}
                    <span className="text-xs text-ink-muted">
                      {applied ? carton.evidence : "No evidence applied"}
                    </span>
                  </li>
                )
              })}
            </ul>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Button
                type="button"
                variant={applied ? "outline" : "default"}
                aria-pressed={applied}
                aria-controls={`${id}-result`}
                onClick={() => setApplied((current) => !current)}
                className="min-h-11 px-4"
              >
                {applied ? "Remove example evidence" : "Apply example evidence"}
              </Button>
              <span className="text-sm text-ink-muted">
                {applied ? "Showing the rated shipment." : "Showing the shipment before any evidence."}
              </span>
            </div>
          </div>

          <div id={`${id}-result`} aria-live="polite" className="flex flex-col gap-3">
            <h3 className="text-lg">
              {applied ? "Expected subtotal after evidence" : "Hypothetical total before evidence"}
            </h3>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Line</TableHead>
                  <TableHead className="text-right">Cartons</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                </TableRow>
              </TableHeader>
              {applied ? (
                <TableBody>
                  <TableRow>
                    <TableCell>
                      <Badge variant="full">Full</Badge>
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {COUNTS.full} × {formatAmount(RATES.fullRateCents)}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {formatAmount(FULL_LINE)}
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell>
                      <Badge variant="reduced">Reduced</Badge>
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {COUNTS.reduced} × {formatAmount(RATES.reducedRateCents)}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {formatAmount(REDUCED_LINE)}
                    </TableCell>
                  </TableRow>
                  <TableRow className="bg-highlight">
                    <TableCell>
                      <Badge variant="review">Review</Badge>
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">{COUNTS.review}</TableCell>
                    <TableCell className="text-right">Excluded</TableCell>
                  </TableRow>
                </TableBody>
              ) : (
                <TableBody>
                  <TableRow>
                    <TableCell>Every carton at the full rate</TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {CARTONS.length} × {formatAmount(RATES.fullRateCents)}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {formatAmount(HYPOTHETICAL)}
                    </TableCell>
                  </TableRow>
                </TableBody>
              )}
              <TableFooter>
                <TableRow>
                  <TableCell colSpan={2}>
                    {applied ? "Expected subtotal" : "Hypothetical total"}
                  </TableCell>
                  <TableCell className="text-right font-mono text-lg tabular-nums">
                    {formatAmount(applied ? SUBTOTAL : HYPOTHETICAL)}
                  </TableCell>
                </TableRow>
              </TableFooter>
            </Table>

            {applied ? (
              <div className="flex flex-col gap-3 text-sm">
                <dl className="flex flex-col gap-3">
                  <div className="border-l-2 border-brass pl-3">
                    <dt className="font-medium">Reduced-rate cartons are still billed</dt>
                    <dd className="text-ink-muted">
                      Two cartons had a handling event the agreement prices lower. They are billed
                      at the reduced rate:{" "}
                      <span className="font-mono tabular-nums">
                        {formatAmount(difference(REDUCED_AT_FULL, REDUCED_LINE))}
                      </span>{" "}
                      less than at the full rate.
                    </dd>
                  </div>
                  <div className="border-l-2 border-brass pl-3">
                    <dt className="font-medium">A review carton is held out of billing</dt>
                    <dd className="text-ink-muted">
                      One carton&apos;s evidence was incomplete, so no rate can be chosen. It is not
                      billed and not waived:{" "}
                      <span className="font-mono tabular-nums">{formatAmount(REVIEW_AT_FULL)}</span>{" "}
                      stays out of the subtotal until a person resolves it.
                    </dd>
                  </div>
                </dl>
                <p className="text-ink-muted">
                  The expected subtotal is{" "}
                  <span className="font-mono tabular-nums">
                    {formatAmount(difference(HYPOTHETICAL, SUBTOTAL))}
                  </span>{" "}
                  lower than the hypothetical total. It is a calculation, not a Stripe invoice.
                </p>
              </div>
            ) : (
              <p className="max-w-prose text-sm text-ink-muted">
                Without evidence, the only assumption available is that every carton arrived whole.
                Apply the example evidence to see what the readings change.
              </p>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

export { BillingExample }
