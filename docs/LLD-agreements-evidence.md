# LLD: agreements and evidence (FR1 to FR4), as built

Describes the code on `main` as of 10 December 2026. Where this file and docs/ARCHITECTURE.md differ, the code wins.

## 1. Module layout and layering

| Layer | Files | Role |
|---|---|---|
| Route | `app/api/contracts/route.ts`, `app/api/contracts/[id]/route.ts`, `app/api/contracts/[id]/approve/route.ts`, `app/api/shipments/[id]/route.ts`, `app/api/shipments/[id]/evidence/route.ts` | Parse the request, run upload and Zod checks, call one service function, map the typed result to a status code. All use the Node runtime, `force-dynamic` and `Cache-Control: no-store`. |
| Service | `modules/agreements/service.ts`, `modules/evidence/service.ts` | The only files that touch the database. Expected failures come back as typed results; unexpected errors are thrown and the route answers 500. |
| Pure helpers (agreements) | `upload.ts` (size, type, `%PDF-` magic), `schemas.ts` (approval body, UUID), `extract-agreement.ts` (PDF text, model call, value and clause checks), `resolve-approval.ts` (approval rules), `mappers.ts` (Prisma data and API views) | No database access. |
| Pure helpers (evidence) | `upload.ts` (size, strict UTF-8, NUL), `schemas.ts` (UUID), `parse-evidence-csv.ts`, `rate-carton.ts`, `mappers.ts` (upload gate, file checks, rows to insert, views) | No I/O at all. |
| Adapters | `lib/db.ts` (Prisma client on the pooled Neon URL via `PrismaNeon`), `lib/openai.ts` (Responses API with Structured Outputs, `store: false`) | One client each. |

Import rules as the code follows them:

- Routes import only their module's `service`, `schemas` and `upload`, plus `describeIssues` from agreements `mappers`.
- Only the two `service.ts` files import `lib/db`.
- Only `extract-agreement.ts` imports `lib/openai`, and only `lib/openai.ts` imports the `openai` package.
- Pure helpers import types (not the client) from `app/generated/prisma/client`, so Vitest never loads Prisma.
- The evidence module imports nothing from `modules/agreements`. It reads the agreement's `status`, `shockLimitG` and `tiltCounts` through the Prisma `shipment.agreement` relation.

## 2. Data flow

```
POST /api/contracts (multipart "file")
  checkContentLength > checkPdfMeta (size <= 4 MB, type application/pdf) > checkPdfMagic ("%PDF-")
  createDraftAgreement
    extractAgreementTerms
      snapshotPdf (copy + base64) ; extractPdfText via unpdf (first 50 pages) = sourceText
      parseStructured(AGREEMENT_EXTRACTION_MODEL, whole PDF as input_file)  -- proposal only
      validateModelOutput: value checks (cents, >0, 3-letter code), clause in sourceText > verified, canApprove
    INSERT Agreement (status DRAFT, nullable term columns, clauses JSON, sourceText)
  201 { id, terms, unclearFields, unverifiedClauses, canApprove }

POST /api/contracts/:id/approve (JSON, human decision)
  ApprovalBodySchema > read draft > parseStoredTerms > resolveApproval (per term, + reduced < full)
  TRANSACTION
    UPDATE Agreement SET APPROVED ... WHERE id AND status = DRAFT   (0 rows > 409)
    INSERT Customer (name as submitted)
    INSERT Shipment (status APPROVED)
  200 { agreementId, customerId, shipmentId }

POST /api/shipments/:id/evidence (multipart "file")
  checkContentLength > checkCsvFileMeta (size <= 1 MiB)
  read shipment + agreement > uploadGate > toRatingAgreement
  decodeCsv (strict UTF-8, no NUL) > parseEvidenceCsv (PapaParse, Zod per row) > checkParsedEvidence
  rateShipment (one line per carton) > buildEvidencePersistence (UUID per RatedLine)
  TRANSACTION (timeout 15 s)
    UPDATE Shipment SET RATED WHERE id AND status = APPROVED   (0 rows > 409)
    INSERT Reading[] ; INSERT RatedLine[] ; INSERT Outbox[] (FULL and REDUCED only)
  201 { shipmentId, status: "RATED", counts, cartons, rejectedRows }
```

