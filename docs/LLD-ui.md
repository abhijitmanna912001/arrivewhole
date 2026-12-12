# LLD: UI (screens for FR1 to FR4, and the Billing slot), proposed

Status: proposed for task U2. U3 (shell, step indicator, unclear badge), U4 (upload screen, `lib/fetch-api.ts`, `ApiErrorAlert`), U5 (review and approve screen, `lib/usd-input.ts`, `formatAmount` in `lib/display-amounts.ts`, sticky top bar, `app/not-found.tsx`), U4b (landing page at `/`, upload moved to `/upload`, pointer cursors) and U6 (shipment evidence, results and Billing slot) are built. Where this file and the code differ, the code wins.

Sources: `AGENTS.md`, `docs/PRD.md`, `docs/ARCHITECTURE.md`, `docs/DESIGN.md`, `docs/LLD-agreements-evidence.md`,
`docs/LLD-billing.md` section 17 (BillingPanel boundary only), the five route files under `app/api/contracts` and
`app/api/shipments`, and, for exact messages and shapes, `modules/agreements/upload.ts`, `modules/agreements/schemas.ts`,
`modules/agreements/mappers.ts`, `modules/evidence/upload.ts`, `modules/evidence/mappers.ts` and
`modules/evidence/rate-carton.ts`, `modules/evidence/service.ts` and `app/api/shipments/[id]/evidence/route.ts`. Access
control facts come from `lib/access.ts`, `proxy.ts` and `docs/LLD-billing.md` section 16. Test locations follow `vitest.config.mts`. Next.js 16 behaviour is taken from
`node_modules/next/dist/docs` (page, layout, `use client`, `useRouter`, proxy).

## 1. Rules for every screen

- Layering: a page shows data and collects input. It calls the API routes with `fetch` and never imports a service,
  `lib/db` or Prisma. No business rules in components: approval rules, rating and validation ranges stay in the API,
  and the UI shows the API's messages.
- Money arrives as integer cents and is formatted only at display time. `formatCents` from `@/lib/utils` throws a
  `RangeError` for anything that is not a safe integer, so components never call it directly. They call
  `formatAmount(value: unknown): string` from `lib/display-amounts.ts`, which checks `Number.isSafeInteger(value)` and
  only then calls `formatCents`. On failure it returns "Amount unavailable" and never throws into the page.
- Times arrive as ISO 8601 UTC strings and are shown in UTC with the suffix "UTC"
  (`Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })`).
- Simulated data is labelled with `<SimulatedBadge />`: once in the top bar, next to the customer name field and the
  customer name, and next to the evidence upload and its results (generated logs).
- Only the existing `components/ui` pieces are used: `Alert` (`AlertTitle`, `AlertDescription`), `Badge`, `Button`,
  `Card` (`CardHeader`, `CardTitle`, `CardDescription`, `CardContent`, `CardFooter`), `Checkbox`, `Input`, `Label`,
  `Separator`, `Skeleton`, `Table` (`TableHeader`, `TableBody`, `TableRow`, `TableHead`, `TableCell`, `TableCaption`),
  `Textarea` and `SimulatedBadge`. Colours come from the theme tokens in `docs/DESIGN.md` only.
- No new dependencies. Data fetching uses plain `fetch` in client components (no SWR or React Query).
- Pure helpers with tests live under `lib/`, not `components/`. `vitest.config.mts` sets
  `include: ["modules/**/*.test.ts", "lib/**/*.test.ts", "scripts/**/*.test.ts"]`, so a test file under `components/`
  would never run. The config is not changed.

## 2. Page shell

One shell for every page.

| Piece | File | Kind | Content |
|---|---|---|---|
| Root layout | `app/layout.tsx` (exists) | Server | Keeps the three fonts and `metadata`. Renders `<AppShell>{children}</AppShell>` inside `<body>`. |
| Shell | `components/app-shell.tsx` (new) | Server | Skip link, top bar, and the single centred `<main>` container. |
| Step indicator | `components/step-indicator.tsx` (new) | Shared, no hooks | Rendered by each page directly under the top bar, inside `<main>`. See section 3. |

Layout rules:

- The paper background fills the full viewport width and height. `<html>` keeps `h-full` and gets `bg-background`, so
  overscroll also shows paper; `<body>` keeps `min-h-full flex flex-col bg-background text-foreground`.
- No coloured side panels, no second background colour behind the content.
- Top bar: a `<header>` with a 1px `border-b border-rule`, full width. Its inner row uses the same container as the
  content (`mx-auto w-full max-w-[96rem] px-4 sm:px-6 lg:px-10`, full width up to a cap of 96rem), with "ArriveWhole" on the left as a link to
  `/` (`font-serif font-semibold text-xl tracking-tight`) and `<SimulatedBadge />` on the right. The top bar holds nothing else.
  It is sticky (`sticky top-0 z-10 bg-background`) so it never scrolls away, with `scroll-pt-16` on `<html>` so focused elements are not scrolled under it and the skip link shown fixed above it while focused.
- Content: `<main id="main" className="mx-auto w-full max-w-[96rem] flex-1 px-4 py-8 sm:px-6 lg:px-10">`. Each page renders its
  `StepIndicator` first, then one `h1`, then its sections. The landing page at `/` has no `StepIndicator` and starts with its `h1`. Section headings use `rule-double`.
- Readable text: long paragraphs inside screens keep a readable line length (`max-w-prose`, about 65ch). Tables, cards
  and the Billing slot use the full container width.
- Wide screens: content uses multi-column layouts instead of a single narrow column (for example value and quoted
  clause side by side on the agreement review page), while paragraphs still keep a readable line length (`max-w-prose`).
- Skip link: the first focusable element is "Skip to main content", visually hidden until focused, pointing at `#main`.

`/`, `/upload`, `/agreements/[id]` and `/shipments/[id]` all render inside this shell through `app/layout.tsx`. No page adds its own
background or outer container.

`app/page.tsx` is the landing page (U4b): a server component with a hero linking to `/upload`, "How it works", "Built to
be checked" and a simulated example. `app/upload/page.tsx` is the upload screen (U4, section 5); the create-next-app
starter is gone.

## 3. Step indicator

`components/step-indicator.tsx`, props `{ current: 1 | 2 | 3 | 4 | 5 }`. It has no `"use client"` and no hooks, so a
server page and the `/shipments/[id]` client component can both render it.

Steps, always all five visible on every page: 1 Agreement, 2 Approve, 3 Evidence, 4 Results, 5 Billing.

| Page | `current` |
|---|---|
| `/` (landing) | none, the page renders no step indicator |
| `/upload` | 1 |
| `/agreements/[id]` | 2 (draft and approved) |
| `/shipments/[id]` | 3 while the shipment status is `APPROVED`, and while loading or on error; 4 once the status is `RATED`, `METERED`, `INVOICED`, `PAID` or `FAILED` |

Step 5 is never marked current: billing progress lives inside BillingPanel and the host page does not read it.

