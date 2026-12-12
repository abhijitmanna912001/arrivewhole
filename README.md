# ArriveWhole

**Usage-based billing for overseas exporters: charge per carton, only for what you can prove.**

Built for the *Make it Count* hackathon (Stripe x The Product Folks), Track 1, Usage-Based. By Abhijit Manna and Garvit Mathur.

**Live demo:** https://arrivewhole.vercel.app (Stripe sandbox, synthetic data, no sign-in)
**One-page write-up:** [WRITEUP.md](WRITEUP.md) · **Full technical notes:** [docs/TECHNICAL-DETAILS.md](docs/TECHNICAL-DETAILS.md)

## The problem

A brassware exporter in India sells to a US retailer and charges per carton. The price is lower if a carton arrives roughly handled, and that is judged from a sensor logger. Today that means a spreadsheet and an argument. ArriveWhole makes it automatic, explainable and billed through Stripe.

## How it works

1. **Read the agreement (PDF).** AI extracts the full rate, reduced rate, shock limit and tilt rule, each with the exact quoted clause, checked against the document. Terms the contract doesn't state are marked *Unclear* and a person fills them in. **AI never sets a price, and nothing is billed until a person approves the terms.**
2. **Rate the evidence (CSV).** Plain code, not AI, rates each carton as **Full**, **Reduced** or **Review**. Missing or unreadable evidence goes to Review and is not billed.
3. **Bill through Stripe.** Usage becomes meter events, then an invoice, then a payment. A shipment shows **PAID** only after a signature-verified `invoice.paid` webhook.

**Shock and tilt.** A carton logger records impacts in g (shock) and whether the carton was tipped past a safe angle (tilt). In the sample agreement a shock reading above **10 g**, or a triggered tilt indicator, means the carton is billed at the **reduced rate ($2.50)** instead of the full rate ($4.00).

## Try it in two minutes

Use the files in [`samples/`](samples/):

| File | What it shows |
|---|---|
| `sample-agreement-clear.pdf` | Every term stated, so all are read and verified automatically |
| `sample-agreement-unclear.pdf` | Vague terms, so a person must supply them |
| `sample-evidence.csv` | 8 cartons: 5 Full, 2 Reduced, 1 Review |

Upload the agreement, approve the terms, upload the CSV, then in **Billing**: save a card (Stripe test card `4242 4242 4242 4242`, any future expiry, any CVC), send usage, confirm usage totals, close the period (**$25.00**), and collect payment. Dates on the Stripe invoice are simulated time from a Stripe Test Clock.

## Screenshots

From the deployed app (Stripe sandbox, synthetic data). Narrow layout, as captured.

| | |
|---|---|
| **1. Landing page** | **2. Review: 2 of 5 terms verified, 3 need a person** |
| ![Landing page](docs/screenshots/01-landing.jpg) | ![Agreement review summary](docs/screenshots/02-agreement-review-summary.jpg) |
| **3. Unclear term: a person enters the value. "Use this clause" copies the sentence only** | **4. Paid shipment: every step complete** |
| ![Human input and Use this clause](docs/screenshots/03-human-input-and-use-this-clause.jpg) | ![Shipment with all steps complete](docs/screenshots/04-shipment-all-steps-complete.jpg) |
| **5. Results: 5 full, 2 reduced, 1 held for review. Subtotal $25.00** | **6. Billing: paid after a verified webhook** |
| ![Results and expected subtotal](docs/screenshots/05-results-and-expected-subtotal.jpg) | ![Billing paid](docs/screenshots/06-billing-paid-verified-webhook.jpg) |

## How we use Stripe

- **Billing Meters and Meter Events:** one meter per rate, one event per billable carton. The rated line's ID is the event identifier, so a retry can't double-bill.
- **Metered prices and a Subscription on a Test Clock:** a billing period can be closed in a demo.
- **Usage reconciliation:** Stripe's meter totals must match our records before the period is closed.
- **Checkout in setup mode:** saves the buyer's test card.
- **Invoices and payment collection:** one invoice, checked against the rated cartons.
- **Webhooks with signature verification:** the only way a shipment becomes PAID or FAILED.

Result on 12 December 2026 (deployed app, run twice): 8 cartons, 7 billable, $25.00 invoice, collected with a Stripe test card, PAID after a verified `invoice.paid`.

## Safety by design

- Money is integer cents, USD only.
- AI reads and a person approves; code rates; Stripe confirms payment.
- Stripe keys are test-only and never in the repository.
- Sandbox only, synthetic data, no real payments.

## Run it locally

```bash
npm install
cp .env.example .env      # add your own values; never commit .env
npx prisma migrate deploy
npm run dev
```

Needs PostgreSQL, an OpenAI key and a Stripe **test** key. For webhooks locally: `stripe listen --forward-to localhost:3000/api/webhooks/stripe`. Run the checks with `npm run lint`, `npm test` (900+ tests) and `npm run build`. Environment variables and details are in [docs/TECHNICAL-DETAILS.md](docs/TECHNICAL-DETAILS.md).

## Honest status

- Built before the event: product design, the agreement and evidence backend, the Stripe feasibility test. Built during it: the screens, the billing code review and merge, deployment and the end-to-end runs. See [WRITEUP.md](WRITEUP.md).
- Not built: AI damage assessment from photos (roadmap only). The Evidence step has an optional photo preview that stays in the browser: nothing is uploaded, saved, or used in rating or billing. Logger readings show handling, not proof of damage.
- One shared pair of sandbox prices, one agreement per shipment, no user accounts.

## Docs

[PRD](docs/PRD.md) · [Architecture](docs/ARCHITECTURE.md) · [Billing design](docs/LLD-billing.md) · [Agreements and evidence](docs/LLD-agreements-evidence.md) · [UI](docs/LLD-ui.md) · [Stripe feasibility report](docs/stripe-gate-report.md)
