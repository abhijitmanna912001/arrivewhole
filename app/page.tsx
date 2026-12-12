import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SimulatedBadge } from "@/components/ui/simulated-badge";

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

const CHECKS = [
  "The AI never sets a money amount. Nothing is billed until a person approves the terms.",
  "Missing or unclear evidence is flagged for review and not billed.",
  "Everything here is simulated data on a Stripe test sandbox. No real payments are made.",
] as const;

export default function Home() {
  return (
    <>
      <section aria-labelledby="hero-heading">
        <h1 id="hero-heading" className="max-w-prose text-3xl sm:text-4xl">
          Bill overseas buyers per carton, only for what you can prove
        </h1>
        <p className="mt-4 max-w-prose">
          ArriveWhole reads the agreement between an exporter and an overseas buyer, rates every
          carton from its shock and tilt readings, and bills through Stripe. The shipment page
          shows the agreement clauses the ratings are based on.
        </p>
        <p className="mt-6">
          <Link
            href="/upload"
            prefetch={false}
            className={buttonVariants({ size: "lg", className: "w-full sm:w-auto" })}
          >
            Start with an agreement
          </Link>
        </p>
      </section>

      <section aria-labelledby="how-heading" className="mt-12">
        <h2 id="how-heading" className="rule-double text-xl">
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
