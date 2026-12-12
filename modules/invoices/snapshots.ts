// Structural snapshots of retrieved Stripe invoices for invoice-checks.ts.
// Pure: type-only import of the adapter's Stripe types, no SDK call. Field
// paths match the pinned API 2026-11-18.endive, as the gate read them
// ([Verified] in G2 to G5: parent.subscription_details.subscription and
// line.pricing.price_details.price).
import type { StripeInvoice, StripeInvoiceLineItem } from "@/lib/stripe";
import type { ListedInvoice, RetrievedInvoice, RetrievedLine } from "./invoice-checks.ts";

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

export function subscriptionIdOf(invoice: Pick<StripeInvoice, "parent">): string | null {
  return idOf(invoice.parent?.subscription_details?.subscription as string | { id: string } | null | undefined);
}

export function toRetrievedInvoice(invoice: StripeInvoice): RetrievedInvoice {
  return {
    id: invoice.id,
    customer: idOf(invoice.customer as string | { id: string } | null),
    subscriptionId: subscriptionIdOf(invoice),
    billing_reason: invoice.billing_reason ?? null,
    status: invoice.status ?? null,
    currency: invoice.currency,
    subtotal: invoice.subtotal,
    total: invoice.total,
    amount_due: invoice.amount_due,
    amount_paid: invoice.amount_paid,
    amount_remaining: invoice.amount_remaining,
    attempt_count: invoice.attempt_count,
    automatically_finalizes_at: invoice.automatically_finalizes_at ?? null,
    hosted_invoice_url: invoice.hosted_invoice_url ?? null,
  };
}

export function toRetrievedLine(line: StripeInvoiceLineItem): RetrievedLine {
  return {
    id: line.id,
    amount: line.amount,
    currency: line.currency,
    quantity: line.quantity,
    priceId: idOf(line.pricing?.price_details?.price as string | { id: string } | null | undefined),
    period: { start: line.period.start, end: line.period.end },
  };
}

export function toListedInvoice(invoice: StripeInvoice): ListedInvoice {
  return { id: invoice.id, status: invoice.status ?? null, billing_reason: invoice.billing_reason ?? null, subscriptionId: subscriptionIdOf(invoice) };
}
