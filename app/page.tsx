import Link from "next/link";
import { BillingExample } from "@/components/landing/billing-example";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SimulatedBadge } from "@/components/ui/simulated-badge";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatAmount } from "@/lib/display-amounts";

// Landing page (docs/LLD-ui.md section 2). A server component with no step
// indicator; the flow starts at /upload.

const STEPS = [
  {
    number: 1,
    title: "Agreement",
    text: "Upload the agreement PDF. AI reads the rates and the shock and tilt conditions, each with its clause. A person checks and approves them.",
  },
  {
    number: 2,
    title: "Evidence",
    text: "Upload the shock and tilt readings for each carton. Code, not AI, rates each carton as full, reduced or needs review, using only the approved terms.",
  },
  {
    number: 3,
    title: "Billing",
    text: "Billable cartons go to Stripe meters as usage. An invoice is raised, and paid status comes only from a verified Stripe webhook.",
  },
] as const;

// The hero's illustration: fixed, synthetic figures in integer cents. It is a
// picture of the calculation, not data from a shipment, Stripe or the database.
const ILLUSTRATION = {
  full: { cartons: 5, rateCents: 400, amountCents: 2000 },
  reduced: { cartons: 2, rateCents: 250, amountCents: 500 },
  review: { cartons: 1 },
  subtotalCents: 2500,
} as const;

const CHECKS = [
  "The AI never sets a money amount. Nothing is billed until a person approves the terms.",
  "Missing or unclear evidence is flagged for review and not billed.",
  "Everything here is simulated data on a Stripe test sandbox. No real payments are made.",
] as const;

export default function Home() {
  return (
    <>
      <section
        aria-labelledby="hero-heading"
        className="grid items-start gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)] lg:gap-16"
      >
        <div>
          <h1 id="hero-heading" className="max-w-[18ch] text-4xl leading-tight sm:text-5xl">
            The invoice matches how the goods arrived.
          </h1>
          <p className="mt-5 max-w-prose text-lg">
            Turn approved commercial agreements and shipment-handling evidence into transparent,
            condition-aware Stripe billing.
          </p>
          <p className="mt-4 max-w-prose text-ink-muted">
            ArriveWhole reads the agreement between an exporter and an overseas buyer, rates every
            carton from its shock and tilt readings, and bills through Stripe. The shipment page
            shows the agreement clauses the ratings are based on.
          </p>
          <div className="mt-8 flex flex-col gap-4 sm:flex-row sm:items-center sm:gap-6">
            <Link
              href="/upload"
              prefetch={false}
              className={buttonVariants({ size: "lg", className: "min-h-11 w-full px-5 sm:w-auto" })}
            >
              Start with an agreement
            </Link>
            <a
              href="#how-heading"
              className="inline-flex min-h-11 items-center underline underline-offset-4"
            >
              See how it works
            </a>
          </div>
        </div>

        <Card aria-labelledby="illustration-heading">
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span id="illustration-heading">Illustrative shipment</span>
              <SimulatedBadge />
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Rating</TableHead>
                  <TableHead className="text-right">Cartons</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow>
                  <TableCell>
                    <Badge variant="full">Full</Badge>
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {ILLUSTRATION.full.cartons} × {formatAmount(ILLUSTRATION.full.rateCents)}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {formatAmount(ILLUSTRATION.full.amountCents)}
                  </TableCell>
                </TableRow>
                <TableRow>
                  <TableCell>
                    <Badge variant="reduced">Reduced</Badge>
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {ILLUSTRATION.reduced.cartons} × {formatAmount(ILLUSTRATION.reduced.rateCents)}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {formatAmount(ILLUSTRATION.reduced.amountCents)}
                  </TableCell>
                </TableRow>
                <TableRow className="bg-highlight">
                  <TableCell>
                    <Badge variant="review">Review</Badge>
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {ILLUSTRATION.review.cartons}
                  </TableCell>
                  <TableCell className="text-right">Not billed</TableCell>
                </TableRow>
              </TableBody>
              <TableFooter>
                <TableRow>
                  <TableCell colSpan={2}>Expected subtotal</TableCell>
                  <TableCell className="text-right font-mono text-lg tabular-nums">
                    {formatAmount(ILLUSTRATION.subtotalCents)}
                  </TableCell>
                </TableRow>
              </TableFooter>
            </Table>
            <p className="text-sm text-ink-muted">
              Simulated data, to show the calculation. This is not a Stripe invoice and not a
              payment.
            </p>
          </CardContent>
        </Card>
      </section>

      <section aria-labelledby="how-heading" className="mt-12">
        <h2 id="how-heading" tabIndex={-1} className="rule-double scroll-mt-20 text-xl outline-none">
          How it works
        </h2>
        <ol className="mt-6 grid gap-6 md:grid-cols-3">
          {STEPS.map((step) => (
            <li key={step.number} className="border-t border-rule pt-4">
              <h3 className="text-lg">
                <span className="font-mono tabular-nums text-brass-ink">{step.number}</span>{" "}
                {step.title}
              </h3>
              <p className="mt-2 max-w-prose">{step.text}</p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="try-heading" className="mt-12">
        <h2 id="try-heading" className="rule-double text-xl">
          See what evidence changes
        </h2>
        <div className="mt-6">
          <BillingExample />
        </div>
      </section>

      <section aria-labelledby="checked-heading" className="mt-12">
        <h2 id="checked-heading" className="rule-double text-xl">
          Built to be checked
        </h2>
        <ul className="mt-6 flex max-w-prose flex-col gap-4">
          {CHECKS.map((point) => (
            <li key={point} className="border-l-2 border-brass pl-4">
              {point}
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="example-heading" className="mt-12">
        <h2 id="example-heading" className="rule-double text-xl">
          Example
        </h2>
        <Card className="mt-6">
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>A synthetic exporter and buyer</span>
              <SimulatedBadge />
            </CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid max-w-prose gap-x-6 gap-y-3 sm:grid-cols-[auto_1fr]">
              <dt className="text-ink-muted">Seller</dt>
              <dd>Kaveri Brassworks Pvt Ltd, a brassware exporter in India.</dd>
              <dt className="text-ink-muted">Buyer</dt>
              <dd>Larkspur Table &amp; Home LLC, an overseas retailer.</dd>
              <dt className="text-ink-muted">Billed</dt>
              <dd>Per carton.</dd>
              <dt className="text-ink-muted">Price</dt>
              <dd>
                The full rate, or the reduced rate when a carton&apos;s shock reading is above the
                agreement&apos;s shock limit, or the carton was tilted and the agreement counts a
                tilt. The rates and the limit come from the agreement.
              </dd>
            </dl>
          </CardContent>
        </Card>
      </section>
    </>
  );
}
