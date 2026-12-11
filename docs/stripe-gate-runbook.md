# Stripe gate runbook (FR5 to FR8)

Status: procedure only. **Nothing in this file is a result.** The sandbox runs (G2 to G5) are recorded in
`docs/stripe-gate-report.md`.

## Purpose

Prove in the assigned Stripe sandbox, before building billing into the app, that:

- Real meter events for 5 FULL and 2 REDUCED cartons are accepted. The REVIEW carton sends no event.
- Stripe's aggregated meter totals equal the accepted events, and a duplicate send does not raise them.
- Closing the billing period with a test clock produces one invoice with lines of $20.00 (5 x $4.00) and $5.00 (2 x $2.50), a $25.00 subtotal, in USD.
- Stripe's own automatic collection charges the saved test card, and this is read back from Stripe (invoice, invoice payment, charge).
- A verified webhook updates local state, and a repeated delivery is not applied twice.
- The decline card (4000 0000 0000 0341) attaches, the same $25.00 invoice fails to collect, and nothing is charged.

The gate is isolated. It uses no database, no app routes and no agreements/evidence code. The application design is out of
scope here, and so are its open decisions (concurrency control, stale-retry protection, durable billing state, invoice recovery).
Those are reviewed separately with Abhijit.

## Files

| File | Role |
|---|---|
| `lib/stripe.ts` | The only file that imports `stripe`. Refuses any key except `sk_test_` or `rk_test_`. |
| `lib/stripe-safety.ts` | Key and secret checks, redaction, and error classification. Pure. |
| `modules/billing/demo-pricing.ts` | Fixed USD prices (400 and 250 cents). Fails closed on any other agreement, meter or price. |
| `modules/billing/meter-events.ts` | Meter event building, and a billing-event timestamp that never comes from a reading time. |
| `modules/billing/reconcile.ts` | Usage, invoice-line and payment-collection checks. Pure. `assessCollection` is an observation of Stripe API reads, marked `authoritative: false`; it never sets a status. |
| `modules/billing/fallback-guard.ts` | Blocks any direct invoice (see the fallback section). Pure. Nothing calls it to create an invoice. |
| `scripts/stripe-setup.ts` | Checks, or with `--apply` creates, the 2 meters, 2 products and 2 prices. |
| `scripts/stripe-gate.ts` | The gate steps. |
| `scripts/stripe-gate-webhook.ts` | Local receiver: binds to 127.0.0.1 and verifies signatures against the raw body. |
| `scripts/gate/*.ts` | State store (atomic writes, per-run lock), create-step recovery rules, webhook de-duplication, and static tests that keep gate tooling out of the application. |
| `.stripe-gate/` (git-ignored) | **Sensitive.** Run state with full Stripe object references, verified webhook receipts, and captured raw webhook payloads with their `Stripe-Signature` headers. Never commit, print, paste, upload or share it. |

Gate tooling is not part of the application. Nothing under `app/`, `components/`, `lib/` or `modules/` imports `scripts/`, and
`scripts/gate/isolation.test.ts` fails if that changes.

## Stripe objects and naming

All objects live in the shared sandbox. The scripts only create objects and look them up. They never update, deactivate or delete
anything they didn't create, and nothing is deleted at all.

| Object | Name / key | Lookup |
|---|---|---|
| Meter FULL | event `arrivewhole_full_carton`, display `arrivewhole-full-cartons`, SUM | by event_name |
| Meter REDUCED | event `arrivewhole_reduced_carton`, display `arrivewhole-reduced-cartons`, SUM | by event_name |
| Product | id `arrivewhole_carton_full` / `arrivewhole_carton_reduced`, metadata `app=arrivewhole` | by id |
| Price | lookup key `arrivewhole_carton_full_usd_400_v1` / `arrivewhole_carton_reduced_usd_250_v1`, monthly, metered | by lookup key |
| Test clock | `arrivewhole-gate-<run>` | by name |
| Customer | `arrivewhole-gate-buyer-<run>`, metadata `app=arrivewhole, gate_run=<run>, synthetic=true` | by clock and metadata |
| Subscription | metadata `gate_run=<run>`, `billing_mode=flexible` | by customer and metadata |

