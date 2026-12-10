# Architecture (draft, agree both before coding)

## Flow
agreement > AI extraction > human approval > log upload > rating > outbox > meter events
> invoice > webhook > status

## Shipment status
draft > approved > rated > metered > invoiced > paid | failed

## Data model (first draft)
- Agreement: id, currency, fullRateCents, reducedRateCents, shockLimitG, tiltCounts, clauses, approvedAt
- Shipment: id, agreementId, customerId, status
- Reading: id, shipmentId, cartonId, recordedAt, shockG, tilted   (append only)
- RatedLine: id, shipmentId, cartonId, result (full | reduced | review), reason
- Outbox: id, ratedLineId (unique), meter, quantity, sentAt, error
- Customer: id, name, stripeCustomerId
- Invoice: id, shipmentId, stripeInvoiceId (unique), status, totalCents, hostedUrl
- ProcessedEvent: stripeEventId (unique)

## API
- POST /api/contracts
- POST /api/contracts/:id/approve
- POST /api/shipments/:id/evidence
- GET  /api/shipments/:id
- POST /api/billing/checkout
- POST /api/shipments/:id/send-usage
- POST /api/webhooks/stripe

## Handoff
Abhijit's code writes Outbox rows. Garvit's code reads unsent rows and sends them to Stripe.
