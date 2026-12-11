# Stripe gate report (FR5 to FR8): isolated sandbox evidence

Every result below comes from real Stripe sandbox responses, read back by the gate scripts or by read-only checks, or from webhook
deliveries that the local receiver verified. Nothing was simulated, mocked or marked paid by hand. The procedure is in
`docs/stripe-gate-runbook.md`.

Stripe object ids are shortened to their type prefix and last four characters (for example `in_…UDDz`), because full sandbox
ids contain account-specific parts. The full ids are kept in the private, git-ignored gate state (`.stripe-gate/`) for anyone
verifying the results against the sandbox. That directory is sensitive: it also holds captured raw webhook payloads and their
`Stripe-Signature` headers, and it is never committed or shared.

## Disclosure: pre-event development

- All work in this report was done on **10 and 11 December 2026 (IST)**, before the 12 December event.
- It covers the agreed preparation: sandbox setup and a feasibility gate.
- It was run by Garvit (FR5 to FR8 owner) with an AI coding assistant, one approved step at a time (G1 to G5).
- The team is responsible for confirming that this preparation fits the organisers' pre-event rules.
- None of the FR5 to FR8 application routes, database changes or UI exist yet.

## Isolated gate vs application integration

| | Isolated gate (this report) | Application integration (not built yet) |
|---|---|---|
| Data | Synthetic agreement and shipment held in the scripts. Run state is in git-ignored `.stripe-gate/` files. | Prisma: Agreement, Shipment, RatedLine, Outbox, Invoice, ProcessedEvent |
| Meter identifier | A random UUID per carton, standing in for `RatedLine.id` | `RatedLine.id` |
| Webhooks | Local receiver script on 127.0.0.1:4243, fed by `stripe listen` | `POST /api/webhooks/stripe` route (Next.js) |
| Status | Local per-invoice state in the receiver's record | `Shipment.status` and `Invoice.status` |

The gate proves what Stripe does. It does **not** prove the application's concurrency control, stale-retry protection, durable
billing state or invoice recovery. Those remain open design decisions for review with Abhijit.

## Stripe configuration

- **Account:** one assigned sandbox. The `.env` key and the Stripe CLI login were confirmed to be the same account (compared
  without printing either id).
- **Before G3:** the sandbox had no meters, products, prices, test clocks or customers.
- **SDK:** `stripe` 23.2.0, pinned exactly, using API version `2026-11-18.endive`.
- **CLI:** Stripe CLI 1.56.2 (official `@stripe/cli` package).

Six objects were created in G3, with `livemode=false` on all of them:

| Object | Id | Configuration (read back) |
|---|---|---|
| Meter FULL | `mtr_test_…NV5E` | event `arrivewhole_full_carton`, display `arrivewhole-full-cartons`, sum, customer by `stripe_customer_id`, value key `value`, active |
| Meter REDUCED | `mtr_test_…NKPY` | event `arrivewhole_reduced_carton`, display `arrivewhole-reduced-cartons`, same settings |
| Product FULL | `arrivewhole_carton_full` | name `arrivewhole-carton-full`, metadata `app=arrivewhole` |
| Product REDUCED | `arrivewhole_carton_reduced` | name `arrivewhole-carton-reduced`, metadata `app=arrivewhole` |
| Price FULL | `price_…s19i` | 400 USD cents, per unit, monthly, metered on the FULL meter, lookup `arrivewhole_carton_full_usd_400_v1` |
| Price REDUCED | `price_…pMFl` | 250 USD cents, per unit, monthly, metered on the REDUCED meter, lookup `arrivewhole_carton_reduced_usd_250_v1` |

The setup script re-run in check mode reported all six as `ok`. Account totals after G3 were exactly 2 meters, 2 products and
2 prices.

## Scenario (both runs)

The synthetic shipment has 8 cartons: 5 FULL, 2 REDUCED and 1 REVIEW (`GATE-C08`). The REVIEW carton sent no meter event.

The synthetic agreement is USD with a full rate of 400 and a reduced rate of 250 cents. It is checked against the fixed sandbox
prices and fails closed on any difference. Expected subtotal and total: **2500 USD cents**.