## Prerequisites (human)

1. Install the Stripe CLI: `winget install --id Stripe.StripeCli`. Then `stripe login` and choose the assigned sandbox.
2. Put a sandbox key in `.env` as `STRIPE_SECRET_KEY` (sk_test_ or rk_test_). Never paste it into chat.
3. A restricted key needs write access to: Billing meters and meter events, Products, Prices, Customers, Checkout Sessions,
   Subscriptions and Test clocks. It needs read access to: SetupIntents, Invoices, Invoice payments and Charges.

## Procedure

Each step needs its own approval: G2 = setup check, G3 = setup apply, G4 = success run, G5 = decline run and report.

```powershell
node --env-file=.env scripts/stripe-setup.ts            # G2: read-only check
node --env-file=.env scripts/stripe-setup.ts --apply    # G3: creates only what is missing
```

Webhooks need two terminals. After `stripe listen` starts, copy the `whsec_` value it prints into `.env` as
`STRIPE_WEBHOOK_SECRET` yourself, then start the receiver.

```powershell
stripe listen --forward-to 127.0.0.1:4243/webhook --events checkout.session.completed,invoice.created,invoice.finalized,invoice.paid,invoice.payment_failed,test_helpers.test_clock.ready
```
```powershell
node --env-file=.env scripts/stripe-gate-webhook.ts
```

Success run (G4). Replace `success-1` with any new run id.

```powershell
node --env-file=.env scripts/stripe-gate.ts start --run success-1 --scenario success
node --env-file=.env scripts/stripe-gate.ts checkout --run success-1        # a human enters 4242 4242 4242 4242 in the browser
node --env-file=.env scripts/stripe-gate.ts confirm-card --run success-1
node --env-file=.env scripts/stripe-gate.ts subscribe --run success-1
node --env-file=.env scripts/stripe-gate.ts send-usage --run success-1
node --env-file=.env scripts/stripe-gate.ts check-usage --run success-1 --wait 600
node --env-file=.env scripts/stripe-gate.ts send-usage --run success-1 --resend-duplicates --invalid-probe
node --env-file=.env scripts/stripe-gate.ts check-usage --run success-1 --wait 300
node --env-file=.env scripts/stripe-gate.ts close --run success-1
node --env-file=.env scripts/stripe-gate.ts collect --run success-1
node --env-file=.env scripts/stripe-gate.ts webhooks --run success-1
node --env-file=.env scripts/stripe-gate.ts replay-local --run success-1 --event <evt_id of invoice.paid>
node --env-file=.env scripts/stripe-gate.ts replay-local --run success-1 --event <same evt_id> --tamper
```

The decline run (G5) uses the same commands with `--run decline-1 --scenario decline` and card 4000 0000 0000 0341. It is the
same $25.00 scenario. The expected outcome is FAILED: the invoice stays open, `amount_paid` is 0, and there is no successful charge.

## What each check proves, and what it does not

