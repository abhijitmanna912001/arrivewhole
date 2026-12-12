# ArriveWhole

**Usage-based billing for overseas exporters: charge per carton, only for what you can prove.**

Make it Count (Stripe x The Product Folks), Track 1 (Usage-Based) · Team: Abhijit Manna, Garvit Mathur

- Repository: https://github.com/abhijitmanna912001/arrivewhole
- Live demo: https://arrivewhole.vercel.app (the landing page is open; the app itself is protected by a shared password that the organisers give to judges privately)
- Sample files for the demo are in `samples/`.

## The problem

An Indian brassware exporter sells to an overseas retailer under a supply agreement that charges a price per carton delivered, with a reduced price when a carton arrives after rough handling (a shock above a limit, or a triggered tilt indicator). Every carton carries a data logger. Today the exporter and the buyer argue over this by e-mail, with a PDF and a spreadsheet, and the invoice is built by hand.

The customer in our demo is a synthetic United States home-goods retailer ("Larkspur Table & Home LLC") buying from a synthetic Indian exporter ("Kaveri Brassworks Private Limited"). All data is simulated and labelled as such. Nothing is domestic India-to-India.

## What ArriveWhole does

1. **Agreement.** Upload the supply agreement PDF. AI reads the currency, the full and reduced rates, the shock limit and the tilt rule, and quotes the exact clause for each. The quote is checked against the document text. Terms the agreement does not state are marked Unclear and a person must enter them. **The AI never sets a money amount; nothing is billed until a person approves the terms.**
2. **Evidence.** Upload the logger CSV. Plain code, not AI, rates every carton as Full, Reduced, or Review using only the approved terms. Missing or unreadable evidence puts a carton in Review: it is not billed.
3. **Billing through Stripe.** Billable cartons go to Stripe as usage, one invoice is raised, the buyer's saved test card is charged, and a carton is marked paid only when a verified Stripe webhook says so.

## How we use Stripe

- **Billing Meters:** two SUM meters, one for full-rate cartons and one for reduced-rate cartons, each with its own product and monthly metered price (USD 4.00 and USD 2.50).
- **Meter Events** with an idempotency identifier (the rated line's own ID), so a retry can never bill a carton twice.
- **Usage reconciliation:** before the period is closed, we read Stripe's own usage summary back and compare it with our totals (for the demo: 5 full, 2 reduced). A mismatch stops the invoice.
- **Subscriptions under a Test Clock**, so a billing month can be simulated honestly in a sandbox. Closing the period finalises the invoice, which Stripe generates (USD 25.00 for the demo shipment).
- **Checkout in setup mode** to save the buyer's card, then collection of the invoice.
- **Webhooks, verified by signature on the raw body:** `checkout.session.completed`, `invoice.created`, `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`. Paid status is written only here.
- **Safety by design:** test keys only (a restricted `rk_test_` key is used for the deployment), USD only, and no key ever appears in the repository.

## Built to be checked

Money is integer cents. Rating is deterministic and covered by tests (900+ automated tests). Rated cartons reach Stripe through an outbox with idempotent delivery. Every rating shows its reason, and the clauses it relied on are shown next to the results.

## Test-card result

On 12 December 2026 (about 1:25 PM IST), on the deployed app and Stripe's sandbox, a fresh shipment of 8 cartons went through the whole flow:

- the buyer's test card was saved, confirmed by a verified `checkout.session.completed` webhook;
- Stripe confirmed 7 billable cartons of usage (5 full, 2 reduced); the 8th carton was rated Review and not billed;
- the invoice of **USD 25.00** (5 x $4.00 + 2 x $2.50) matched our rated totals and was reconciled;
- the invoice was collected with the Visa test card 4242, and the shipment became **PAID only after a verified `invoice.paid` webhook**. Stripe's hosted invoice (number 3JXQBQKL-0001) shows it paid.

The dates on Stripe's invoice (for example a payment date of 12 January 2027) are simulated time: the demo uses a Stripe Test Clock to move forward one billing month. Collection steps wait for Stripe to process the simulated month, so they can take a little while. UI polish of the billing screen is still in progress.

## What was built before the event, and what during it

Full history is in `git log`. In the interest of transparency:

- **Before the event started (before 9:30 on 12 December):** product requirements and architecture; the backend for agreement reading, approval and evidence rating (10 December); a Stripe metered-billing feasibility test and the billing design (11 December); access control for the deployed app; the database schema; the visual design foundation; and an implementation of the billing flow written overnight (to 01:51 on 12 December).
- **During the event (from 9:30 on 12 December):** the user-facing screens (upload, review and approve, shipment results), review and merging of the billing code, a fix to the failed-payment path, the production deployment on Vercel, the sample documents, and the end-to-end run in the Stripe sandbox.

We built with AI coding assistants (Kiro, Claude Code, ChatGPT) and reviewed the changes ourselves.

## Where it goes next

A mentor at the event asked how a supplier can judge a buyer's damage claim ("20 of 1,000 cups broken"). A natural extension is an AI-assisted damage-evidence assessment: photographs of damaged goods and packaging, duplicate-image checks, and the logger data, with the supplier keeping the final approval decision, and approved adjustments flowing to Stripe credit notes. **This is not implemented in the submitted prototype.**

## Stack

Next.js 16, TypeScript, PostgreSQL on Neon with Prisma, OpenAI for reading agreements, Stripe (sandbox), Vercel.