Each meter event's timestamp was the subscription period start + 1 second. No reading or shipment time was used. The timestamp was
inside Stripe's window measured against both real time and test-clock time.

## Results

| | `success-1` (card 4242 4242 4242 4242) | `decline-1` (card 4000 0000 0000 0341) |
|---|---|---|
| Test clock | `clock_…BVkO` | `clock_…nOht` |
| Customer (synthetic) | `cus_…uTAq` | `cus_…SrQp` |
| Card setup | Hosted Checkout, setup mode. SetupIntent `seti_…LF4w` succeeded. `pm_…8n2A` set as the invoice default and read back from Stripe. | SetupIntent `seti_…wYKw` succeeded. `pm_…41z6` set as the invoice default and read back. |
| Subscription | `sub_…XUtN`, `billing_mode=flexible`, both prices | `sub_…i6HD`, same |
| Invoices at subscription creation | 0 (no $0 invoice) | 0 |
| Meter events accepted | FULL 5, REDUCED 2 | FULL 5, REDUCED 2 |
| Stripe meter totals | **FULL 5, REDUCED 2** (MATCH) | **FULL 5, REDUCED 2** (MATCH) |
| Aggregation latency | Totals matched at the first poll, about 71 s after the last send | About 68 s |
| Invoice at period close | `in_…UDDz`, draft, `subscription_cycle`, the only invoice | `in_…EPCu`, draft, `subscription_cycle`, the only invoice |
| Draft lines, checked before collection | FULL price: qty 5, 2000 cents. REDUCED price: qty 2, 500 cents. Subtotal 2500, total 2500, USD, no other lines. | Identical |
| Collection | Automatic, triggered by advancing the clock about 5 minutes past `automatically_finalizes_at` | Same |
| Outcome observed through Stripe API reads (diagnostic only; not used to set local state) | **paid**: `amount_paid` 2500, `amount_remaining` 0, attempt_count 1. One invoice payment, paid/2500. **Exactly one charge: succeeded, 2500 captured.** | **open**: `amount_paid` 0, `amount_remaining` 2500, attempt_count 1. Invoice payment still open. **One charge: failed, `card_declined`, 0 captured. No successful charge.** |
| Lines re-checked after finalization | ok | ok |
| Verified webhooks (signed, via `stripe listen`) | `checkout.session.completed`, `invoice.created`, `invoice.finalized`, `invoice.paid` (`evt_…xc1Y`), 2 × `test_helpers.test_clock.ready` | `checkout.session.completed`, `invoice.created`, `invoice.finalized`, `invoice.payment_failed` (`evt_…Cg5U`), 2 × `test_helpers.test_clock.ready` |
| Local state | **PAID**, set only by `evt_…xc1Y` | **FAILED**, set only by `evt_…Cg5U` |

### Duplicate and invalid meter events (success-1)

- **Duplicates:** all 7 accepted events were resent with the same identifier and timestamp but new idempotency keys, so Stripe
  had to apply its identifier rule rather than return a cached response. **All 7 were rejected with HTTP 400.** The script
  recorded the status but not Stripe's error code.
- **Totals afterwards:** re-checked and still **FULL 5, REDUCED 2**.
- **Invalid event:** an event for a non-existent customer was rejected with **404 `resource_missing`**. It cannot count toward the
  run's customer.

### Failed payment does not lead to a second invoice (decline-1)

- After the decline, the customer still has **exactly one invoice**, which is open, and no successful charge.
- The direct-invoice guard (`checkDirectInvoiceAllowed`) was evaluated against live Stripe data and **blocked** the fallback. Its
  blockers:
  - the fallback is not approved
  - the invoice is open and collectible ("a failed payment is retried on this invoice, never replaced by a second one")
  - an invoice payment is still processing
  - the subscription is `past_due`
- No direct invoice was created. No code for one exists.
- Stripe scheduled its next automatic retry (`next_payment_attempt` = 1799769320, in test-clock time). The clock was **not**
  advanced to it, so no retry happened.

### Webhook replay and forged-delivery checks (success-1)

