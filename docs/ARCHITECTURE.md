# Architecture (draft, agree both before coding)

## Flow
agreement > AI extraction > human approval > log upload > rating > outbox > meter events
> invoice > webhook > status

## Shipment status
draft > approved > rated > metered > invoiced > paid | failed
(Approval creates the shipment directly as approved; draft is not used.)

## Data model
Source of truth: prisma/schema.prisma. Money is Int cents plus a currency String. Timestamps are UTC DateTime.
Every id is a String uuid. Every model has createdAt. Enum values are uppercase in the schema (DRAFT, not draft).

### Enums
- ShipmentStatus: DRAFT, APPROVED, RATED, METERED, INVOICED, PAID, FAILED
- RatedResult: FULL, REDUCED, REVIEW
- MeterKind: FULL, REDUCED
- AgreementStatus: DRAFT, APPROVED

### Agreement
- id String, currency String?, fullRateCents Int?, reducedRateCents Int?
- shockLimitG Float?, tiltCounts Boolean? (null while DRAFT if unclear; always set once APPROVED), clauses Json (quoted clause per term), sourceText String
- status AgreementStatus (default DRAFT), approvedAt DateTime?
- createdAt DateTime, updatedAt DateTime
- Relations: shipments Shipment[]

### Customer
- id String, name String, stripeCustomerId String? (unique)
- createdAt DateTime, updatedAt DateTime
- Relations: shipments Shipment[]
- Unique stripeCustomerId. Why: one Stripe customer maps to one local customer. Null is allowed until the Stripe customer exists.

### Shipment
- id String, agreementId String, customerId String
- status ShipmentStatus (default DRAFT)
- createdAt DateTime, updatedAt DateTime
- Relations: agreement Agreement, customer Customer, readings Reading[], ratedLines RatedLine[], invoice Invoice?
- Indexes: agreementId, customerId

### Reading (append only, no updatedAt)
- id String, shipmentId String, cartonId String, recordedAt DateTime
- shockG Float, tilted Boolean
- createdAt DateTime
- Relations: shipment Shipment
- Unique (shipmentId, cartonId, recordedAt). Why: a backstop so a reading cannot be duplicated; a second upload is already rejected by the shipment status check (APPROVED to RATED). It also serves as the shipmentId index.

### RatedLine
- id String (this id is the Stripe meter event identifier)
- shipmentId String, cartonId String, result RatedResult, reason String
- createdAt DateTime
- Relations: shipment Shipment, outbox Outbox?
- Unique (shipmentId, cartonId). Why: a carton is rated once per shipment, so it cannot be billed twice. It also serves as the shipmentId index.

### Outbox
- id String, ratedLineId String (unique), meter MeterKind
- quantity Int (default 1), sentAt DateTime?, error String?
- createdAt DateTime, updatedAt DateTime
- Relations: ratedLine RatedLine
- Unique ratedLineId. Why: one outbox row per rated line, so sending twice does not double the count.

### Invoice
- id String, shipmentId String (unique), stripeInvoiceId String (unique)
- status String (Stripe's invoice status), totalCents Int, currency String, hostedUrl String?
- createdAt DateTime, updatedAt DateTime
- Relations: shipment Shipment
- Unique shipmentId. Why: one invoice per shipment in the MVP.
- Unique stripeInvoiceId. Why: one local invoice per Stripe invoice, and webhook updates look it up by this id.

### ProcessedEvent
- id String, stripeEventId String (unique)
- createdAt DateTime
- Unique stripeEventId. Why: each webhook event id is stored once, so duplicate deliveries are skipped.

## API
- POST /api/contracts
- GET  /api/contracts/:id
- POST /api/contracts/:id/approve
- POST /api/shipments/:id/evidence
- GET  /api/shipments/:id
- POST /api/billing/checkout
- POST /api/shipments/:id/send-usage
- POST /api/webhooks/stripe

## UI
Proposed, not built yet. Detail: docs/LLD-ui.md.
- Pages: / (upload agreement, FR1), /agreements/[id] (review and approve, FR1 and FR2),
  /shipments/[id] (evidence, results and Billing, FR3 and FR4; FR5 to FR8 inside BillingPanel).
- Shell: app/layout.tsx renders components/app-shell.tsx for every page: paper background over the full viewport,
  a slim top bar with "ArriveWhole" and the Simulated data badge, and one centred container (full width up to max-w-[96rem], padding px-4, sm:px-6, lg:px-10).
  Each page renders components/step-indicator.tsx (1 Agreement, 2 Approve, 3 Evidence, 4 Results, 5 Billing) under the top bar.
- Data: page.tsx files are thin server components. Client components call the API routes above with fetch.
  No page or component calls a service or the database, and none holds business rules.
- Results show per-carton rates and an expected subtotal for display only (helpers in lib/, where Vitest runs).
  The invoice amount comes from Stripe and is shown only in BillingPanel.
- /shipments/[id] also calls GET /api/contracts/:id to show the reduced rate, shock limit and tilt clauses once
  ("Rules applied") above the carton table, because the per-carton reason does not contain a clause. No API change.
- Billing slot: app/shipments/[id]/page.tsx (Abhijit) mounts <BillingPanel shipmentId={id} /> (Garvit) under a "Billing"
  heading. BillingPanel takes only shipmentId and calls its own routes.
- Access: in deployed environments proxy.ts (and requireAccess, called first in the five agreement and evidence routes) can answer 401, 403 or 503 with
  JSON { error, code } for any page or API route except GET /api/health, POST /api/webhooks/stripe and
  GET or HEAD /favicon.ico. Client fetch calls show "Access problem" only for the codes AUTH_REQUIRED, ORIGIN_REJECTED
  and AUTH_NOT_CONFIGURED. Local development stays open.

## Handoff
Abhijit's code writes Outbox rows. Garvit's code reads unsent rows and sends them to Stripe.
