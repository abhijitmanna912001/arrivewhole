// What the gate's local webhook receiver does with a verified event. Pure:
// the receiver verifies the signature first, then calls these functions.
//
// Duplicate protection: an event id is applied once. A second delivery of the
// same event (a Stripe retry, or a local replay of a captured delivery) is
// recorded as a duplicate and changes nothing.
// Ordering: Stripe does not guarantee order, so PAID is never downgraded.

export const GATE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "checkout.session.completed",
  "invoice.created",
  "invoice.finalized",
  "invoice.paid",
  "invoice.payment_failed",
  "test_helpers.test_clock.ready",
]);

export type DeliveryVia = "stripe" | "local-replay";

export type VerifiedEventLike = {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  data: { object: unknown };
};

export type LocalInvoiceStatus = "CREATED" | "FINALIZED" | "PAID" | "FAILED";

export type WebhookReceipt = {
  eventId: string;
  type: string;
  via: DeliveryVia;
  receivedAt: string;
  objectId: string | null;
  outcome: "applied" | "duplicate" | "ignored-type";
};

export type GateWebhookRecord = {
  version: 1;
  runId: string;
  processedEventIds: string[];
  receipts: WebhookReceipt[];
  invoices: Record<string, { status: LocalInvoiceStatus; byEventId: string; updatedAt: string }>;
  cardSetup: { checkoutSessionId: string; byEventId: string } | null;
};

export function emptyWebhookRecord(runId: string): GateWebhookRecord {
  return { version: 1, runId, processedEventIds: [], receipts: [], invoices: {}, cardSetup: null };
}

type ObjectRefs = { objectId: string | null; customerId: string | null };

function refsOf(event: VerifiedEventLike): ObjectRefs {
  const object = (event.data?.object ?? {}) as { id?: unknown; customer?: unknown; object?: unknown };
  const objectId = typeof object.id === "string" ? object.id : null;
  const customerId =
    typeof object.customer === "string"
      ? object.customer
      : typeof (object.customer as { id?: unknown } | null)?.id === "string"
        ? ((object.customer as { id: string }).id)
        : null;
  return { objectId, customerId };
}

export type RunRefs = { runId: string; customerId?: string; testClockId?: string };

/**
 * Which gate run an event belongs to, by its customer or (for test clock
 * events) the clock id. Null means it is not ours: the shared account sends
 * other teams' events too, and those are ignored without being stored.
 */
export function matchRun(event: VerifiedEventLike, runs: readonly RunRefs[]): string | null {
  if (event.livemode) return null;
  const { objectId, customerId } = refsOf(event);
  for (const run of runs) {
    if (customerId && run.customerId === customerId) return run.runId;
    if (event.type.startsWith("test_helpers.test_clock.") && objectId && run.testClockId === objectId) return run.runId;
  }
  return null;
}

const RANK: Record<LocalInvoiceStatus, number> = { CREATED: 0, FINALIZED: 1, FAILED: 2, PAID: 3 };

function nextInvoiceStatus(current: LocalInvoiceStatus | undefined, incoming: LocalInvoiceStatus): LocalInvoiceStatus {
  if (!current) return incoming;
  if (current === "PAID") return "PAID";
  // FAILED -> PAID is allowed (a retry or another card succeeded).
  if (incoming === "PAID") return "PAID";
  // Never move backwards (e.g. a late invoice.finalized after a failure).
  return RANK[incoming] > RANK[current] ? incoming : current;
}

function invoiceStatusFor(type: string): LocalInvoiceStatus | null {
  switch (type) {
    case "invoice.created":
      return "CREATED";
    case "invoice.finalized":
      return "FINALIZED";
    case "invoice.paid":
      return "PAID";
    case "invoice.payment_failed":
      return "FAILED";
    default:
      return null;
  }
}

/** Applies a verified event to the run's record. Returns a new record. */
export function applyVerifiedEvent(
  record: GateWebhookRecord,
  event: VerifiedEventLike,
  via: DeliveryVia,
  receivedAt: Date,
): { record: GateWebhookRecord; outcome: WebhookReceipt["outcome"] } {
  const next: GateWebhookRecord = structuredClone(record);
  const { objectId } = refsOf(event);
  const receipt = (outcome: WebhookReceipt["outcome"]): WebhookReceipt => ({
    eventId: event.id,
    type: event.type,
    via,
    receivedAt: receivedAt.toISOString(),
    objectId,
    outcome,
  });

  if (next.processedEventIds.includes(event.id)) {
    next.receipts.push(receipt("duplicate"));
    return { record: next, outcome: "duplicate" };
  }
  if (!GATE_EVENT_TYPES.has(event.type)) {
    next.receipts.push(receipt("ignored-type"));
    return { record: next, outcome: "ignored-type" };
  }

  next.processedEventIds.push(event.id);
  const invoiceStatus = invoiceStatusFor(event.type);
  if (invoiceStatus && objectId) {
    const current = next.invoices[objectId];
    const status = nextInvoiceStatus(current?.status, invoiceStatus);
    if (!current || status !== current.status) {
      next.invoices[objectId] = { status, byEventId: event.id, updatedAt: receivedAt.toISOString() };
    }
  }
  if (event.type === "checkout.session.completed" && objectId && !next.cardSetup) {
    next.cardSetup = { checkoutSessionId: objectId, byEventId: event.id };
  }
  next.receipts.push(receipt("applied"));
  return { record: next, outcome: "applied" };
}

export function isWebhookRecord(value: unknown, runId: string): value is GateWebhookRecord {
  const v = value as Partial<GateWebhookRecord> | null;
  return (
    typeof v === "object" &&
    v !== null &&
    v.version === 1 &&
    v.runId === runId &&
    Array.isArray(v.processedEventIds) &&
    Array.isArray(v.receipts) &&
    typeof v.invoices === "object"
  );
}