| Check | Evidence | Limits |
|---|---|---|
| Usage accepted | Stripe's response to each meter event, stored per identifier | Aggregation is asynchronous; see the next row |
| Usage totals | `check-usage`: meter event summaries for this customer = accepted events | Records how long Stripe took to catch up |
| Duplicate send | `--resend-duplicates`: same identifier and timestamp, new idempotency key; totals must not change | Holds only inside Stripe's identifier window (documented as at least 24 hours) |
| Invalid event | `--invalid-probe`: event for a non-existent customer; Stripe's response is recorded | Its error may only be reported asynchronously |
| Invoice lines | `close`: draft lines and subtotal reconciled before anything is charged | The test clock is not advanced again if they don't match |
| Payment | `collect`: invoice status, invoice payments and the customer's charges, all read back from Stripe | An observation for cross-checking only (`assessCollection`). It never sets local state: PAID or FAILED comes only from a verified webhook. Never inferred from the redirect or the clock |
| Verified webhook | The receiver verifies the signature on the raw body, then records local state per invoice | Only events forwarded by `stripe listen` |
| Duplicate delivery | `replay-local` re-POSTs a captured, already-applied delivery to the local gate receiver on 127.0.0.1; expected outcome `duplicate`, no state change | **This is a local replay, not a Stripe redelivery.** It is gate tooling only and is never imported or run by the application. `stripe events resend` needs a registered webhook endpoint id and is not used. Run it within 5 minutes of capture, or the signature tolerance rejects it as stale. |
| Forged delivery | `replay-local --tamper` changes the body; expected 400 and nothing recorded | |
| Shipment vs billing time | Meter timestamp = subscription period start + 1 s; no reading time is ever an input | Whether Stripe checks the timestamp against real time or clock time is undocumented; both checks are recorded |

## Safety rules built into the scripts

- **One command per run at a time.** A lock file is created exclusively. A second command fails immediately. Locks are never
  broken automatically; `unlock --confirm` removes one only if its process has exited.
- **Atomic state.** Writes go to a temp file, which is fsynced and then renamed. A corrupt state file stops the command and is
  never overwritten.
- **Stable identifiers.** Each create uses the key `arrivewhole-gate-<run>-<step>`. Meter event identifiers are UUIDs, saved
  before sending.
- **Uncertain outcomes** (timeout, 5xx, HTTP 429 rate limit, idempotency conflict) are recorded as `uncertain`. A 429 is not
  treated as "not processed": the SDK retries 429s itself, so an earlier attempt of the same call may have landed. Nothing retries
  automatically inside a command. On the next run the command looks the object up first. It resends with the same key only while that key is under 23 hours old. Otherwise it stops for a human. It
  never creates blindly.
- **Bounded retries.** The SDK makes at most 2 network retries per request. Each meter event gets at most 5 attempts. A rejected
  create gets at most 3 attempts.
- **Fail closed.** The agreement must be USD at 400 and 250. The live meters, products and prices must match the spec and carry
  `app=arrivewhole`. Overcounted usage, unexpected invoices, or lines that don't reconcile all stop the run.
- **Logs.** Logs never contain keys, signing secrets, card data or other teams' events. The receiver drops non-gate events
  without logging their type, id or payload.

## Direct-invoice fallback (plan C): disabled

No code creates a direct invoice. Enabling plan C needs separate written approval and new code that is reviewed first.
`modules/billing/fallback-guard.ts` defines when it could ever be considered. All of these must hold, checked live in Stripe:

- No invoice for the customer is draft, open, paid or uncollectible, or has an unknown status. Void is the only exception.
- No invoice payment is still processing.
- No subscription for the customer can still invoice; it must be canceled or incomplete_expired.
- The test clock is `ready`.
- There are no pending invoice items.
- Every lookup completed.

**A failed payment never justifies a second invoice.** The same open invoice is paid instead: in the gate, that would be
through the hosted invoice page with another test card, and only with approval.

If plan C were ever approved, it would be labelled "Direct invoice, not generated from meters", and the meter totals would still
be reported next to it.

## Cleanup and recovery

- **Nothing is deleted, deactivated or rotated.** Stripe removes test clocks on its own after 30 days, and their customers and
  subscriptions with them.
- **After a run,** the clock stays frozen, so no further periods are billed. The subscription is not cancelled: cancellation stops
  automatic collection on finalised invoices.
- **If a step fails,** read `status --run <id>` locally, then re-run the same command. It recovers by lookup. The `.stripe-gate`
  files stay on the operator's machine: don't paste them into chat, issues or PRs.
- **If an object can't be accounted for,** stop and check the Stripe Dashboard by hand before running anything else.
- **A setup object that exists but differs from the spec** stops the setup script. It is reported, never modified.

## Results

See `docs/stripe-gate-report.md`.
