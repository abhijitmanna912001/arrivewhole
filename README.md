# ArriveWhole

**The invoice matches how the goods arrived.**

ArriveWhole turns an approved commercial agreement and per-carton handling evidence into condition-aware, usage-based Stripe billing: full-rate cartons, reduced-rate cartons, and cartons held back for human review.

Built for the **Stripe × The Product Folks "Make It Count" Hackathon 2026**.

![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-149ECA?logo=react&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?logo=tailwindcss&logoColor=white)
![Prisma](https://img.shields.io/badge/Prisma-7-2D3748?logo=prisma&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Neon-4169E1?logo=postgresql&logoColor=white)
![Stripe](https://img.shields.io/badge/Stripe-Billing_%28sandbox%29-635BFF?logo=stripe&logoColor=white)
![OpenAI](https://img.shields.io/badge/OpenAI-Responses_API-412991)
![Vitest](https://img.shields.io/badge/Vitest-5-6E9F18?logo=vitest&logoColor=white)
![Vercel](https://img.shields.io/badge/Vercel-deployed-black?logo=vercel)

> **Sandbox only.** Every customer, shipment and payment in this project is simulated. ArriveWhole runs against a Stripe sandbox with test cards and test clocks. No real money moves, and the Stripe adapter refuses any key that is not a test key.

## Contents

1. [Live demo](#live-demo)
2. [Problem](#problem)
3. [Our solution](#our-solution)
4. [Product workflow](#product-workflow)
5. [Demo scenario](#demo-scenario)
6. [Stripe integration deep dive](#stripe-integration-deep-dive)
7. [Technical architecture](#technical-architecture)
8. [Key engineering safeguards](#key-engineering-safeguards)
9. [Screenshots](#screenshots)
10. [Local setup](#local-setup)
11. [Testing and quality assurance](#testing-and-quality-assurance)
12. [Current limitations](#current-limitations)
13. [Future roadmap](#future-roadmap)
14. [Team and disclosures](#team-and-disclosures)
15. [Information awaiting confirmation](#information-awaiting-confirmation)

## Live demo

**<https://arrivewhole.vercel.app>**

| | |
|---|---|
| Payment mode | Stripe **sandbox**. Test cards only; billing periods are advanced with Stripe test clocks ("simulated time"). |
| Data | Synthetic. The buyer, the agreement and the logger readings are sample data, labelled "Simulated data" in the UI. |
| Access | The demo deployment is **open to anyone, without a password**, for judging (`APP_PUBLIC=1`). Everything runs against the Stripe sandbox with synthetic data. |
| Protection | Access control is built in and on by default for any deployment: one shared HTTP Basic credential, switched off only by setting `APP_PUBLIC=1`. Removing that variable turns the password back on. |
| Never behind the credential | `GET /api/health` and `POST /api/webhooks/stripe` (the webhook is authenticated by its Stripe signature instead). |

## Problem

A small exporter sells cartons of goods to an overseas retailer. Their agreement says a carton earns the full price, or a reduced price if it was handled beyond limits both sides agreed, such as a shock above a set level or a tilt.

When the shipment lands, someone has to read the PDF, go through the logger records carton by carton, and work out what to charge. This reconciliation of **agreement, handling evidence and billing** is manual, slow and easy to dispute, and payment waits until it is done.

The scenario used throughout is a small Indian brassware exporter billing an overseas home-goods retailer. The scenario and its commercial benefits are assumptions that still need validating with real exporters and retailers ([docs/PRD.md](docs/PRD.md)).

## Our solution

| Step | What ArriveWhole does | Who decides |
|---|---|---|
| **Agreement extraction** | Reads the agreement PDF with the OpenAI Responses API and extracts five terms (currency, full rate, reduced rate, shock limit, tilt rule), each with the clause it was quoted from. A clause that cannot be found in the agreement text is marked unclear. | AI proposes |
| **Human approval** | A person reviews every term, corrects or supplies unclear ones with a supporting sentence from the agreement, and approves. Nothing can be rated before approval. | Person approves |
| **Shipment evidence** | Accepts a logger CSV (`carton_id, recorded_at, shock_g, tilted`). Bad rows are rejected with a reason. | Code validates |
| **Deterministic rating** | A pure function rates each carton FULL, REDUCED or REVIEW using only the approved terms. No AI is involved. | Code decides |
| **Usage-based billing** | Each billable carton becomes one Stripe meter event. Stripe aggregates them into one FULL line and one REDUCED line on a subscription-cycle invoice. | Stripe computes the invoice |
| **Verified payment** | The shipment becomes PAID or FAILED only from a signature-verified Stripe webhook, after the invoice is checked against the rated cartons. | Stripe confirms |

An optional photographic-evidence preview (browser-only: nothing uploaded or saved, and no effect on rating or billing) is **in review and not on `main`**. See [Information awaiting confirmation](#information-awaiting-confirmation).

## Product workflow

```mermaid
flowchart TD
    A["Exporter uploads the agreement PDF"] --> B["OpenAI extracts five terms, each with its quoted clause"]
    B --> C{"Clause found in the agreement text?"}
    C -- "Yes" --> D["Term shown as Verified"]
    C -- "No" --> E["Term shown as Unclear: a person must supply the value and a supporting sentence"]
    D --> F["Person reviews and approves the terms"]
    E --> F
    F --> G["Shipment created (APPROVED)"]
    G --> H["Exporter uploads the logger CSV"]
    H --> I["Deterministic rating, one result per carton"]
    I --> J["FULL"]
    I --> K["REDUCED"]
    I --> L["REVIEW: not billed"]
    J --> M["Outbox row per billable carton (same transaction as the rating)"]
    K --> M
    M --> N["Buyer saves a card in Stripe Checkout (setup mode)"]
    N --> O["Webhook: checkout.session.completed"]
    O --> P["Metered subscription on a test clock"]
    P --> Q["Meter events sent, identifier = rated line id"]
    Q --> R{"Stripe meter totals match the cartons sent?"}
    R -- "Not yet" --> Q
    R -- "Yes" --> S["Close period: advance the test clock, Stripe drafts the cycle invoice"]
    S --> T{"Invoice lines and total match the rated cartons?"}
    T -- "No" --> U["Manual review: nothing is collected"]
    T -- "Yes" --> V["Collect: advance the clock, Stripe finalizes and charges the saved card"]
    V --> W{"Signed webhook"}
    W -- "invoice.paid" --> X["PAID"]
    W -- "invoice.payment_failed" --> Y["FAILED (a later invoice.paid for the same invoice still gives PAID)"]
```

Shipment status moves in one direction: `APPROVED → RATED → METERED → INVOICED → PAID | FAILED`.

## Demo scenario

The repository ships sample inputs in [`samples/`](samples/): `sample-agreement-clear.pdf`, `sample-agreement-unclear.pdf` and `sample-evidence.csv`.

Approved terms for the clear agreement: **USD**, full rate **$4.00** per carton, reduced rate **$2.50** per carton, shock limit **10 g**, tilt counts toward the reduced rate.

| Carton | Evidence in `sample-evidence.csv` | Rating | Billed |
|---|---|---|---|
| C001 | Highest shock 4.8 g, no tilt | FULL | $4.00 |
| C002 | Shock 12.5 g, above the 10 g limit | REDUCED | $2.50 |
| C003 | Tilt recorded | REDUCED | $2.50 |
| C004 | Highest shock exactly 10 g (not above the limit) | FULL | $4.00 |
| C005 | Highest shock 6.1 g, no tilt | FULL | $4.00 |
| C006 | One row has an unreadable shock value and is rejected | REVIEW | Not billed |
| C007 | Shock 1.9 g, no tilt | FULL | $4.00 |
| C008 | Highest shock 7.8 g, no tilt | FULL | $4.00 |

| Line | Cartons | Rate | Amount |
|---|---|---|---|
| FULL | 5 | $4.00 | $20.00 |
| REDUCED | 2 | $2.50 | $5.00 |
| REVIEW | 1 | Excluded | $0.00 |
| **Expected Stripe invoice** | | | **$25.00 USD** |

Seven meter events are sent (five FULL, two REDUCED). The REVIEW carton produces no meter event. The $25.00 on this page is an expected subtotal; the invoice amount shown in the app comes from Stripe.

## Stripe integration deep dive

ArriveWhole does not create a charge for an amount it computed. It reports **usage** and lets **Stripe Billing** produce the invoice, then checks that invoice against its own records before any collection, and trusts only signed webhooks for the payment result.

| Stripe capability | How ArriveWhole uses it | Where |
|---|---|---|
| **Sandbox** | All calls use a test key. The adapter refuses any key that does not start with `sk_test_` or `rk_test_`. API version is pinned (`2026-11-18.endive`, SDK `stripe` 23.2.0). | [lib/stripe.ts](lib/stripe.ts), [lib/stripe-safety.ts](lib/stripe-safety.ts) |
| **Customers** | One synthetic customer per shipment, created on a test clock, looked up before it is ever created, named with an `arrivewhole-` prefix. | [modules/billing/service.ts](modules/billing/service.ts) |
| **Products and metered prices** | Two products and two monthly metered USD prices (FULL 400 cents, REDUCED 250 cents), found by lookup key. An agreement with any other rate or currency is refused, not re-priced. | [modules/billing/demo-pricing.ts](modules/billing/demo-pricing.ts), [scripts/stripe-setup.ts](scripts/stripe-setup.ts) |
| **Billing meters and meter events** | Two SUM meters. One event of value 1 per billable carton, with `identifier` = the rated line id, so Stripe de-duplicates a resend. | [modules/billing/meter-events.ts](modules/billing/meter-events.ts), [modules/billing/keys.ts](modules/billing/keys.ts) |
| **Checkout, setup mode** | The buyer saves a card on Stripe's hosted page. No card data touches the application. | [app/api/billing/checkout/route.ts](app/api/billing/checkout/route.ts) |
| **SetupIntents and PaymentMethods** | After `checkout.session.completed`, the session's SetupIntent is retrieved; its payment method becomes the customer's invoice default and is read back. A late or duplicate completion never replaces the saved card. | [modules/billing/service.ts](modules/billing/service.ts), [modules/billing/webhooks.ts](modules/billing/webhooks.ts) |
| **Metered subscriptions** | One subscription with both metered prices (`billing_mode=flexible`). Its period is stored once and never overwritten. | [modules/billing/service.ts](modules/billing/service.ts) |
| **Test clocks** | Usage is billed in arrears, so the demo advances a per-customer test clock to the period end (invoice drafted) and then past finalization (invoice collected). Targets come only from stored fields; the clock is never advanced after a payment attempt. | [modules/billing/clock-targets.ts](modules/billing/clock-targets.ts) |
| **Usage reconciliation** | Before closing the period, Stripe's meter totals are compared with the cartons recorded as sent. Fewer: wait. More: stop for manual review. Unconfirmed rows are adopted only when the totals prove they landed. | [modules/billing/usage-resolution.ts](modules/billing/usage-resolution.ts) |
| **Subscription-cycle invoices** | Exactly one `subscription_cycle` invoice is expected. Its customer, subscription, line periods, quantities, rates, currency and total are checked against the rated cartons before a local invoice row is created, and again before collection. | [modules/invoices/invoice-checks.ts](modules/invoices/invoice-checks.ts), [modules/billing/reconcile.ts](modules/billing/reconcile.ts) |
| **Signed webhooks** | The signature is verified against the raw request body. The payload is used only for the event id, type and object id; the object is then retrieved from Stripe and every check runs on the retrieved object. | [app/api/webhooks/stripe/route.ts](app/api/webhooks/stripe/route.ts), [modules/billing/webhooks.ts](modules/billing/webhooks.ts) |
| **Idempotency and duplicate-payment protection** | Every create has a stable idempotency key derived from stored ids, and is preceded by a lookup. Meter events carry a stable identifier and timestamp. Webhook event ids are stored once, inside the same transaction as the state change. | [modules/billing/keys.ts](modules/billing/keys.ts), [modules/invoices/service.ts](modules/invoices/service.ts) |

### Why this is more than a payment gateway integration

- **Stripe computes the invoice, not the application.** The application sends per-carton usage to two meters; the amount on the invoice is Stripe's aggregation at the agreed prices.
- **Two-way reconciliation.** Meter totals are checked against the outbox before the period closes, and the draft invoice is checked line by line against the rated cartons before anything is collected.
- **Uncertain outcomes are designed for.** A timeout or a 429 is classified as "uncertain", never as failure. The next attempt looks the object up first and reuses the same key, so a lost response cannot create a second customer, subscription or meter event.
- **Payment status has one source.** A Checkout success redirect, an invoice read or a button click never marks a shipment paid. Only a verified `invoice.paid` does.
- **Out-of-order and early events are safe.** A payment event that arrives before the invoice has been reconciled is answered with 503 and not recorded, so Stripe redelivers it. A failure that arrives after a payment changes nothing.

The full design, including the decision table for every webhook case, is in [docs/LLD-billing.md](docs/LLD-billing.md).

## Technical architecture

```mermaid
flowchart LR
    subgraph Browser["Browser"]
        UI["Next.js pages and client components (React, Tailwind CSS, shadcn/ui)"]
    end

    subgraph App["Next.js App Router on Vercel (Node runtime)"]
        PX["proxy.ts: shared access control"]
        RT["Route handlers: validate with Zod, call a service"]
        AG["agreements module: extraction and approval"]
        EV["evidence module: CSV parsing and pure rating"]
        BL["billing module: checkout, usage, close period, collect"]
        IV["invoices module: applies payment webhooks"]
        OA["lib/openai.ts: the only OpenAI import"]
        ST["lib/stripe.ts: the only Stripe import"]
    end

    DB[("Neon PostgreSQL via Prisma")]
    OpenAI["OpenAI Responses API"]
    Stripe["Stripe sandbox: Checkout, Billing meters, Subscriptions, Invoices, Test clocks"]

    UI --> PX --> RT
    RT --> AG
    RT --> EV
    RT --> BL
    AG --> OA --> OpenAI
    AG --> DB
    EV --> DB
    BL --> ST --> Stripe
    BL --> DB
    IV --> DB
    Stripe -- "signed webhooks" --> RT
    RT --> IV
```

| Layer | Technology |
|---|---|
| Framework | Next.js 16 (App Router), React 19, TypeScript (strict) |
| UI | Tailwind CSS 4, shadcn/ui components, a ledger-style design system ([docs/DESIGN.md](docs/DESIGN.md)) |
| Validation | Zod on every input |
| AI | OpenAI Responses API with structured output, called from one adapter file |
| Data | PostgreSQL on Neon, Prisma 7 |
| Payments | Stripe Billing (sandbox), called from one adapter file |
| Tests | Vitest |
| Hosting | Vercel |

**Three responsibilities, kept apart:**

1. **AI extraction proposes.** The model reads the agreement and returns terms with quoted clauses. It never sets a money amount that is billed without a person approving it, and it plays no part in rating.
2. **Deterministic code decides.** Rating is a pure function with tests ([modules/evidence/rate-carton.ts](modules/evidence/rate-carton.ts)). Money is integer cents throughout. Rated lines and their outbox rows are saved in one transaction.
3. **Stripe processes payment.** The application reports usage and verifies results. Invoice amounts and payment status come from Stripe.

Code is layered as route handler → service → database, with four modules (`agreements`, `evidence`, `billing`, `invoices`) that do not reach into each other's internals. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [AGENTS.md](AGENTS.md).

## Key engineering safeguards

| Safeguard | What it means here |
|---|---|
| **Human approval before billing** | No carton can be rated, and so nothing can be billed, until a person approves the agreement terms. |
| **Integer-cent money** | All amounts are integer cents with a currency code. No floating-point money. |
| **Uncertain evidence is excluded** | Missing readings, an invalid reading or a rejected row rate the carton REVIEW. REVIEW cartons get no outbox row and no meter event. |
| **Durable outbox and stable identifiers** | Each billable carton has exactly one outbox row, written in the same transaction as its rating. The rated line id is the meter event identifier on every attempt. |
| **Claimed sends** | A row is claimed with a conditional update and a unique token before it is sent; results are written only by the request that holds that claim. Stale submissions are never resent. |
| **Usage and invoice reconciliation** | Meter totals must equal the cartons sent before the period closes. The invoice must match the rated cartons before it is collected. A mismatch stops for manual review. |
| **Webhook signature verification** | Verified against the raw body; a missing or invalid signature is rejected with 400. |
| **Transactional event de-duplication** | The Stripe event id is inserted first in the same transaction as the state change; a duplicate delivery changes nothing, and an error rolls both back. |
| **PAID never regresses** | Every update that could follow a payment excludes rows that are already paid. A late failure event is recorded and ignored. |
| **Sandbox-only payment operations** | Non-test keys are refused before any request. Test-clock advances require `BILLING_SIMULATED_TIME=true`. |
| **Access control** | Deployed environments fail closed: without a configured credential every protected request answers 503. |
| **No direct-invoice fallback** | The application never creates a one-off invoice to work around a failed or missing subscription invoice. |

## Screenshots

All screenshots are from the deployed application on 12 December 2026, using synthetic data and the Stripe sandbox. The vague sample agreement (`samples/sample-agreement-unclear.pdf`) and the evidence sample (`samples/sample-evidence.csv`) were used.

**Reviewing an agreement.** Two of five terms were extracted and verified; the three the agreement does not state are marked for a person to fill in.

![Agreement review summary](docs/screenshots/01-agreement-review-summary.png)

**"Use this clause"** copies the quoted sentence into the supporting-sentence field only. It sets no price, threshold or rule: the person enters the value, and the sentence is checked against the agreement text when the terms are approved.

![Use this clause](docs/screenshots/02-use-this-clause.png)

**Approved terms, ready for evidence.** The terms are locked, and the notes under Evidence say what logger readings can and cannot show.

![Shipment with approved terms](docs/screenshots/03-shipment-evidence.png)

**Billing.** Rated cartons (5 full, 2 reduced, 1 held for review and not billed), the expected subtotal of $25.00, and the four billing steps.

![Billing before usage is sent](docs/screenshots/04-billing-ready-to-send-usage.png)

**Invoice reconciled, payment next.** Stripe confirmed all 7 billable cartons and the invoice matches the rated cartons.

![Awaiting payment](docs/screenshots/05-billing-awaiting-payment.png)

**Paid.** The status changes to paid only after Stripe's verified `invoice.paid` webhook.

![Paid after a verified webhook](docs/screenshots/06-billing-paid.png)

## Local setup

### Prerequisites

- **Node.js 24** (the version used in development; the setup scripts run TypeScript files directly with `node`).
- A **PostgreSQL** database. The project uses Neon with a pooled and a direct connection string. Use a development database, never production.
- A **Stripe sandbox** and the **Stripe CLI** for local webhooks.
- An **OpenAI API key** for agreement extraction.

### Install

```bash
git clone https://github.com/abhijitmanna912001/arrivewhole.git
cd arrivewhole
npm install
```

`npm install` runs `prisma generate` as a post-install step. To run it again by hand:

```bash
npx prisma generate
```

### Environment variables

Copy [.env.example](.env.example) to `.env` and fill in your own values. Never commit `.env`.

| Variable | Purpose | Example placeholder |
|---|---|---|
| `DATABASE_URL` | Pooled connection, used by the application | `<pooled PostgreSQL URL>` |
| `DATABASE_URL_UNPOOLED` | Direct connection, used by the Prisma CLI | `<direct PostgreSQL URL>` |
| `OPENAI_API_KEY` | Agreement extraction | `<your OpenAI key>` |
| `STRIPE_SECRET_KEY` | Sandbox secret or restricted key. Must start with `sk_test_` or `rk_test_` | `<sandbox test key>` |
| `STRIPE_WEBHOOK_SECRET` | Webhook signing secret (`whsec_`). The Stripe CLI and a deployed endpoint have different secrets | `<signing secret>` |
| `BILLING_SIMULATED_TIME` | Must be `true` for the billing steps (they use Stripe test clocks). Not listed in `.env.example` | `true` |
| `APP_BASE_URL` | Application origin, used for Checkout return URLs and, in a deployment, origin checks | `http://localhost:3000` |
| `APP_DEPLOYED` | Leave empty locally. Any value turns access control on | |
| `APP_BASIC_AUTH_USER`, `APP_BASIC_AUTH_PASSWORD` | Shared credential, required in a deployment unless `APP_PUBLIC=1` | `<user>`, `<20+ character password>` |
| `APP_PUBLIC` | Set to exactly `1` to switch access control off (the public demo). Any other value, or unset, keeps it on | |
| `GATE_RECEIVER_PORT` | Optional, only for the isolated gate's local webhook receiver | `4243` |

Local `next dev` stays open: access control applies only when `VERCEL` or `APP_DEPLOYED` is set.

### Database

The schema is in [prisma/schema.prisma](prisma/schema.prisma) with three migrations. Apply them to your **development** database:

```bash
npx prisma migrate deploy
```

Do not use `prisma migrate reset` or `prisma db push` against a shared database.

### Stripe sandbox

The demo needs two meters, two products and two metered prices. The setup script looks each one up and creates only what is missing.

```bash
node --env-file=.env scripts/stripe-setup.ts            # check only (read-only API calls)
node --env-file=.env scripts/stripe-setup.ts --apply    # create what is missing
```

A restricted key needs write access to Billing meters and meter events, Products, Prices, Customers, Checkout Sessions, Subscriptions and Test clocks, and read access to SetupIntents, Invoices, Invoice payments and Charges ([docs/stripe-gate-runbook.md](docs/stripe-gate-runbook.md)).

Forward webhooks to the local application, then copy the `whsec_` value the CLI prints into `.env` as `STRIPE_WEBHOOK_SECRET`:

```bash
stripe listen --forward-to localhost:3000/api/webhooks/stripe --events "checkout.session.completed,invoice.created,invoice.finalized,invoice.paid,invoice.payment_failed"
```

### Run

```bash
npm run dev
```

Open <http://localhost:3000>.

### Walk through the demo

1. **Upload** `samples/sample-agreement-clear.pdf` at `/upload`. This makes one OpenAI call.
2. **Review and approve** the five terms. You are taken to the shipment.
3. **Upload** `samples/sample-evidence.csv`. Expect five FULL, two REDUCED and one REVIEW carton, and one rejected row.
4. In **Billing**, follow the steps in order, one click each: save a card (Stripe test card `4242 4242 4242 4242` on Stripe's hosted page), send usage, confirm Stripe's usage totals, close the period, collect.
5. The shipment shows **Paid, verified webhook** only after `invoice.paid` arrives and passes the checks.

`samples/sample-agreement-unclear.pdf` shows the review flow for terms the agreement does not state clearly. Card `4000 0000 0000 0341` exercises the failed-payment path.

Read-only SQL for inspecting the pipeline is in [docs/demo-queries.sql](docs/demo-queries.sql).

## Testing and quality assurance

### Commands

```bash
npm run lint
npm run test
npm run build
npx tsc --noEmit
```

Run `npx tsc --noEmit` after `npm run build`: the build regenerates the route types the pages use.

### What has been verified, and how

These are four different kinds of evidence. They are not interchangeable.

| Kind | What it covers | Result | What it does not show |
|---|---|---|---|
| **Offline unit and service tests** (`npm run test`) | Pure helpers, the rating function, CSV parsing, agreement approval rules, billing services with a fake Stripe port, the webhook dispatcher, access control | **926 tests in 36 files passing** when the `APP_PUBLIC` switch was added (908 at commit `66ba86b`), with lint, build and `tsc` clean | No network, no database, no Stripe. Synthetic objects are not evidence of Stripe behaviour |
| **Mocked browser validation** | The billing panel on the shipment page: loading, each billing step, paid, failed, manual review, pricing mismatch, access and network errors, button flows, desktop and mobile widths | Checked against a temporary in-browser mock that answered every API call with synthetic data | No real API route, database or Stripe call ran. The redirect to Stripe Checkout was not exercised |
| **PostgreSQL integration tests** | The real Prisma stores and services against a development Neon branch with a fake Stripe adapter: conditional claims, compare-and-set writes, unique indexes, rollback, concurrent events | One run of 17 tests passed. **Not on `main`** (open pull request), not part of `npm test`, and made before later fixes | Not Stripe behaviour. Any PAID state those fixtures reach is simulated |
| **Genuine Stripe sandbox evidence** | The **isolated feasibility gate**, run with scripts before the application's billing routes existed ([docs/stripe-gate-report.md](docs/stripe-gate-report.md)) | See below | It proves what Stripe does. It does not prove the application's own concurrency control or recovery |

### The isolated Stripe gate

Both runs used the same synthetic shipment (five FULL, two REDUCED, one REVIEW) and real sandbox responses:

| | Success run (card 4242) | Decline run (card 0341) |
|---|---|---|
| Meter totals in Stripe | FULL 5, REDUCED 2 | FULL 5, REDUCED 2 |
| Draft invoice | One `subscription_cycle` invoice, 2000 + 500 = 2500 cents USD | Identical |
| Outcome | Paid, 2500 cents, exactly one successful charge | Open, 0 paid, one failed charge (`card_declined`), no second invoice |
| Signed webhooks received | `checkout.session.completed`, `invoice.created`, `invoice.finalized`, `invoice.paid` | Same, ending in `invoice.payment_failed` |
| Local state | PAID, set only by the verified `invoice.paid` | FAILED, set only by the verified `invoice.payment_failed` |

It also showed that resending all seven meter events with the same identifier was rejected and left the totals unchanged, and that a tampered webhook body was rejected with 400.

### Application-level payment

On 12 December 2026 the full flow ran end to end through the **deployed application**, twice: at about 1:25 PM IST and again at about 3:07 PM IST on the version that includes the billing presentation changes. Each run used a fresh shipment of eight cartons.

| Step | Result |
|---|---|
| Card | Saved through Stripe Checkout in setup mode, with the test card. The application showed it as saved only after a verified `checkout.session.completed` webhook. |
| Usage | Seven meter events, one per billable carton (5 full, 2 reduced). The eighth carton was held for review and not billed. Stripe confirmed all seven. |
| Invoice | $25.00, reconciled against the rated cartons before collection. |
| Payment | Collected with the Stripe test card (Visa 4242). The shipment became PAID only after a verified `invoice.paid` webhook. The Stripe-hosted invoice shows Paid. |

Dates on the Stripe invoice (in 2027) come from the Stripe test clock, which simulates the passing of a billing period. Waiting for Stripe to finalise the invoice and collect the payment takes a few seconds to a minute; the application waits and does not skip or fake any step.

## Current limitations

- **Synthetic data.** The exporter, buyer, agreement and logger readings are samples. No real logger hardware is connected.
- **Logger authenticity is not verified.** The application does not authenticate where an uploaded CSV came from.
- **Handling evidence is not proof of damage.** A shock or tilt reading shows how a carton was handled. It supports the price the agreement sets for that condition; it does not show that goods are damaged.
- **Fixed USD pricing.** The MVP supports one pair of sandbox prices: 400 and 250 cents, USD. An agreement with other rates or another currency is refused.
- **One agreement, one shipment, one evidence file.** Evidence can be uploaded once per shipment.
- **REVIEW cartons stay unbilled.** There is no workflow yet for resolving a held carton.
- **Simulated time.** Billing periods are closed by advancing a Stripe test clock. A production system would bill at the real period end.
- **Access.** No user accounts or roles. Protection is one shared credential, and the public demo runs with it switched off (`APP_PUBLIC=1`), so anyone with the link can use the sandbox.
- **No live payments.** Sandbox only, by design.
- **Photographic evidence** is not on `main`. The preview in review keeps photographs in the browser only and does not verify damage or affect billing.

More limitations specific to billing are listed in [docs/LLD-billing.md](docs/LLD-billing.md) (section 22) and in the [gate report](docs/stripe-gate-report.md).

## Future roadmap

Everything in this section is a **proposal**. None of it is implemented.

| Proposal | What it would add |
|---|---|
| Authenticated logger integrations | Readings taken directly from logger vendors, with their origin verified, in place of CSV upload |
| Persistent photographic evidence sharing | Stored photographs that buyer and seller can both see, linked to cartons |
| AI-assisted damage assessment | A model's reading of photographs as input for a person, never as an automatic price change |
| Buyer and seller approval workflows | Separate accounts and roles, with both sides approving terms and disputed cartons |
| Claims management and Stripe credit notes | Resolving REVIEW cartons and disputes after invoicing, with adjustments issued as credit notes |
| Contract-specific pricing and currencies | Prices created per agreement, and currencies other than USD |

## Team and disclosures

| | Responsibility |
|---|---|
| **Garvit Mathur** | Stripe integration, billing architecture, payment safeguards and testing (FR5 to FR8) |
| **Abhijit Manna** | Agreement extraction, shipment evidence, rating engine, UI and deployment (FR1 to FR4) |

**AI-assisted development.** This project was built with AI coding assistants working under human review, one approved step at a time. The rules they follow are in [AGENTS.md](AGENTS.md). Billing pull requests written with Claude Code carry that attribution in their descriptions.

**Pre-event development.** Part of this repository was written before the hackathon kickoff (09:30 IST, 12 December 2026). The Stripe sandbox gate was run on 10 and 11 December, and the first billing implementation commits are dated 11 December and the early hours of 12 December. Abhijit and Garvit agreed to proceed with this preparation. **Organiser permission for pre-event development has not been confirmed.** Commit history has not been rewritten.

### Documentation

| Document | Contents |
|---|---|
| [docs/PRD.md](docs/PRD.md) | Problem, users, requirements FR1 to FR8, scope |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Flow, data model, API list |
| [docs/LLD-agreements-evidence.md](docs/LLD-agreements-evidence.md) | Agreement extraction, approval, evidence and rating |
| [docs/LLD-billing.md](docs/LLD-billing.md) | Billing design: keys, recovery, webhooks, access control, acceptance tests |
| [docs/LLD-ui.md](docs/LLD-ui.md) | Screens, states and error handling |
| [docs/DESIGN.md](docs/DESIGN.md) | The ledger design system |
| [docs/stripe-gate-report.md](docs/stripe-gate-report.md) | Isolated Stripe sandbox evidence |
| [docs/stripe-gate-runbook.md](docs/stripe-gate-runbook.md) | How the gate was run |

## Information awaiting confirmation

These points were not settled when this README was written. They are listed so that nothing above is read as more certain than it is.

1. **Work in review, not on `main`:** the optional photographic-evidence preview, the PostgreSQL integration test harness, and three presentation changes for the upload screen and homepage.
2. **Organiser permission** for the pre-event development described above.
3. **The customer scenario.** The exporter and retailer scenario, and its commercial benefit, are assumptions that have not been validated with real businesses.
