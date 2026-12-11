# PRD: ArriveWhole (idea agreed by both, 9 Dec)

## Problem
A small Indian brassware exporter sells to a home goods retailer overseas. Their agreement says a carton earns the full price, or a reduced price if it was handled beyond limits the two sides agreed, such as a shock above a set level or a tilt. When the shipment lands, someone has to check the PDF, go through the logger records carton by carton, and agree what to charge. That is slow and easy to dispute, and payment waits.

When shipments use shock and tilt loggers, their readings provide evidence of how each carton was handled. They do not prove a carton is damaged, but they are exactly the evidence the agreement points to when it sets a reduced price.

ArriveWhole connects the two. It reads the approved agreement, rates every carton from its own readings using only the terms the agreement actually states, shows the clause and the reading behind every price, and holds any carton with missing or unclear evidence for a person to review instead of billing it. The result is an evidence-backed Stripe invoice with full-rate and reduced-rate totals, supported by a reason for every billed carton.

*The customer scenario and its commercial benefits are assumptions to validate with real exporters and overseas retailers.*

## Outcome
The invoice reflects how each carton was handled, using the approved agreement and the logger readings as
supporting evidence, not as proof of physical damage.
Requirement for the results screen: show the supporting clause and reading for every carton decision.

## Users
Exporter: operates the application (uploads agreement and log, approves terms).
Overseas retailer: the paying party (saves a card, pays).

## Requirements and acceptance checks
- FR1 Upload an agreement. Check: currency, full rate, reduced rate, shock limit and tilt rule
  are shown, each with its quoted clause.
- FR2 Approve or edit terms. Check: no rating is possible before approval.
- FR3 Upload a shock/tilt CSV (carton_id, recorded_at, shock_g, tilted).
  Check: bad rows are rejected with a reason.
- FR4 Rate cartons by the approved agreement only. Check: the reduced rate applies only to a condition
  the agreement explicitly defines (shock limit, tilt); an event is not treated as proof of damage;
  missing or uncertain readings, or an unclear clause, need human review and are not billed.
- FR5 Retailer saves a card through Stripe Checkout (sandbox).
- FR6 Send usage to Stripe. Check: sending twice does not double the count.
- FR7 Invoice in USD with separate full and reduced lines. Check: totals match the rated cartons.
- FR8 Webhook updates status to paid or failed. Check: visible on screen.

## MVP scope
One agreement, one shipment, one evidence file, two rates, one verified sandbox invoice and payment.
Each carton gets one of three outcomes:
- FULL: eligible for the full agreed price.
- REDUCED: meets a condition the agreement explicitly sets for a reduced price.
- REVIEW: insufficient or uncertain evidence. Not billed until a person reviews it.

## Billing ownership
Demo: a synthetic single Indian exporter bills an overseas buyer through our assigned Stripe sandbox.
A commercial platform serving many exporters needs its merchant and payment design validated separately.

## Gate before building billing
Prove in the sandbox that two meters give the correct invoice amounts, a test payment succeeds and a
webhook updates the app.
Status: G1 to G5 were completed as an isolated sandbox feasibility gate. The full application billing
integration is still pending. The direct-invoice fallback is disabled.
Usage is billed in arrears, so the first invoice may be zero or absent until the period ends.
Plan: attach the customer to a Stripe test clock when it is created, send usage, advance the clock, and let Stripe
finalise and collect the real invoice. Rehearse this before 12 Dec. Never a faked payment.

## Meters and pricing
Two sum meters (full-rate cartons, reduced-rate cartons), value 1 per carton, event identifier = rated line id.
Each billable carton produces one meter event. Stripe aggregates those events into one FULL line and one
REDUCED line on the invoice. ArriveWhole rates each carton individually, but Stripe does not create one
invoice line per carton.
Keep invoice totals well above card minimums (card charges cannot be a few cents).

## Out of scope
Real logger hardware, logins and roles, multiple currencies, damage claims, live payments.
Pricing from handling evidence is not physical damage detection and not a damage claims process.

## Owners
Abhijit: FR1 to FR4. Garvit: FR5 to FR8.