CSV rows: a row that fails validation (bad shape, `recorded_at` without an offset, non-decimal or negative `shock_g`, `tilted` not true/false/1/0, or a repeated carton and instant) is rejected with a reason. If the row has a `carton_id`, that carton is rated REVIEW and the upload continues. Rating per carton: no readings gives REVIEW; highest `shockG` strictly greater than `shockLimitG` gives REDUCED; otherwise any tilt with `tiltCounts` true gives REDUCED; otherwise FULL.

## 3. API

All errors are `{ "error": string }` unless shown otherwise. Every route answers 400 for an id that is not a UUID and 500 (`"Internal error."`) for unexpected errors.

| Method, path | Success | Errors | Request | Response |
|---|---|---|---|---|
| `POST /api/contracts` | 201 | 400 no multipart form, no `file` field, empty file, not a PDF (declared type or magic bytes); 413 over 4 MB (Content-Length or file size); 502 PDF text extraction or model call failed; 500 | multipart, `file` = PDF | `{ id, terms, unclearFields, unverifiedClauses, canApprove }`; each term `{ value, clause, status: "found"\|"unclear", verified, problem? }`, rates in integer cents |
| `GET /api/contracts/:id` | 200 | 404 not found; 500 stored clauses unreadable | none | `{ id, status, terms, unclearFields, canApprove, approvedAt (ISO UTC or null), shipmentId (null until approved) }` |
| `POST /api/contracts/:id/approve` | 200 | 400 invalid JSON or body (message lists Zod issues), including a currency other than `"USD"` (`currency: Only USD agreements can be approved in this version.`); 404 not found; 409 already approved (including a lost race); 422 `{ problems: string[] }` from resolveApproval; 500 stored clauses unreadable | JSON `{ customerName (1 to 120 chars, trimmed), currency "USD" only (exact, case-sensitive), fullRateCents int 1..1,000,000, reducedRateCents int 1..1,000,000, shockLimitG >0..1000, tiltCounts bool, clauses?: { <term>?: string } }`; unknown keys stripped | `{ agreementId, customerId, shipmentId }` |
| `POST /api/shipments/:id/evidence` | 201 | 400 no multipart form, no `file` field, empty file; 413 over 1 MiB; 404 shipment not found; 409 agreement not approved, or evidence already uploaded; 422 `{ error, rows? }` file rejected (see section 4); 500 approved agreement missing rating terms | multipart, `file` = CSV with header `carton_id,recorded_at,shock_g,tilted` (extra columns ignored) | `{ shipmentId, status: "RATED", counts: { full, reduced, review }, cartons: [{ cartonId, result, reason }] sorted by cartonId, rejectedRows: [{ row, cartonId, reason }] }` |
| `GET /api/shipments/:id` | 200 | 404 not found; 500 | none | `{ id, status, agreementId, customerName, currency, rates: { fullRateCents, reducedRateCents }, counts, cartons }`; no invoice fields |

Order of checks on the evidence route: Content-Length, then UUID, then form, then size, then the shipment gate (404/409), then file content (422).

## 4. Invariants

| Invariant | Enforced in | Tested in |
|---|---|---|
| Approval is atomic and guarded: one approval per agreement, customer and shipment created with it | `agreements/service.ts` `approveAgreement`: interactive `$transaction`, `updateMany where { id, status: "DRAFT" }`, returns null on 0 rows | No automated test (see note) |
| A term needs a quoted clause that appears in the source text | `extract-agreement.ts` `buildTerm` / `clauseAppearsInText` (NFKC, quotes and dashes to ASCII, all whitespace removed, case kept) sets `verified` and `canApprove`; `resolve-approval.ts` `resolveTerm` keeps the draft clause only if found, verified and the value is unchanged, otherwise requires a pasted clause that matches `sourceText` | `extract-agreement.test.ts` (clause verification, whitespace matching, untrusted text); `resolve-approval.test.ts` |
| REVIEW cartons get a RatedLine but no Outbox row | `evidence/mappers.ts` `buildEvidencePersistence` (`meterFor` returns null for REVIEW); `rate-carton.ts` `rateShipment` forces REVIEW for any carton with a rejected row | `evidence/mappers.test.ts` ("gives REVIEW lines no outbox row", "no outbox rows when every carton is REVIEW"); `rate-carton.test.ts` |
| Shipment moves APPROVED to RATED in the same transaction as the inserts | `evidence/service.ts` `uploadEvidence`: `updateMany where { id, status: "APPROVED" }` first, inserts only if 1 row matched | No automated test (see note); gate logic in `mappers.test.ts` `uploadGate` |
| All-or-nothing on any file problem | Database: one transaction, so either all Readings, RatedLines and Outbox rows are saved or none. File: 422 with nothing saved for decode errors (`upload.ts` `decodeCsv`), file-level parse errors (empty, no data rows, over 5,000 rows, missing column, bad quoting), any row without a usable `carton_id`, a `carton_id` over 200 characters, or no cartons (`mappers.ts` `checkParsedEvidence`). A bad row that has a `carton_id` does not reject the file: the carton becomes REVIEW and the row appears in `rejectedRows`. | `upload.test.ts`, `parse-evidence-csv.test.ts`, `mappers.test.ts` (`checkParsedEvidence`) |
| Rating uses strictly greater than the limit | `rate-carton.ts` `rateCarton`: `highestShockG > agreement.shockLimitG` | `rate-carton.test.ts` ("stays FULL when the shock is exactly at the limit") |

