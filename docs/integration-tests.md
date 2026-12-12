# Billing PostgreSQL integration tests

These tests run the real Prisma stores and the real billing and invoices services against PostgreSQL, with an
**injected fake Stripe adapter**. They verify the database behaviour that unit tests with in-memory fakes cannot:
conditional claims, compare-and-set writes, snapshot-bound adoption, unique indexes, transaction atomicity and
rollback, duplicate events and concurrent payment events.

They are **not** part of `npm test` and are authorized only against the garvit-dev Neon development branch. The guard's
own rules are unit-tested offline and those tests do run in `npm test`.

## Safety

`integration/guard.ts` runs before any test module (and so before `lib/db`) is imported. It gathers the inputs and applies
the decision made by `integration/guard-rules.ts`, which is pure (no Prisma, no database, no network) and has offline unit
tests in `integration/guard-rules.unit.test.ts`. Those unit tests run in `npm test`; the PostgreSQL tests never do.

The guard refuses unless all of this holds, checked in this order:

1. **Opt-in.** `ARRIVEWHOLE_INTEGRATION=garvit-dev` is set.
2. **Not a deployment.** `VERCEL`, `VERCEL_ENV` and `APP_DEPLOYED` are unset and `NODE_ENV` is not `production`.
3. **Pinned identity.** The local trust file exists and is valid (next section).
4. **Run-time confirmation.** `INTEGRATION_EXPECTED_ENDPOINT` equals the pinned endpoint id.
5. **Nothing inherited steers the connection.** No libpq-style variable (`PGHOST`, `PGOPTIONS`, `PGDATABASE`, ...) is set.
6. **Candidate URLs match the pin exactly.** `DATABASE_URL` and `DATABASE_URL_UNPOOLED` come from `.env`; an inherited
   value that differs is refused. For each one:
   - the scheme is `postgresql://`, with the default port and no fragment;
   - the hostname equals the pinned host, character for character (pooled for `DATABASE_URL`, direct for
     `DATABASE_URL_UNPOOLED`); a host that merely ends in a Neon domain is refused;
   - the database name equals the pinned one;
   - only these connection parameters are allowed: `sslmode` (required; `require`, `verify-ca` or `verify-full`),
     `channel_binding`, `connect_timeout`, `pool_timeout`, `connection_limit`, `pgbouncer`. Anything else is refused,
     including `options`, which can name another endpoint.

When it passes, the guard removes `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `OPENAI_API_KEY` from the process, loads
nothing else from `.env`, and replaces `fetch` with one that reaches only the two pinned hosts over https. The test file
replaces `lib/stripe` and `lib/openai` with modules that throw on any call and record it; the run asserts that only the
deliberate probe reached them. The guard prints no URL, host, endpoint id or credential, and its refusal reasons name
variables and rules only.

Never use this harness with production, `prisma migrate reset`, `prisma db push` or a schema change. Check
`npx prisma migrate status` before and after a run.

## Trust anchor: the pinned garvit-dev identity

**The problem it solves.** Before this change the only identity the guard knew was `INTEGRATION_EXPECTED_ENDPOINT`, which
the operator types at run time. If both database URLs and that variable pointed at the same wrong endpoint (production,
for example), the guard accepted them, because they agreed with each other.

**The approach.** The garvit-dev identity now lives in a separate local file, `.integration-trust.json`, in the repository
root. It is git-ignored and is written **by a person, once, from the Neon Dashboard**. The candidate URLs and the run-time
argument must match it; agreeing with each other is no longer enough.

```json
{
  "branch": "garvit-dev",
  "endpointId": "<compute endpoint id of the garvit-dev branch>",
  "pooledHost": "<endpoint id>-pooler.<region domain>.neon.tech",
  "directHost": "<endpoint id>.<region domain>.neon.tech",
  "database": "<database name>",
  "verifiedOn": "<YYYY-MM-DD, the day these were confirmed in the Dashboard>"
}
```

Rules for the file:

- **Source.** Copy every value from the Neon Dashboard: project, branch `garvit-dev`, its compute endpoint, the pooled and
  direct connection details. Do not copy them from `.env`.
- **Never generated.** No code in this repository creates, fills or rewrites this file, and nothing derives it from
  `DATABASE_URL`, `DATABASE_URL_UNPOOLED` or `INTEGRATION_EXPECTED_ENDPOINT`. Do not add a script that does. The guard
  only reads it, from this fixed path; no variable can point it elsewhere.
- **Never committed.** It holds a real endpoint identifier. `.gitignore` lists it, and a unit test checks that.
- **Self-consistent.** The two hosts must be the pooled and direct hosts of `endpointId`, in one Neon domain. Unknown
  fields are refused. The template above cannot pass as it is.
- **Changing it** (a new compute endpoint, for example) is a manual step: verify in the Dashboard again and update
  `verifiedOn`.

**What it does and does not establish.**

| Claim | Status |
|---|---|
| The URLs the tests use are exactly the hosts and database a person pinned earlier | Enforced, offline |
| A wrong endpoint is refused even when every run-time input agrees on it | Enforced; mandatory regression test |
| The pinned endpoint really is the garvit-dev branch | **Not checked by code.** It rests on the manual Dashboard verification recorded in `verifiedOn` |
| Independent or live authentication of the branch with Neon | **No.** Nothing asks Neon which branch an endpoint belongs to |
| A complete network firewall | **No.** Only `fetch` is filtered. The adapter's own transport to the database (a WebSocket to the pooled host) and any other socket do not pass through it |

A person who can edit the trust file can still point it at the wrong database. The file moves that decision out of the
command line, where one mistyped or copied value could redirect a run, into a deliberate, separately verified step.

## Running

Requires `.integration-trust.json` (above). Each run needs explicit authorization.

```bash
ARRIVEWHOLE_INTEGRATION=garvit-dev INTEGRATION_EXPECTED_ENDPOINT=<garvit-dev compute endpoint id> \
  npx vitest run --config vitest.integration.config.mts
```

The guard's rules can be tested without any of this, and without a database:

```bash
npx vitest run integration/guard-rules.unit.test.ts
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
