# PRD: ArriveWhole (idea agreed by both, 9 Dec)

## Problem
An Indian exporter of brass, glass or pottery and a foreign retailer can disagree about cartons
handled roughly in transit. The agreement may set a lower rate, but applying it is manual.
(Assumption to validate with a real exporter.)

## Outcome
The invoice matches how each carton arrived, with the log as proof.

## Users
Exporter (uploads agreement and log, approves terms). Foreign retailer (saves a card, pays).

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

## Billing ownership
Demo: a synthetic Indian exporter bills an overseas buyer through our assigned Stripe sandbox.
A commercial platform serving many exporters needs its merchant and payment design validated separately.

## Gate before building billing
Prove in the sandbox that two meters give the correct invoice amounts, a test payment succeeds and a
webhook updates the app. Document a fallback if immediate metered invoicing is unreliable.
Usage is billed in arrears, so the first invoice may be zero or absent until the period ends.
Plan: attach the customer to a Stripe test clock when it is created, send usage, advance the clock, and let Stripe
finalise and collect the real invoice. Rehearse this before 12 Dec. Never a faked payment.

## Meters and pricing
Two sum meters (full-rate cartons, reduced-rate cartons), value 1 per carton, event identifier = rated line id.
Keep invoice totals well above card minimums (card charges cannot be a few cents).

## Out of scope
Real logger hardware, logins and roles, multiple currencies, damage claims, live payments.

## Owners
Abhijit: FR1 to FR4. Garvit: FR5 to FR8.