Markup: `<nav aria-label="Progress"><ol>`, one `<li>` per step with its number and label as text. The current step has
`aria-current="step"` and semibold ink text (`font-semibold`) with a brass underline rule; steps before it show a check icon plus the visually
hidden text "completed"; later steps use `text-ink-muted`. State is never shown by colour alone.

Spacing: the list is `flex flex-wrap items-start` with `gap-x-6` between steps below `sm`, `gap-x-10` (2.5rem) from `sm`,
and `gap-y-2` between wrapped rows. Inside a step, `gap-2` (0.5rem) separates the number and the label.

## 4. Data access and component boundaries

- `page.tsx` files are thin server components. They type props with `PageProps<'/agreements/[id]'>` (or
  `'/shipments/[id]'`), `await props.params`, and render one client component with the raw id. They do not fetch.
  Because they fetch nothing, no `loading.tsx` is needed; loading states live in the client components.
- Client components (`"use client"`) call the API on the same origin with `fetch("/api/...", { cache: "no-store" })`,
  cancel in-flight requests on unmount with an `AbortController`, and disable the submit button while a request is pending.
- The raw id is not validated in the browser. The API answers 400 "The id must be a UUID." and the UI shows it.
- Navigation after success uses `useRouter().push` from `next/navigation`, with the id from the API response passed
  through `encodeURIComponent`.
- A small helper, `lib/fetch-api.ts` (new, client-safe, no server imports), wraps `fetch` and returns one of four
  results. The body is parsed as JSON when possible, else null. `code` is the body's `code` when it is a string, else
  null. `message` is the body's `error` when it is a string, else null.
  - `{ kind: "ok", status, body }` for 2xx.
  - `{ kind: "access", status, code, message }` for an access problem: only a 401, 403 or 503 whose `code` is
    `AUTH_REQUIRED`, `ORIGIN_REJECTED` or `AUTH_NOT_CONFIGURED` (section 10).
  - `{ kind: "error", status, code, message, body }` for every other non-2xx response, including a 401, 403 or 503
    without one of those codes. For example, 503 `STRIPE_UNCERTAIN` from the billing APIs is a normal error. `body` is
    kept because some errors carry more than `error` (the approve 422 `problems`, the evidence 422 `rows`).
  - `{ kind: "network" }` when `fetch` throws.
- No call is retried automatically after an access problem. A mutation (any POST) in particular is never repeated
  without a new click by the user.
- Response types: the UI uses `import type` of the exported view types (`CreateResponse` and `AgreementView` from
  `modules/agreements/mappers.ts`, `UploadResponse` and `ShipmentView` from `modules/evidence/mappers.ts`), so the shapes
  cannot drift.
- Import rule: client components and the `lib/` display helpers use `import type` only, and only from
  `modules/*/mappers.ts`. They never make a runtime import from `modules/` (no services, schemas, parsers or rating
  code in the browser bundle). Server pages import nothing from `modules/`.
- `components/api-error-alert.tsx` (new) renders one `Alert variant="destructive"` (it already has `role="alert"`) with
  a title chosen by the screen and the API message as the description, rendered as text.

Messages common to every call:

| Case | Alert title | Description |
|---|---|---|
| `fetch` throws (offline, DNS, aborted by the network) | Could not reach ArriveWhole | Check your connection and try again. |
| 500 `{ "error": "Internal error." }` | Something went wrong | Internal error. Try again later. |
| Non-2xx with no JSON `error` string | Something went wrong | The server answered with HTTP {status}. Try again later. |
| `kind: "access"` (401, 403 or 503 with an access code) | Access problem | See section 10. |
| 401, 403 or 503 without an access code | Something went wrong | The `error` string when present, else "The server answered with HTTP {status}. Try again later." |
| A status the route never returns | Something went wrong | The server answered with HTTP {status}. Try again later. |

## 5. Screen 1: `/upload` upload agreement