Note: the two transaction invariants were verified manually with curl against the Neon database on 10 December 2026. A double approve returned 409 with no extra rows; an evidence upload created 8 rated lines and 7 outbox rows; a second upload returned 409. They have no automated test.

## 5. Handoff contract to billing

- After a successful evidence upload the shipment is `RATED` and has one `Outbox` row per FULL or REDUCED `RatedLine`: `ratedLineId`, `meter` (`FULL` or `REDUCED`), `quantity` 1, `sentAt` null, `error` null. REVIEW lines have no Outbox row and must not be billed.
- `RatedLine.id` (a UUID) is the idempotency key and must be the Stripe meter event identifier. Do not use `Outbox.id`.
- A shipment where every carton is REVIEW reaches `RATED` with zero Outbox rows. Billing must handle that case.
- Rates and currency are on the approved `Agreement` (`fullRateCents`, `reducedRateCents`, `currency`); they are non-null once `status` is `APPROVED`.
- Billing must update: `Outbox.sentAt` (or `Outbox.error` on failure) per row, and `Shipment.status` from `RATED` onwards (`METERED`, `INVOICED`, `PAID`, `FAILED`). This half never writes those.
- Stripe customer name: `Customer.name` holds the real business name. When billing creates the Stripe customer in the shared account, it must prefix the name with `arrivewhole-` (AGENTS.md).
- Currency: `ApprovalBodySchema` accepts only `"USD"`, so every approved `Agreement` has `currency` `USD`, matching billing's USD requirement (FR7). A non-USD body gets 400 before any database read.

## 6. Known limitations

- No authentication or rate limiting. Anyone who knows an id can approve an agreement or upload evidence.
- Any failure inside extraction returns 502 with one generic message: an unparseable PDF, a failed or refused model call, an incomplete response, or a missing `OPENAI_API_KEY`. The cause is only in the server log.
- Extraction depends on one constant, `AGREEMENT_EXTRACTION_MODEL` in `extract-agreement.ts`, with reasoning effort `"none"`.
- Clause text is extracted from the first 50 pages only, but the whole PDF is sent to the model. A clause quoted from page 51 or later fails verification.
- The PDF must be declared as `application/pdf`; a client that sends `application/octet-stream` gets 400.
- A missing or non-numeric Content-Length header passes the early check, so the multipart body is read into memory before the file size check runs.
- REVIEW cartons cannot be resolved later: there is no route to re-rate or correct a shipment once it is `RATED`.
- Currency is restricted to USD for the MVP: `ApprovalBodySchema` accepts only `"USD"`, and any other value gets 400. Submitting USD against a draft whose extracted currency is another code or unclear still needs a pasted clause from the agreement that supports it (`resolveApproval`).
- Extraction still accepts any 3-letter currency code, so a non-USD draft can show `canApprove: true` in the `POST /api/contracts` and `GET /api/contracts/:id` responses and then receive 400 on approve. The approval screen must show that 400 message to the reviewer.
- `maxDuration` (60 s and 30 s) is enforced only on Vercel. The evidence transaction timeout is 15 s, sized for 5,000 rows (up to 15,000 inserts).
- No service-level or route-level tests; the transaction behaviour is covered only by the manual check in section 4.
