# Billing PostgreSQL integration tests

These tests run the real Prisma stores and the real billing and invoices services against PostgreSQL, with an
**injected fake Stripe adapter**. They verify the database behaviour that unit tests with in-memory fakes cannot:
conditional claims, compare-and-set writes, snapshot-bound adoption, unique indexes, transaction atomicity and
rollback, duplicate events and concurrent payment events.

They are **not** part of `npm test` and are authorized only against the garvit-dev Neon development branch.

## Safety

`integration/guard.ts` runs before any test module (and so before `lib/db`) is imported, and refuses unless:

- `ARRIVEWHOLE_INTEGRATION=garvit-dev` is set (explicit opt-in);
- `VERCEL`, `VERCEL_ENV` and `APP_DEPLOYED` are unset and `NODE_ENV` is not `production`;
- `DATABASE_URL` and `DATABASE_URL_UNPOOLED` come from `.env` (an inherited value that differs is refused), both use the
  compute endpoint given in `INTEGRATION_EXPECTED_ENDPOINT` at run time, `DATABASE_URL` through the pooler and
  `DATABASE_URL_UNPOOLED` direct, on the same database.

It removes `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `OPENAI_API_KEY` from the process, loads nothing else from
`.env`, and makes `fetch` throw for any host other than Neon. The test file replaces `lib/stripe` and `lib/openai` with
modules that throw on any call and record it; the run asserts that only the deliberate probe reached them.

The endpoint id is supplied when the tests are run and is never committed. The guard prints no URL, host or credential.

Never use this harness with production, `prisma migrate reset`, `prisma db push` or a schema change. Check
`npx prisma migrate status` before and after a run.

## Running

```bash
ARRIVEWHOLE_INTEGRATION=garvit-dev INTEGRATION_EXPECTED_ENDPOINT=<garvit-dev compute endpoint id> \
  npx vitest run --config vitest.integration.config.mts
```

## Fixtures

Each run has a random `runId` and creates exactly 16 fixture shipments (the test fails if it would create more). Every
fixture is identifiable as integration-test data:

- customers `arrivewhole-int-<runId>-<n>`; agreements and rated lines with "SIMULATED integration fixture <runId>";
  carton ids `SIM-INT-<runId prefix>_<n>-<i>`;
- fake Stripe ids `cus_int_…`, `clock_int_…`, `sub_int_…`, `in_int_…`, `price_int_…`, `mtr_int_…`, events `evt_int_…`.

Each shipment has 8 rated lines (5 FULL, 2 REDUCED, 1 REVIEW) and 7 Outbox rows; scenarios never share rows. Times that
matter for claims are set relative to the database clock. **Nothing is deleted**; cleanup needs separate approval.
Fixture shipments must not be reused for the sandbox demonstration, and any PAID or FAILED state they reach is
simulated test state, never payment evidence.

## Scenarios

| Group | What is verified against PostgreSQL |
|---|---|
| 0 | The real Stripe adapter throws immediately and is recorded. |
| 1 | First claim (firstAttemptAt = updatedAt, meterTimestamp, UTC); immediate reclaim refused; 10 concurrent claims have exactly one owner; send-usage end to end (7 events, METERED). |
| 2 | Expired claim taken over (firstAttemptAt kept); the stale owner can neither record SENT nor overwrite the newer result; stale (23 h), REJECTED, SENT and actively claimed rows are never claimed; a re-claim keeps firstAttemptAt and never overwrites meterTimestamp. |
| 3 | Compare-and-set for clock, customer, subscription and period (SET / SAME / DIFFERENT); concurrent subscription writes have one winner; the unique index refuses the same subscription on another shipment; RATED -> METERED once. |
| 4 | Adoption only in the snapshot state; an outdated snapshot cannot adopt a row claimed and failed again, even with the identical error text; reconcile-usage RESOLVED end to end; overcount writes nothing. |
| 5 | Two concurrent identical Invoice inserts store one row; a different invoice for the same shipment returns the stored one; close-period end to end creates one reconciled row and INVOICED. |
| 6 | Rollback: an Invoice insert whose status move fails leaves no row; a payment-event transaction failing after its ProcessedEvent insert leaves no ProcessedEvent, and the same event id then records. |
| 7 | Checkout completions: a concurrent first-time race sets paymentMethodSavedAt once; sequential and concurrent duplicates change nothing. |
| 8 | Concurrent paid + failed (+ duplicate paid) end PAID on both Shipment and Invoice; FAILED -> PAID for the same invoice; a failure applied after PAID changes nothing. |

## Evidence

Run logs and before/after database fingerprints are kept locally and are not committed. They contain no connection
strings or credentials.