Files: `app/upload/page.tsx` (server, moved from `app/page.tsx` in U4b, renders `<StepIndicator current={1} />`, the `h1` "Upload an
agreement" and `<AgreementUpload />`), `components/agreements/agreement-upload.tsx` (client).

### API call

`POST /api/contracts`, `multipart/form-data` with one field `file` (the PDF). Success 201:

```
{ id, terms, unclearFields, unverifiedClauses, canApprove }
terms: { currency, fullRateCents, reducedRateCents, shockLimitG, tiltCounts }
each term: { value, clause, status: "found" | "unclear", verified, problem? }
```

On 201 the screen does not render the terms. It navigates to `/agreements/{id}`, which loads them with GET.

### Layout and components

A `Card` with `CardTitle` "Agreement PDF", `CardDescription` "PDF only, up to 4 MB. The terms are read by AI and you
approve them on the next screen.", a `Label` "Agreement PDF" and an `Input type="file" accept="application/pdf"`, and a
`Button` "Read agreement" in `CardFooter`.

### States

| State | What shows |
|---|---|
| Empty | No file chosen. The button is enabled; clicking it shows the inline field error "Choose a PDF file." and focuses the input. |
| File chosen | The file name and size (`font-mono tabular-nums`). |
| Loading | Button disabled with the text "Reading agreement…"; the card has `aria-busy="true"`; a polite live region says "Reading the agreement. This can take up to a minute." (the route's `maxDuration` is 60 s). |
| Success | Navigate to `/agreements/{id}`. |
| Error | `ApiErrorAlert` above the button. The chosen file stays selected so the user can retry. |

### Errors (real bodies from the route and `modules/agreements/upload.ts`)

| Status | Body `error` | Alert title | Shown description |
|---|---|---|---|
| 400 | `Send a multipart form with one field named "file".` | The file could not be sent | API message as returned |
| 400 | `Upload a PDF in the form field named "file".` | The file could not be sent | API message as returned |
| 400 | `The file is empty.` | Choose another file | API message as returned |
| 400 | `The file must be a PDF.` (declared type is not `application/pdf`, or the bytes do not start with `%PDF-`) | Choose another file | API message as returned |
| 404 | Not returned by this route | | Common fallback (section 4) |
| 409 | Not returned by this route | | Common fallback |
| 413 | `The file is larger than 4 MB.` (Content-Length or file size) | File too large | API message as returned; if the body has no `error` string, "The file is larger than 4 MB." |
| 422 | Not returned by this route | | Common fallback |
| 502 | `The agreement could not be read. Try again later.` | The agreement could not be read | API message as returned |
| 500 | `Internal error.` | Something went wrong | Internal error. Try again later. |

## 6. Screen 2: `/agreements/[id]` review and approve

Files: `app/agreements/[id]/page.tsx` (server, renders `<StepIndicator current={2} />`, the `h1` "Review the agreement"
and `<AgreementReview agreementId={id} />`), `components/agreements/agreement-review.tsx` (client, fetch, form state,
submit), `components/agreements/term-row.tsx` (client, one term).

### API calls

`GET /api/contracts/:id`. Success 200:

```
{ id, status: "DRAFT" | "APPROVED", terms, unclearFields, canApprove,
  approvedAt: ISO UTC string | null, shipmentId: string | null }
each term: { value, clause, status: "found" | "unclear", verified, problem?, enteredByPerson? }
```

GET does not return `unverifiedClauses`, the customer name or the agreement source text. The UI does not need
`unverifiedClauses`: it reads `verified` on each term.

`POST /api/contracts/:id/approve`, JSON. Success 200 `{ agreementId, customerId, shipmentId }`. Request body:

| Field | Type and limits (from `ApprovalBodySchema`) |
|---|---|
| `customerName` | string, trimmed, 1 to 120 characters |
| `currency` | exactly `"USD"` (case-sensitive) |
| `fullRateCents` | integer, 1 to 1,000,000 |
| `reducedRateCents` | integer, 1 to 1,000,000 |
| `shockLimitG` | number, greater than 0, at most 1000 |
| `tiltCounts` | boolean |
| `clauses` | optional object with optional string keys `currency`, `fullRateCents`, `reducedRateCents`, `shockLimitG`, `tiltCounts` |

Unknown keys are stripped by the API. The UI sends exactly these keys.

### Term rows

Five rows, in this order, one `TermRow` each:

| Key | Label | Value display | Input when a person enters it |
|---|---|---|---|
| `currency` | Currency | The code as text, mono | `Input`, trimmed, sent as typed |
| `fullRateCents` | Full rate (description "per carton") | `formatAmount(value)` when the currency term's value is `"USD"`; otherwise `{value} cents ({code})` | `Input inputMode="decimal"` in US dollars, converted with `parseUsdToCents` |
| `reducedRateCents` | Reduced rate (description "per carton") | Same as full rate | Same as full rate |
| `shockLimitG` | Shock limit | `{value} g`, mono | `Input inputMode="decimal"`, unit "g" |
| `tiltCounts` | Tilt rule | "Tilt counts toward the reduced rate" (`true`) or "Tilt does not count" (`false`) | Native radio buttons in a `fieldset` (see below) |

A null value shows "Not found in the agreement". The labels are the same words `resolveApproval` uses at the start
of each 422 problem ("Currency", "Full rate", "Reduced rate", "Shock limit", "Tilt rule"), so a problem can be matched
to its row by reading it.

Rate inputs: the person types US dollars, for example `12.50`. `parseUsdToCents` in `lib/usd-input.ts` (U5, tests in
`lib/usd-input.test.ts`) converts the text to integer cents by strict string parsing:

- Leading and trailing whitespace is removed. The rest must match `^\d+(\.\d{1,2})?$`: digits, optionally a point and
  one or two digits. A currency sign, thousands separators, a sign, an exponent (`1e3`), a bare point (`.5`, `5.`) or
  inner spaces are rejected.
- Cents are built from the two digit strings with integer arithmetic: whole part × 100 plus the fraction padded to two
  digits (`"12.5"` gives 1250, `"12.05"` gives 1205, `"7"` gives 700). It never calls `parseFloat` or multiplies a
  fractional number.
- The result must be positive (`"0"` and `"0.00"` are rejected) and a safe integer. The function returns
  `number | null`; null means the field shows "Enter an amount such as 12.50.".
- The 1 to 1,000,000 cents range and reduced below full stay with the API.

Tilt input: a `fieldset` with the `legend` "Tilt rule" and two native `<input type="radio">` options sharing one
`name`, each wrapped by its `Label`: "Tilt counts toward the reduced rate" (sends `true`) and "Tilt does not count"
(sends `false`). For an Unclear term no option is preselected, even if the draft has a value, so a person must choose.
After "Change value" on a Verified term, the extracted value is preselected. Styling follows `docs/DESIGN.md`: 16px
controls with `accent-ink`, label text in ink, the global 2px ink focus outline on `:focus-visible` (not removed),
and the error text and `aria-invalid` on the fieldset when nothing is chosen. The whole label is the click target.

Each row shows the value, one badge and the quoted clause:

- Badge rule: `Verified` (`variant="verified"`) only when `status === "found"` and `verified === true`. Otherwise
  `<Badge variant="unclear">Unclear</Badge>`, a new warning stamp added in U3 (section 9). This matches `canApprove`,
  which is true only when every term is found and verified.
- Clause: shown in a `blockquote` (`font-serif`). For a Verified term, under the label "Quoted clause". For an Unclear
  term whose clause is not null, under the label "Suggested clause, not found in the agreement text" when
  `verified === false`. A null clause shows "No clause quoted."
- `problem`, when present, is shown as plain text under the value in `text-ink-muted`.

Person-entered terms:

- Every Unclear term shows its input and a `Textarea` labelled "Supporting sentence from the agreement", with the help
  text "Paste the exact sentence. It must appear in the agreement text." Both are required. The row shows the
  `Entered by a person` badge (`variant="manual"`) next to `Unclear`. The input is prefilled with `value` when it is
  not null.
- A Verified term has a `Button variant="outline"` "Change value". It reveals the same input and `Textarea`. While the
  entered value differs from the extracted value, the row shows `Entered by a person` instead of `Verified` and the
  sentence is required. "Keep extracted value" closes the editor and restores the Verified state. This follows
  `resolveApproval`, which keeps a draft clause only when the term is found, verified and the value is unchanged, and
  otherwise needs a pasted clause that appears in the source text.
- `clauses` in the request body contains only person-entered terms, with the pasted sentence as entered.
  Verified terms send their extracted value and no clause. (For a found, verified term with an unchanged value,
  `resolveApproval` keeps the draft clause and ignores any submitted clause.) The API trims the pasted sentence and
  checks it against the agreement text with the extractor's normalisation; the UI does not try to check it.

Customer name: `Label` "Customer name" with `<SimulatedBadge />` beside it, `Input maxLength={120}`, help text "Use a
synthetic customer name." Required.

Approve: `Button` "Approve terms" at the end of the form, with the text above it "Approving creates the shipment.
Approved terms cannot be changed." The button stays enabled (except while submitting) so that clicking it explains
what is missing.

Client checks before sending, only so a well-formed body can be built: customer name not blank; every required input
and sentence filled; dollar inputs pass `parseUsdToCents`; the shock limit is a decimal number; tilt has a choice. Failures show inline field errors ("Enter
a value.", "Paste the sentence from the agreement that supports this value.", "Enter an amount such as 12.50.",
"Choose whether tilt counts.") with `aria-invalid`, and focus moves to the first invalid field. Ranges, the USD rule, reduced
below full and clause matching are left to the API.

### States

| State | What shows |
|---|---|
| Loading | Five `Skeleton` term rows and a skeleton field; region has `aria-busy="true"`. |
| Draft, success | The form above. |
| Draft, submitting | "Approve terms" disabled with the text "Approving…"; inputs read-only. |
| Approved (after 200) | Navigate to `/shipments/{shipmentId}`. |
| Approved (GET returns `status: "APPROVED"`) | Read-only terms, each with its value and quoted clause. Badge: `Entered by a person` when `enteredByPerson === true`, otherwise `Verified` (see "Approved term shape" below). "Approved {approvedAt} UTC". A `Button` link "Continue to evidence" to `/shipments/{shipmentId}`. No form. The customer name is not shown here (GET does not return it); `/shipments/{shipmentId}` shows it. |
| Approved but `shipmentId` is null | Alert "No shipment found for this agreement." (the types allow it; the approval transaction does not produce it). |
| Empty | Not applicable: GET always returns five terms. |

Approved term shape (from `resolveApproval`, which writes `Agreement.clauses` on approval): every approved term is
`{ value, clause, status: "found", verified: true, enteredByPerson }`, with a non-null `value`, a non-null `clause`
and no `problem`. `clause` is the draft clause when the person kept a found, verified value (`enteredByPerson: false`),
or the pasted sentence after trimming (`enteredByPerson: true`). So an approved agreement has `unclearFields: []` and
`canApprove: true`, and the read-only badge depends only on `enteredByPerson`. The stored-terms type still allows a
null clause, so the UI shows "No clause stored." if one ever arrives.

### Errors on GET `/api/contracts/:id`

| Status | Body `error` | Alert title | Shown description |
|---|---|---|---|
| 400 | `The id must be a UUID.` | This link is not valid | API message as returned, plus a link "Upload an agreement" to `/upload` |
| 404 | `Agreement not found.` | Agreement not found | API message as returned, plus a link "Upload an agreement" to `/upload` |
| 409, 413, 422 | Not returned by this route | | Common fallback |
| 500 | `Internal error.` (also when the stored clauses cannot be read) | Something went wrong | Internal error. Try again later. |

### Errors on POST `/api/contracts/:id/approve`

Errors show in an inline `ApiErrorAlert` directly above "Approve terms". The form keeps every value.

| Status | Body | Alert title | Shown description |
|---|---|---|---|
| 400 | `{ "error": "The id must be a UUID." }` | This link is not valid | API message as returned |
| 400 | `{ "error": "The request body must be valid JSON." }` | The terms could not be sent | API message as returned |
| 400 | `{ "error": "Invalid request body. <path>: <message>; ..." }`, for example `Invalid request body. currency: Only USD agreements can be approved in this version.` or `Invalid request body. currency: Currency is required.` | Check the terms | API message as returned. The USD-only message appears here, inline, word for word. Other field messages are Zod's defaults and are shown as returned. |
| 404 | `{ "error": "Agreement not found." }` | Agreement not found | API message as returned |
| 409 | `{ "error": "This agreement is already approved." }` | Already approved | API message as returned. The screen then repeats the GET and shows the approved, read-only state with "Continue to evidence". |
| 413 | Not returned by this route | | Common fallback |
| 422 | `{ "problems": string[] }` (no `error` key) | The terms could not be approved | Each problem as a list item, as returned |
| 500 | `{ "error": "Internal error." }` | Something went wrong | Internal error. Try again later. |

The 422 `problems` texts, from `modules/agreements/resolve-approval.ts`. `{Label}` is one of "Currency", "Full rate",
"Reduced rate", "Shock limit" or "Tilt rule". One entry per failing term, then the rate check:

| Problem | When |
|---|---|
| `{Label}: you changed this value, so paste the sentence from the agreement that supports it.` | The draft term was found and verified, the value was changed, and no sentence (or only whitespace) was sent |
| `{Label}: the agreement did not clearly define this term, so paste the sentence from the agreement that supports it.` | The draft term was unclear or unverified, and no sentence was sent |
| `{Label}: the sentence you pasted does not appear in the agreement text. Copy it exactly from the agreement.` | A sentence was sent but does not appear in the agreement text |
| `The reduced rate must be lower than the full rate.` | `reducedRateCents` is greater than or equal to `fullRateCents` |

## 7. Screen 3: `/shipments/[id]` evidence, results and Billing

Files: `app/shipments/[id]/page.tsx` (server, owned by Abhijit), `components/shipments/shipment-view.tsx` (client),
`components/shipments/evidence-upload.tsx` (client), `components/shipments/result-counts.tsx`,
`components/shipments/agreement-clause.tsx`, `components/shipments/carton-table.tsx`,
`components/shipments/rejected-rows-table.tsx`, and `lib/display-amounts.ts` (pure display helpers, tests in
`lib/display-amounts.test.ts`).

`page.tsx` awaits `params` and renders `<ShipmentView shipmentId={id} billingSlot={...} />`. The page creates the
slot element (a placeholder in U6, later `<BillingPanel shipmentId={id} />`, section 8); `ShipmentView` only decides
where and when it appears. `ShipmentView` renders the
`StepIndicator`, the `h1` "Shipment", the summary, the Evidence section, the Results section and the Billing section.

### API calls

`GET /api/shipments/:id` on load. Success 200:

```
{ id, status, agreementId, customerName, currency: string | null,
  rates: { fullRateCents: number | null, reducedRateCents: number | null },
  counts: { full, reduced, review },
  cartons: [{ cartonId, result: "FULL" | "REDUCED" | "REVIEW", reason }]  // sorted by cartonId
}
```

`POST /api/shipments/:id/evidence`, `multipart/form-data` with one field `file` (CSV). Success 201:

```
{ shipmentId, status: "RATED", counts: { full, reduced, review },
  cartons: [{ cartonId, result, reason }],          // sorted by cartonId
  rejectedRows: [{ row, cartonId, reason }] }
```

`GET /api/contracts/:agreementId`, once the shipment GET has returned `agreementId` and the status is `RATED` or later
(or right after a 201). Same call and shape as on `/agreements/[id]` (section 6). The page uses only three approved
terms, `reducedRateCents`, `shockLimitG` and `tiltCounts` (each `value`, `clause` and `enteredByPerson`), for the
"Rules applied" block below.

What the API does not return, so the UI does not show it: the individual readings (`shock_g`, `tilted`,
`recorded_at`) beyond what the reason text states, the agreement clause behind each carton (hence the extra agreement
GET), the rated line id, any per-carton amount, any invoice amount or invoice status, and (on GET) the rejected rows.
Rates are returned by the shipment GET only, not by the evidence POST.

The per-carton `reason` comes from `modules/evidence/rate-carton.ts`. These are all the texts it can produce
(numbers are JavaScript's default number-to-text, followed by `g`):

| Result | `reason` | When |
|---|---|---|
| FULL | `highest shock {highest}g within limit {limit}g` | Highest shock is at or below the limit, and either `tiltCounts` is false or no reading is tilted |
| REDUCED | `highest shock {highest}g exceeds limit {limit}g` | Highest shock is strictly greater than the limit |
| REDUCED | `tilt recorded and the agreement counts tilt` | Shock within limit, `tiltCounts` is true and at least one reading is tilted |
| REVIEW | `some rows rejected, evidence incomplete` | The carton has a rejected CSV row and some valid readings |
| REVIEW | `no valid readings` | The carton has a rejected CSV row and no valid readings |
| REVIEW | `no readings` | The carton has no readings |
| REVIEW | `invalid shock reading` | A shock reading is not a finite number |
| REVIEW | `invalid shock limit` | The agreement's shock limit is not a finite number |

So the reason names the reading (the highest shock value) and the agreement's limit value for shock decisions, and
says a tilt was recorded for tilt decisions (without the time or which reading). It never contains the quoted
agreement clause. FULL reasons do not mention tilt. The UI shows the reason as returned, without rewording, and the
clauses once in the "Rules applied" block. No tilt timestamp is shown (the API does not return one per carton).

### Summary

Customer name as plain text with `<SimulatedBadge />`, "Full rate per carton" and "Reduced rate per
carton" from `rates` via `formatAmount`, and a link "View agreement" to `/agreements/{agreementId}`. The page does not
show the raw shipment status; payment status belongs to BillingPanel (FR8).

### Evidence section

`h2` "Evidence" (`rule-double`) with `<SimulatedBadge />`.

- Status `APPROVED`: a `Card` with `Label` "Logger CSV", `Input type="file" accept=".csv,text/csv"`, the help text
  "Header: carton_id,recorded_at,shock_g,tilted. Up to 1 MB. Evidence can be uploaded once per shipment; a rejected
  file saves nothing.", and `Button` "Upload evidence". The Results section shows the empty state.
- Status `RATED` or later: no form. Text "Evidence has been uploaded for this shipment. It can be uploaded only once."
- Status `DRAFT` (not produced by approval, allowed by the type): Alert "The agreement for this shipment is not
  approved yet." with a link to `/agreements/{agreementId}`.

Uploading state: button disabled with "Rating cartons…", `aria-busy="true"`, polite live region "Rating the cartons.
This can take up to 30 seconds." (the route's `maxDuration`).

On 201, the screen shows the results from the 201 body (counts, cartons and the real `rejectedRows`), keeps the rates
from the GET it already made, sets the step indicator to 4 and mounts the Billing slot. A reload shows the GET version.

### Errors on GET `/api/shipments/:id`

| Status | Body `error` | Alert title | Shown description |
|---|---|---|---|
| 400 | `The id must be a UUID.` | This link is not valid | API message as returned, plus a link "Upload an agreement" to `/upload` |
| 404 | `Shipment not found.` | Shipment not found | API message as returned, plus a link "Upload an agreement" to `/upload` |
| 409, 413, 422 | Not returned by this route | | Common fallback |
| 500 | `Internal error.` | Something went wrong | Internal error. Try again later. |

### Errors on POST `/api/shipments/:id/evidence`

Errors show in an `ApiErrorAlert` above "Upload evidence". The chosen file stays selected.

| Status | Body | Alert title | Shown description |
|---|---|---|---|
| 400 | `{ "error": "The id must be a UUID." }` | This link is not valid | API message as returned |
| 400 | `{ "error": "Send a multipart form with one field named \"file\"." }` | The file could not be sent | API message as returned |
| 400 | `{ "error": "Upload a CSV file in the form field named \"file\"." }` | The file could not be sent | API message as returned |
| 400 | `{ "error": "The file is empty." }` | Choose another file | API message as returned |
| 404 | `{ "error": "Shipment not found." }` | Shipment not found | API message as returned |
| 409 | `{ "error": "The agreement for this shipment is not approved yet. Approve it before uploading evidence." }` | Not approved yet | API message as returned, plus a link to `/agreements/{agreementId}` |
| 409 | `{ "error": "Evidence has already been uploaded for this shipment." }` | Already uploaded | API message as returned. The screen then repeats the GET and shows the stored results. |
| 413 | `{ "error": "The file is larger than 1 MB." }` (the limit is 1 MiB) | File too large | API message as returned; if the body has no `error` string, "The file is larger than 1 MB." |
| 422 | `{ "error": string, "rows"?: number[] }`, nothing saved | The file was rejected | API message as returned. If `rows` has more than 10 entries (the message lists only 10), also "All affected rows: …" in mono. |
| 500 | `{ "error": "Internal error." }` (also when the approved agreement lacks rating terms) | Something went wrong | Internal error. Try again later. |

All 422 `error` texts. Nothing is saved for any of them.

| Source | `error` |
|---|---|
| `evidence/upload.ts` `decodeCsv` | `The file is not UTF-8 text. Save it as CSV UTF-8 and upload it again.` |
| `evidence/upload.ts` `decodeCsv` | `The file contains NUL characters, so it is not a plain text CSV. Export it again as CSV UTF-8.` |
| `parse-evidence-csv.ts` | `The file is empty.` (the text is blank after removing a byte order mark, for example only spaces or line breaks; a 0-byte file gets the 400 with the same words) |
| `parse-evidence-csv.ts` | `The file has a quote character that is not closed or is in the wrong place, so the rows cannot be read reliably. Fix the quoting and upload it again.` |
| `parse-evidence-csv.ts` | `The header row is missing required column(s): {missing, comma-separated}. The required columns are carton_id, recorded_at, shock_g, tilted.` |
| `parse-evidence-csv.ts` | `The file has a header row but no data rows.` |
| `parse-evidence-csv.ts` | `The file has more than 5000 data rows. Split it into smaller files.` |
| `evidence/mappers.ts` | `Data row(s) {rows} have a blank or unreadable carton_id, so their readings cannot be matched to a carton. Fix these rows and upload the file again. Nothing was saved.` (with `rows`; `{rows}` lists up to 10 numbers, then "and {n} more") |
| `evidence/mappers.ts` | `{n} carton_id value(s) are longer than 200 characters. Shorten them and upload the file again. Nothing was saved.` |
| `evidence/mappers.ts` | `The file has no cartons to rate. Nothing was saved.` |

Verified in `modules/evidence/service.ts`: the `decodeCsv` error, the parser's `fileError` and the
`checkParsedEvidence` error (with its `rows`) are each returned unchanged as `INVALID_FILE`, and the evidence route
answers `INVALID_FILE` with 422 `{ error }` or `{ error, rows }`. So every text above reaches the client word for word.

### Results section

`h2` "Results" (`rule-double`) with `<SimulatedBadge />`.

Empty state (status `APPROVED`, no cartons): "No evidence uploaded yet. Upload the logger CSV to rate the cartons."

Count cards (`ResultCounts`): four `Card`s, each with the label as `CardTitle` and the number in `font-mono tabular-nums`.

| Card | Value | Note under the number |
|---|---|---|
| Full | `counts.full` | Cartons at the full rate |
| Reduced | `counts.reduced` | Cartons at the reduced rate |
| Review | `counts.review` | Excluded from the current invoice. Needs human follow-up outside this version. |
| Rejected rows | `rejectedRows.length` right after a 201; "Not available after reload" when the page was loaded from GET | CSV rows, not cartons |

Expected subtotal: one line under the cards, "Expected subtotal (not an invoice amount)":
`counts.full × rates.fullRateCents + counts.reduced × rates.reducedRateCents`, formatted with `formatAmount`, with the
breakdown "Full {n} × {rate}, Reduced {n} × {rate}". REVIEW cartons add nothing. The text under it says "The invoice
amount comes from Stripe and is shown only in Billing." It is hidden, with "Expected subtotal not available", when the
currency is not `"USD"`, a rate is null, or the result is not a safe integer.

Rules applied (`components/shipments/agreement-clause.tsx`, export `AgreementClause`), once, directly above the
carton table. A `Card` with `CardTitle` "Rules applied" and three entries in this order, from the agreement GET:

| Entry | Value | Clause |
|---|---|---|
| Reduced rate | `formatAmount(terms.reducedRateCents.value)`, mono | `terms.reducedRateCents.clause` |
| Shock limit | `{terms.shockLimitG.value} g`, mono | `terms.shockLimitG.clause` |
| Tilt rule | "Tilt counts toward the reduced rate" or "Tilt does not count" | `terms.tiltCounts.clause` |

Each clause is quoted in a `blockquote` (`font-serif`). Each entry shows `<Badge variant="manual">Entered by a
person</Badge>` when its `enteredByPerson === true`, otherwise `<Badge variant="verified">Verified</Badge>` (approved
terms are always found and verified, section 6). The card ends with a link "View agreement" to
`/agreements/{agreementId}`. This uses the existing agreement GET; no API change. States:

| State | What shows |
|---|---|
| Loading | Three `Skeleton` lines |
| Success | The three entries |
| An entry's clause is null | "No clause stored." for that entry (the type allows it; approval never stores it) |
| Agreement status is not `APPROVED` | "The agreement is not approved, so no rules were applied." (not produced by the flow) |
| Any error, including access problems | An `Alert` (default variant) "The agreement rules could not be loaded." with the common description for that status (section 4). The carton table still shows. |

Carton table (`CartonTable`), from `cartons` in the 201 body or the GET body:

| Column | Content |
|---|---|
| Carton | `cartonId`, `font-mono` |
| Result | `Badge` `full` "Full", `reduced` "Reduced" or `review` "Review" |
| Reason | `reason`, as returned |
| Amount (right-aligned, mono) | FULL: `formatAmount(rates.fullRateCents)`; REDUCED: `formatAmount(rates.reducedRateCents)`; REVIEW: "Not billed" |

REVIEW rows use `<TableRow className="bg-highlight">`. Caption: "Rated cartons ({n}). Amounts are the per-carton rates
from the approved agreement, not invoice lines." The amount mapping is display only and lives in
`lib/display-amounts.ts`: `cartonAmountCents(result, rates)` returns the full rate for FULL, the reduced rate for
REDUCED and null for REVIEW; `expectedSubtotalCents(counts, rates)` returns the sum above. Both return null when a
needed rate is null or the result is not a safe integer. Every amount shown goes through `formatAmount` (section 1),
so a value that is not a safe integer shows "Amount unavailable" in its cell and the page keeps rendering. Tests in
`lib/display-amounts.test.ts` cover `formatAmount` with a safe integer, a fraction, `NaN`, `Infinity`, a value above
`Number.MAX_SAFE_INTEGER`, null and a string, and check that none of them throws.

When the table has at least one REVIEW row, a note under it says "Review: Excluded from the current invoice. Needs
human follow-up outside this version."

Rejected rows, right after a 201 when `rejectedRows` is not empty: an `Alert` (default variant) titled "Some rows were
rejected" with "These rows were not used. Their cartons are rated Review and are not billed.", then
`RejectedRowsTable`:

| Column | Content |
|---|---|
| Data row (right-aligned, mono) | `row`, as returned |
| Carton | `cartonId`, mono; "No carton id" if it is null |
| Reason | `reason`, as returned |

Caption: "Rejected rows ({n}). Data rows are counted from 1 after the header row; blank lines are not counted."

Facts from `modules/evidence/parse-evidence-csv.ts`:

- `row` is the 1-based data row number. The header is not counted, and blank lines are skipped (`skipEmptyLines:
  "greedy"`), so data row 1 is the first non-blank line after the header. If the file has blank lines, or a quoted
  value that spans lines, the number differs from the line number in an editor. In a spreadsheet without blank rows,
  data row N is spreadsheet row N + 1.
- `cartonId` is typed `string | null` (the trimmed `carton_id`, or null when it is missing or blank). In a 201 it is
  never null, because any rejected row without a carton id makes the whole file a 422. The UI still handles null.
- `reason` always starts with `Data row {row}: `, so the row number appears twice in the table; the UI shows the
  reason unchanged.

Every per-row problem text (after the `Data row {row}: ` prefix). `{value}` is the cell as JSON-quoted text,
cut to 40 characters plus `...` when longer. When a row has several field problems they are joined with `; `.

| Field | Problem text |
|---|---|
| Row shape | `has fewer values than the header has columns` |
| Row shape | `has more values than the header has columns` |
| Any column | `{column} is missing` (for `carton_id`, `recorded_at`, `shock_g` or `tilted`) |
| `carton_id` | `carton_id is blank` (only seen in a 422, because the row has no carton id) |
| `recorded_at` | `recorded_at is blank` |
| `recorded_at` | `recorded_at {value} is not a valid date and time with a UTC offset or Z (for example 2025-01-31T10:00:00Z)` |
| `recorded_at` | `recorded_at {value} is not a real date and time` |
| `shock_g` | `shock_g is blank` |
| `shock_g` | `shock_g {value} is not a number` |
| `shock_g` | `shock_g {value} is too large to be a real reading` |
| `shock_g` | `shock_g {value} is negative, it must be 0 or more` |
| `tilted` | `tilted is blank` |
| `tilted` | `tilted {value} is not recognised, use true, false, 1 or 0` |
| Duplicate | `carton {cartonId as JSON-quoted text} already has a reading at {ISO UTC time} in data row {first row}. The same carton and time cannot be recorded twice` |

After a reload, there is no rejected-rows table. The Rejected rows card shows "Not available after reload" and a note
under the table says "Rejected rows are returned only right after upload. They are not stored."

## 8. Billing slot

- The host page is `app/shipments/[id]/page.tsx`, owned by Abhijit. It mounts `<BillingPanel shipmentId={id} />`,
  owned by Garvit, by passing the element to `ShipmentView` as `billingSlot`.
- BillingPanel lives at `components/billing/billing-panel.tsx` with the signature
  `export function BillingPanel({ shipmentId }: { shipmentId: string })`. It is a client component.
- BillingPanel takes only `shipmentId`. It calls its own API routes and manages its own loading, pending, error and
  review states (`docs/LLD-billing.md` section 17). The host passes nothing else and reads nothing back.
- Layout: a full-width `<section aria-labelledby="billing-heading">` after Results, with the visible
  `h2 id="billing-heading" className="rule-double"` "Billing", followed by the slot. The space below the heading is
  the full container width with no extra card or border from the host.
- While the shipment status is `APPROVED`, the section shows the heading and the text "Billing starts after the
  evidence is rated." and does not mount BillingPanel. From `RATED` onwards (on load, or right after a 201) it mounts
  BillingPanel.
- Invoice amounts and payment status come from Stripe and appear only inside BillingPanel. The host never shows an
  invoice amount.
- Handover:
  - U6 ships `app/shipments/[id]/page.tsx` with a placeholder as the slot:
    `billingSlot={<p className="text-ink-muted">Billing is added in the next step.</p>}`, and no import from
    `components/billing/`.
  - Garvit's PR replaces that placeholder with `<BillingPanel shipmentId={id} />` and adds
    `import { BillingPanel } from "@/components/billing/billing-panel"` in `app/shipments/[id]/page.tsx`. That is the
    only change his PR makes to the page, kept as one small change and reviewed by Abhijit.
  - Nothing else in `ShipmentView` changes at handover: the heading, the reserved space and the mount rule above
    stay as they are.

## 9. Components

Existing, used as is: everything listed in section 1, except one addition to `components/ui/badge.tsx` in U3:

- New variant `unclear`: the same stamp base as the other status variants, with `border-warning text-warning`
  (warning is 5.38:1 on paper and 4.77:1 on highlight, so it passes AA). Usage: `<Badge variant="unclear">Unclear</Badge>`.
  The same U3 change adds a row to the stamp table in `docs/DESIGN.md`: "Unclear | `unclear` | warning / warning".
  It shares the REDUCED colour, so the text "Unclear" is what tells them apart.

New files:

| File | Kind | Used on | Role |
|---|---|---|---|
| `components/app-shell.tsx` | Server | All | Skip link, top bar, `<main>` container |
| `components/step-indicator.tsx` | Shared | All | Five steps, `current` prop |
| `components/api-error-alert.tsx` | Shared | All | Destructive `Alert` with title and message |
| `lib/fetch-api.ts` | Client-safe helper | All | `fetch` wrapper, result kinds (section 4) |
| `components/agreements/agreement-upload.tsx` | Client | `/upload` | PDF picker and POST |
| `components/agreements/agreement-review.tsx` | Client | `/agreements/[id]` | GET, form state, approve POST |
| `components/agreements/term-row.tsx` | Client | `/agreements/[id]` | One term: value, badge, clause, inputs |
| `components/shipments/shipment-view.tsx` | Client | `/shipments/[id]` | GET, step, sections, Billing slot placement |
| `components/shipments/evidence-upload.tsx` | Client | `/shipments/[id]` | CSV picker and POST |
| `components/shipments/result-counts.tsx` | Shared | `/shipments/[id]` | Four count cards and expected subtotal |
| `components/shipments/agreement-clause.tsx` | Client | `/shipments/[id]` | Agreement GET, "Rules applied" block (reduced rate, shock limit and tilt clauses) above the carton table |
| `components/shipments/carton-table.tsx` | Shared | `/shipments/[id]` | Rated cartons |
| `components/shipments/rejected-rows-table.tsx` | Shared | `/shipments/[id]` | Rejected rows |
| `lib/usd-input.ts` + `lib/usd-input.test.ts` | Pure | `/agreements/[id]` | `parseUsdToCents` |
| `lib/display-amounts.ts` + `lib/display-amounts.test.ts` | Pure | `/agreements/[id]`, `/shipments/[id]` | `formatAmount`, `cartonAmountCents`, `expectedSubtotalCents` |

Pages: `app/page.tsx` (replaced, the landing page since U4b), `app/upload/page.tsx` (new in U4b), `app/agreements/[id]/page.tsx` and `app/shipments/[id]/page.tsx` (new).

## 10. Access control

Source: `lib/access.ts`, `proxy.ts` and `docs/LLD-billing.md` section 16. One shared HTTP Basic credential; no login
UI and no roles.

When it applies: only in a deployed environment, meaning `APP_DEPLOYED` or `VERCEL` is set to a non-empty value. Local
`next dev` and `next start` stay open. (A local env file pulled with `vercel env pull` contains `VERCEL="1"` and turns
protection on locally.)

Where it runs: `proxy.ts` runs on every path except `/_next/static/…` (the only matcher exclusion), so pages,
`/_next/image` and files from `public/` are protected too. Exempt, by exact method and path only: `GET /api/health`,
`POST /api/webhooks/stripe` and `GET` or `HEAD /favicon.ico`. In addition, each of the five routes this UI calls
(`POST /api/contracts`, `GET /api/contracts/:id`, `POST /api/contracts/:id/approve`, `GET /api/shipments/:id`,
`POST /api/shipments/:id/evidence`) calls `requireAccess(request)` first, before any other work.

Denials are JSON `{ "error": string, "code": string }` with `Cache-Control: no-store`:

| Status | `code` | `error` | Extra header | When |
|---|---|---|---|---|
| 401 | `AUTH_REQUIRED` | `Authentication required.` | `WWW-Authenticate: Basic realm="ArriveWhole", charset="UTF-8"` (only this denial has it) | Missing, malformed or wrong credential |
| 403 | `ORIGIN_REJECTED` | `Request origin not allowed.` | None | A POST, PUT, PATCH or DELETE whose `Origin` header is present and not a trusted origin (checked after authentication) |
| 503 | `AUTH_NOT_CONFIGURED` | `Access control is not configured.` | None | Deployed, but the credential or `APP_BASE_URL` is missing or invalid (fails closed) |

Browser behaviour:

- Page loads: the proxy answers before the app renders. On a 401 the browser shows its own sign-in dialog; if the
  user cancels, it shows the JSON body. A 403 or 503 page load shows the JSON body. The app cannot show its own
  message for any of these.
- After sign-in, the browser sends the credential automatically on same-origin `fetch` calls, so client components
  add no `Authorization` header and never handle the credential.
- A same-origin `fetch` that gets a 401 with `WWW-Authenticate` can itself make the browser show the sign-in dialog.
  Whether the screen then sees the 401 depends on the browser and the user's choice, so the UI must not depend on
  seeing it. It shows the message below when it does, and otherwise just waits on the pending request.
- Server-side `fetch` to our own URL carries no credential and would get 401 in a deployment. Pages never do this
  (they fetch nothing, section 4).
- There is no logout. The browser keeps the credential until it is closed or its saved credentials are cleared.

Client `fetch` calls: when `lib/fetch-api.ts` returns `kind: "access"` (section 4), the screen shows `ApiErrorAlert`
with the title "Access problem" and a description chosen by `code`, not the API `error` text:

| `code` | Description |
|---|---|
| `AUTH_REQUIRED` | Sign in required. Reload the page to sign in again. |
| `ORIGIN_REJECTED` | Request blocked. |
| `AUTH_NOT_CONFIGURED` | ArriveWhole is not available right now. Try again later. |

A 401, 403 or 503 without one of these codes is a normal error (section 4). Nothing is retried automatically after an
access problem: a failed POST stays failed until the user clicks again, and its form keeps every value.

This applies to every call: `POST /api/contracts` on `/upload`, GET and approve on `/agreements/[id]`, the shipment GET and
evidence upload on `/shipments/[id]`. The agreement GET for the clause block on `/shipments/[id]` shows the same text
inside its own Alert (section 7) and does not hide the results. BillingPanel shows its own access messages.

## 11. Accessibility

- One `h1` per page, `h2` per section; headings in order. `<html lang="en">` is already set.
- Skip link to `#main`; landmarks `header`, `nav aria-label="Progress"`, `main`.
- Every input has a visible `Label` bound with `htmlFor`; required fields have `aria-required="true"`; help text and
  field errors are linked with `aria-describedby`; invalid fields get `aria-invalid="true"` (danger border from the theme).
- Radios for tilt are native inputs in a `fieldset` with a `legend`, one shared `name`, arrow keys move between
  them, and the focus outline stays visible.
- Errors use `Alert` (`role="alert"`). After a failed submit, focus moves to the first invalid field, or to the alert
  (`tabIndex={-1}`) for API errors.
- Loading regions have `aria-busy="true"`; long requests also announce through a polite live region.
- Buttons are disabled only while a request is pending; their text changes to say what is happening.
- Status is always written in text (badges, step labels, "Not billed"), never colour alone.
- Tables have a `TableCaption` and `TableHead` header cells; numeric columns are right-aligned and `tabular-nums`.
- Focus outlines and contrast follow `docs/DESIGN.md` (ink outline, no brass or rule colours on text).
- Skeletons stop pulsing with reduced motion (already in `Skeleton`).

## 12. Responsive

- Minimum width 320px. Container full width up to `max-w-[96rem]` (96rem), `px-4` below `sm`, `px-6` from `sm`,
  `px-10` from `lg`.
- Top bar: one row; the product name and badge never wrap into each other (`flex items-center justify-between gap-4`).
- Step indicator: all five steps stay visible; on narrow screens the list wraps (`flex flex-wrap gap-x-4 gap-y-2`)
  rather than hiding labels.
- Term rows: stacked on small screens; from `md`, value and badges on the left, clause on the right.
- Count cards: two columns on small screens, four from `sm`.
- Tables: `Table` already wraps in an `overflow-x-auto` container, so wide tables scroll sideways inside the page.
- Buttons are full width below `sm`, auto width from `sm`.

## 13. Build order (one screen per task)

| Task | Scope | Checks for the human to run |
|---|---|---|
| U3 | Shell: `app/layout.tsx`, `components/app-shell.tsx`, `components/step-indicator.tsx`; the `unclear` Badge variant in `components/ui/badge.tsx` and its row in `docs/DESIGN.md` | `npm run lint`, `npx tsc --noEmit`, then open `/` in `npm run dev` |
| U4 | `/upload` upload (built at `/`, moved to `app/upload/page.tsx` in U4b): replace `app/page.tsx`, `agreement-upload.tsx`, `api-error-alert.tsx`, `lib/fetch-api.ts` | lint, tsc, upload a valid PDF, an empty file, a non-PDF and a file over 4 MB |
| U5 | `/agreements/[id]`: page, `agreement-review.tsx`, `term-row.tsx` (tilt radios), `lib/usd-input.ts` with tests | lint, tsc, `npx vitest run`, approve once, approve again (409), non-USD (400 inline) |
| U6 | `/shipments/[id]`: page, `shipment-view.tsx`, evidence, results, `agreement-clause.tsx`, `lib/display-amounts.ts` with tests, Billing slot | lint, tsc, `npx vitest run`, upload a CSV with a bad row, reload, upload again (409) |

## 14. Open questions

Numbers are kept from earlier review rounds so references stay stable.

### Decided or resolved

- Rates are entered in US dollars and parsed strictly (section 6, `lib/usd-input.ts`).
- Tilt uses native radio buttons in a `fieldset`, none preselected for an Unclear term (section 6).
- Unclear uses the new `unclear` Badge variant, added in U3 (section 9).
- Q2, evidence per carton: decided. The per-carton reason names the highest shock reading and the limit value for
  shock decisions and only says a tilt was recorded for tilt decisions; it never contains a clause (section 7). The
  shipment page shows the reduced rate, shock limit and tilt clauses once, in the "Rules applied" block above the
  carton table, from `GET /api/contracts/{agreementId}`. No API change. No tilt timestamp.
- Q3, row numbering: resolved. `row` is the 1-based data row number; the header is not counted and blank lines are
  skipped (section 7).
- Q4, message texts: resolved. File-level 422 texts, per-row problem texts and the approve 422 `problems` are quoted
  in sections 6 and 7.
- Q5, `rejectedRows[].cartonId`: resolved. Typed `string | null`; never null in a 201 (section 7).
- Q6, approved term shape: resolved. Every approved term has `status: "found"`, `verified: true`, a non-null `clause`
  and `enteredByPerson` (section 6).
- Q9, response types: approved. Client components (and the `lib/` display helpers) use `import type` only, from
  `modules/*/mappers.ts`, and never a runtime import from `modules/` (section 4).
- Q10, BillingPanel: decided. `components/billing/billing-panel.tsx`,
  `export function BillingPanel({ shipmentId }: { shipmentId: string })`. U6 renders a placeholder at the slot;
  Garvit's PR swaps it for the real import in `app/shipments/[id]/page.tsx` in one small change reviewed by Abhijit
  (section 8).
- Q11, customer name on the agreement page: decided. The approved read-only view does not show it; it links to
  `/shipments/{shipmentId}`, which shows the customer name (section 6).
- Q4, pass-through of parser messages: resolved by reading `modules/evidence/service.ts`. The decode, parser and
  check errors are returned unchanged as `INVALID_FILE`, and the route answers 422 `{ error }` or `{ error, rows }`
  (section 7).
- Q7, proxy behaviour: resolved from `lib/access.ts` and `proxy.ts`. Denials are JSON `{ error, code }` with
  `Cache-Control: no-store`; only the 401 sends `WWW-Authenticate`; the matcher excludes only `/_next/static/…`; the
  five routes also call `requireAccess` first (section 10).

### Still open

1. Persisting rejected rows. GET `/api/shipments/:id` does not return them, so they are lost on reload. Keeping them
   would be an API and schema change. Not proposed now.
8. Size limits before the route. If the hosting platform rejects a large body before the route runs, the 413 body may
   not be JSON. The UI falls back to the route's own message. Whether this can happen under 4 MB plus multipart
   overhead is not confirmed. Note: the 4 MB PDF cap (`MAX_UPLOAD_BYTES`, with a 64 KiB multipart allowance in the
   Content-Length check) is meant to stay under the hosting platform's request body limit. To be verified at Vercel
   setup.
