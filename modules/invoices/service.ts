// Invoices service (FR8). Applies signature-verified invoice events to the
// existing reconciled Invoice row and the Shipment status
// (docs/LLD-billing.md sections 3, 13.1 and 13.3). It never creates an Invoice
// row: close-period does. The only file in this module that touches the
// database.
import { prisma } from "@/lib/db";
import {
  decidePaymentEvent,
  type InvoiceEventType,
  type InvoiceExpectation,
  type LocalInvoiceRow,
  type PaymentEventDecision,
  type RetrievedInvoice,
  type RetrievedLine,
  type ShipmentStatus,
} from "./invoice-checks.ts";

export type InvoiceEventInput = {
  event: { id: string; type: InvoiceEventType };
  shipmentId: string;
  shipmentStatus: ShipmentStatus;
  localInvoice: LocalInvoiceRow | null;
  expected: Omit<InvoiceExpectation, "stripeInvoiceId" | "totalCents">;
  retrieved: { invoice: RetrievedInvoice; lines: readonly RetrievedLine[] };
};

export type InvoiceEventOutcome = { status: 200 | 503; body: { received: true } | { error: string; code: string } };

export type InvoiceStore = {
  /**
   * Section 13.3, one transaction, no network call: record the event id
   * (skipDuplicates), then the decision's conditional updates. False when the
   * event was already recorded (a concurrent duplicate); nothing is changed.
   */
  applyInTransaction(eventId: string, shipmentId: string, stripeInvoiceId: string | null, decision: PaymentEventDecision): Promise<boolean>;
};

const RECEIVED: InvoiceEventOutcome = { status: 200, body: { received: true } };

export async function applyInvoiceEvent(input: InvoiceEventInput, store: InvoiceStore = prismaInvoiceStore): Promise<InvoiceEventOutcome> {
  const decision = decidePaymentEvent({
    event: { id: input.event.id, type: input.event.type, signatureVerified: true },
    alreadyProcessed: false,
    shipmentStatus: input.shipmentStatus,
    localInvoice: input.localInvoice,
    retrieved: input.retrieved,
    expected: input.expected,
  });
  if (decision.kind === "NOT_ACKNOWLEDGED") {
    // Not recorded and not applied: Stripe delivers it again. Ids only in the log.
    console.error(`Invoice event ${input.event.id} (${input.event.type}) not applied: ${decision.code}.`);
    return { status: 503, body: { error: "The event cannot be applied to the reconciled invoice yet.", code: decision.code } };
  }
  if (decision.kind === "DUPLICATE") return RECEIVED;
  await store.applyInTransaction(input.event.id, input.shipmentId, input.localInvoice?.stripeInvoiceId ?? null, decision);
  return RECEIVED;
}

export const prismaInvoiceStore: InvoiceStore = {
  async applyInTransaction(eventId, shipmentId, stripeInvoiceId, decision) {
    return prisma.$transaction(async (tx) => {
      const recorded = await tx.processedEvent.createMany({ data: [{ stripeEventId: eventId }], skipDuplicates: true });
      if (recorded.count === 0) return false;
      if (stripeInvoiceId === null) return true;
      switch (decision.kind) {
        case "RECORD_AND_UPDATE_INVOICE":
          if (decision.status === "open") {
            await tx.invoice.updateMany({ where: { stripeInvoiceId, status: "draft" }, data: { status: "open" } });
          }
          if (decision.hostedUrl !== null) {
            await tx.invoice.updateMany({ where: { stripeInvoiceId, hostedUrl: null }, data: { hostedUrl: decision.hostedUrl } });
          }
          return true;
        case "APPLY_PAID":
          // PAID never regresses: every update excludes rows that are already paid / PAID.
          await tx.invoice.updateMany({
            where: { stripeInvoiceId, status: { not: "paid" } },
            data: { status: "paid", amountPaidCents: decision.invoice.amountPaidCents, amountRemainingCents: 0 },
          });
          await tx.shipment.updateMany({ where: { id: shipmentId, status: { in: ["INVOICED", "FAILED"] } }, data: { status: "PAID" } });
          return true;
        case "APPLY_FAILED":
          // The retrieved invoice was verified open. A row still `draft` (the failure arrived
          // before invoice.finalized) moves forward with it; a paid row is never touched.
          await tx.invoice.updateMany({
            where: { stripeInvoiceId, status: { not: "paid" } },
            data: { status: decision.invoice.status, amountPaidCents: 0, amountRemainingCents: decision.invoice.amountRemainingCents },
          });
          await tx.shipment.updateMany({ where: { id: shipmentId, status: "INVOICED" }, data: { status: "FAILED" } });
          return true;
        default:
          return true;
      }
    });
  },
};