- **Local replay:** the captured, verified `invoice.paid` delivery was re-posted to the local receiver 24 s after capture, with its
  original signature. The receiver answered 200 and recorded it as a **duplicate**, and the local state did not change. **This was
  a local replay, not a Stripe redelivery.** `stripe events resend` needs a registered webhook endpoint and was not used.
- **Forged delivery:** the same delivery with a changed body was **rejected with 400** (signature verification failed), and
  nothing was recorded.
- **Unsigned request:** a POST without a signature was rejected with 400 during preflight.
- **Tolerance:** signature verification uses the SDK's default 300 s tolerance. Replay does not relax it.

## Final state

| | `success-1` | `decline-1` |
|---|---|---|
| Invoice | paid, 2500 | open, 2500 remaining |
| Subscription | active | past_due |
| Test clock | frozen, ready (not advanced after payment) | frozen, ready (not advanced to the retry date) |

No objects were deleted, deactivated or updated beyond the gate steps. Stripe removes test clocks, together with their customers
and subscriptions, about 30 days after creation.

## Security safeguards

- **Sandbox only.** The adapter refuses any key except `sk_test_` or `rk_test_`. A live-shaped key was refused before any request
  was made.
- **Account check.** Before writes, the `.env` key and the CLI were confirmed to target the same account. Identifiers were compared
  without being printed.
- **One Stripe adapter.** `lib/stripe.ts` is the only file that imports `stripe`.
- **Stable keys and recovery.** Every create has an idempotency key and is preceded by a lookup. Uncertain outcomes are recovered
  by lookup, and a key is reused only within 23 hours. Retries are bounded. No resource needed recovery in G3 to G5.
- **One command per run.** Per-run exclusive locks. State is written atomically (temp file, fsync, rename).
- **Webhooks:**
  - Verified against the raw body.
  - The receiver binds to loopback only.
  - Events from other customers and clocks are dropped without being logged.
  - Event ids are de-duplicated.
  - PAID is never downgraded.
- **Secrets and sensitive data:**
  - Keys and signing secrets were never printed. The signing secret was compared with the CLI's through a pipe.
  - Card numbers were typed only into Stripe's hosted Checkout by a person.
  - Webhook payloads, signature headers, full object ids and run state stay in git-ignored `.stripe-gate/` and are treated
    as sensitive. They were not inspected, printed or uploaded for this report revision.
- **Fallback.** The direct-invoice fallback is disabled, and the guard blocks it on any non-void invoice.

## Review corrections after the gate (PR #1, 11 December 2026)

These changed code and wording only. No Stripe call was made for them and no result above changed.

- `classifyStripeError` now reports HTTP 429 as `UNCERTAIN` (it was `RETRY_LATER`). The gate's callers already treated it as
  not definite, so recovery is unchanged: lookup first, same idempotency key, bounded attempts, no automatic retry. No 429 was
  seen in G2 to G5.
- `assessCollection` returns `authoritative: false` and is documented as an observation. In both runs the local state was set
  only by the verified webhook, as shown above.
- `scripts/gate/isolation.test.ts` checks that application code never imports gate tooling, the local replay command, or
  `assessCollection`.
- The `.gitignore` comment for `.stripe-gate/` now says it holds sensitive data.

## Known limitations

- **Duplicate meter events:** protection relies on Stripe's identifier uniqueness window, documented as at least 24 hours. A
  resend after that window is not proven safe. The application needs its own guard: `Outbox.sentAt`, reconciliation against meter
  totals, and stale-retry handling.
- **Aggregation latency:** measured once per run, at about 70 s. It is not a guarantee.
- **Meter timestamp reference:** whether Stripe checks meter timestamps against real time or test-clock time remains unknown. Both
  were within range.
- **Stripe redeliveries:** not tested. The webhooks were forwarded by the Stripe CLI, not delivered to a registered endpoint.
- **Payment retries:** the decline run did not exercise Stripe's automatic retry or recovery through the hosted invoice page.
- **Webhooks before card setup:** the receiver only records events for customers already in a run's state.
- **Test clocks:** they run in simulated time. In production, the invoice is created at the real period end.
- **Shared account:** the sandbox was empty, so no conflicts with other teams' objects were exercised.
- **Pricing:** fixed sandbox prices at 400 and 250 cents only. Contract-specific prices are a possible later enhancement.
