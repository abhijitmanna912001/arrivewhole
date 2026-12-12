"use client"

import {
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
  type ReactNode,
  type SubmitEvent,
} from "react"
import { flushSync } from "react-dom"
import Link from "next/link"
import { useRouter } from "next/navigation"

import {
  TERM_KEYS,
  TERM_LABELS,
  TermRow,
  draftTermState,
  enteredValue,
  initialDraft,
  isPersonEntered,
  isVerifiedTerm,
  termFocusId,
  type TermDraft,
  type TermErrors,
  type TermKey,
  type TermsView,
} from "@/components/agreements/term-row"
import { ApiErrorAlert, type AlertText } from "@/components/api-error-alert"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { SimulatedBadge } from "@/components/ui/simulated-badge"
import { Skeleton } from "@/components/ui/skeleton"
import { fetchApi, type FetchApiFailure } from "@/lib/fetch-api"
import type { AgreementView } from "@/modules/agreements/mappers"

// Screen 2: review the extracted terms and approve them (docs/LLD-ui.md
// section 6). GET /api/contracts/:id, then POST /api/contracts/:id/approve,
// then open /shipments/{shipmentId} from the 200 body.

/** 200 body of POST /api/contracts/:id/approve (app/api/contracts/[id]/approve/route.ts). */
type ApproveResponse = { agreementId: string; customerId: string; shipmentId: string }

/** The request body. Exactly the keys ApprovalBodySchema accepts. */
type ApprovalRequest = {
  customerName: string
  currency: string
  fullRateCents: number
  reducedRateCents: number
  shockLimitG: number
  tiltCounts: boolean
  clauses: Partial<Record<TermKey, string>>
}

type LoadState =
  | { kind: "loading" }
  | { kind: "failed"; failure: FetchApiFailure }
  | { kind: "loaded"; view: AgreementView }

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Enough of a shape check that rendering cannot crash on a cut-off body. */
function isAgreementView(body: unknown): body is AgreementView {
  if (!isObject(body) || typeof body.id !== "string") return false
  if (body.status !== "DRAFT" && body.status !== "APPROVED") return false
  const { terms } = body
  return isObject(terms) && TERM_KEYS.every((key) => isObject(terms[key]))
}

/** A 2xx the screen cannot use, shown with the common fallback text. */
function unusableSuccess(status: number, body: unknown): FetchApiFailure {
  return { kind: "error", status, code: null, message: null, body }
}

async function fetchAgreement(
  agreementId: string,
  signal: AbortSignal | undefined
): Promise<Exclude<LoadState, { kind: "loading" }>> {
  const result = await fetchApi(`/api/contracts/${encodeURIComponent(agreementId)}`, { signal })
  if (result.kind !== "ok") return { kind: "failed", failure: result }
  if (!isAgreementView(result.body)) {
    return { kind: "failed", failure: unusableSuccess(result.status, result.body) }
  }
  return { kind: "loaded", view: result.body }
}

/** Titles for the errors GET /api/contracts/:id documents. */
function loadErrorText(failure: Extract<FetchApiFailure, { kind: "error" }>): AlertText | null {
  const { status, message } = failure
  if (message === null) return null
  if (status === 400) return { title: "This link is not valid", description: message }
  if (status === 404) return { title: "Agreement not found", description: message }
  return null
}

/** Titles for the errors POST /api/contracts/:id/approve documents (422 is a list, see below). */
function approveErrorText(failure: Extract<FetchApiFailure, { kind: "error" }>): AlertText | null {
  const { status, message } = failure
  if (message === null) return null
  if (status === 400) {
    if (message === "The id must be a UUID.") {
      return { title: "This link is not valid", description: message }
    }
    if (message.startsWith("Invalid request body.")) {
      return { title: "Check the terms", description: message }
    }
    return { title: "The terms could not be sent", description: message }
  }
  if (status === 404) return { title: "Agreement not found", description: message }
  if (status === 409) return { title: "Already approved", description: message }
  return null
}

function errorTextFor(
  failure: FetchApiFailure,
  describe: (failure: Extract<FetchApiFailure, { kind: "error" }>) => AlertText | null
): AlertText | null {
  return failure.kind === "error" ? describe(failure) : null
}

/** The 422 `problems` texts, only when the body has them as strings. */
function readProblems(body: unknown): string[] | null {
  if (!isObject(body) || !Array.isArray(body.problems)) return null
  const problems = body.problems.filter((p): p is string => typeof p === "string")
  return problems.length > 0 ? problems : null
}

// ---------------------------------------------------------------------------
// Client checks and the request body. Only what is needed to build a
// well-formed body: ranges, the USD rule, reduced below full and clause
// matching stay with the API.
// ---------------------------------------------------------------------------

const ENTER_A_VALUE = "Enter a value."
const PASTE_THE_SENTENCE = "Paste the sentence from the agreement that supports this value."

function valueError(key: TermKey, draft: TermDraft): string | undefined {
  if (key === "tiltCounts") return draft.tilt === null ? "Choose whether tilt counts." : undefined
  if (draft.text.trim() === "") return ENTER_A_VALUE
  if (enteredValue(key, draft) !== null) return undefined
  return key === "shockLimitG" ? "Enter a number such as 2.5." : "Enter an amount such as 12.50."
}

type FormCheck =
  | { ok: true; body: ApprovalRequest }
  | {
      ok: false
      termErrors: Partial<Record<TermKey, TermErrors>>
      customerError: string | null
      /** The first invalid field in page order. */
      first: { key: TermKey; field: "value" | "sentence" } | "customer"
    }

function checkForm(
  terms: TermsView,
  drafts: Record<TermKey, TermDraft>,
  customerName: string
): FormCheck {
  const termErrors: Partial<Record<TermKey, TermErrors>> = {}
  let first: Extract<FormCheck, { ok: false }>["first"] | null = null
  const values: Partial<Record<TermKey, string | number | boolean>> = {}
  const clauses: Partial<Record<TermKey, string>> = {}

  for (const key of TERM_KEYS) {
    const term = terms[key]
    const draft = drafts[key]
    if (!isPersonEntered(key, term, draft)) {
      // Verified and unchanged: send the extracted value and no clause.
      values[key] = term.value as string | number | boolean
      continue
    }
    const errors: TermErrors = {}
    errors.value = valueError(key, draft)
    if (draft.sentence.trim() === "") errors.sentence = PASTE_THE_SENTENCE
    if (errors.value || errors.sentence) {
      termErrors[key] = errors
      first ??= { key, field: errors.value ? "value" : "sentence" }
      continue
    }
    values[key] = enteredValue(key, draft) as string | number | boolean
    // The API trims the sentence and checks it against the agreement text.
    clauses[key] = draft.sentence
  }

  const customerError = customerName.trim() === "" ? ENTER_A_VALUE : null
  if (first !== null || customerError !== null) {
    return { ok: false, termErrors, customerError, first: first ?? "customer" }
  }

  // Every key is set and of the right type: each term was either verified
  // (non-null stored value) or passed valueError above.
  return {
    ok: true,
    body: {
      customerName,
      currency: values.currency as string,
      fullRateCents: values.fullRateCents as number,
      reducedRateCents: values.reducedRateCents as number,
      shockLimitG: values.shockLimitG as number,
      tiltCounts: values.tiltCounts as boolean,
      clauses,
    },
  }
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

const approvedAtFormat = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
})

function formatUtc(iso: string | null): string | null {
  if (iso === null) return null
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : approvedAtFormat.format(date)
}

function AgreementReview({ agreementId }: { agreementId: string }) {
  const [load, setLoad] = useState<LoadState>({ kind: "loading" })
  // The 409 "already approved" alert, kept above the approved view after the repeat GET.
  const [notice, setNotice] = useState<FetchApiFailure | null>(null)
  const noticeRef = useRef<HTMLDivElement>(null)
  // Aborted on unmount, so in-flight requests are cancelled when the user leaves.
  const lifetime = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    void fetchAgreement(agreementId, controller.signal).then((next) => {
      if (!controller.signal.aborted) setLoad(next)
    })
    return () => controller.abort()
  }, [agreementId])

  async function handleAlreadyApproved(failure: FetchApiFailure) {
    const signal = lifetime.current?.signal
    flushSync(() => {
      setNotice(failure)
      setLoad({ kind: "loading" })
    })
    noticeRef.current?.focus()
    // A new GET, not a repeat of the approval.
    const next = await fetchAgreement(agreementId, signal)
    if (signal?.aborted) return
    setLoad(next)
  }

  return (
    <div className="flex flex-col gap-6">
      {notice ? (
        <ApiErrorAlert
          ref={noticeRef}
          failure={notice}
          errorText={errorTextFor(notice, approveErrorText)}
        />
      ) : null}
      {load.kind === "loading" ? <ReviewSkeleton /> : null}
      {load.kind === "failed" ? <LoadFailure failure={load.failure} /> : null}
      {load.kind === "loaded" && load.view.status === "APPROVED" ? (
        <ApprovedAgreement view={load.view} />
      ) : null}
      {load.kind === "loaded" && load.view.status === "DRAFT" ? (
        <DraftReview view={load.view} onAlreadyApproved={handleAlreadyApproved} />
      ) : null}
    </div>
  )
}

function ReviewSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-6">
      <span className="sr-only">Loading the agreement.</span>
      <Skeleton className="h-8 w-48" />
      <ul className="divide-y divide-rule border-y border-rule">
        {TERM_KEYS.map((key) => (
          <li key={key} className="grid gap-4 py-6 md:grid-cols-2 md:gap-10">
            <div className="flex flex-col gap-3">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-5 w-48" />
            </div>
            <Skeleton className="h-16 w-full" />
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-8 w-full sm:max-w-md" />
      </div>
    </div>
  )
}

function UploadLink() {
  return (
    <p>
      <Link href="/upload" className="underline underline-offset-4">
        Upload an agreement
      </Link>
    </p>
  )
}

function LoadFailure({ failure }: { failure: FetchApiFailure }) {
  const linkToUpload = failure.kind === "error" && (failure.status === 400 || failure.status === 404)
  return (
    <div className="flex flex-col gap-3">
      <ApiErrorAlert failure={failure} errorText={errorTextFor(failure, loadErrorText)} />
      {linkToUpload ? <UploadLink /> : null}
    </div>
  )
}

function TermsSection({ headingId, children }: { headingId: string; children: ReactNode }) {
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="rule-double text-xl">
        Terms
      </h2>
      <ul className="divide-y divide-rule border-b border-rule">{children}</ul>
    </section>
  )
}

function ApprovedAgreement({ view }: { view: AgreementView }) {
  const id = useId()
  const approvedAt = formatUtc(view.approvedAt)
  const currencyCode = view.terms.currency.value

  return (
    <div className="flex flex-col gap-8">
      <TermsSection headingId={`${id}-terms`}>
        {TERM_KEYS.map((key) => (
          <TermRow
            key={key}
            mode="approved"
            termKey={key}
            term={view.terms[key]}
            currencyCode={currencyCode}
          />
        ))}
      </TermsSection>
      <div className="flex flex-col gap-4">
        <p>
          Approved
          {approvedAt ? (
            <>
              {" "}
              <time dateTime={view.approvedAt ?? undefined} className="font-mono tabular-nums">
                {approvedAt}
              </time>{" "}
              UTC
            </>
          ) : null}
        </p>
        {view.shipmentId ? (
          <div>
            <Button asChild className="w-full sm:w-auto">
              <Link href={`/shipments/${encodeURIComponent(view.shipmentId)}`}>
                Continue to evidence
              </Link>
            </Button>
          </div>
        ) : (
          <Alert>
            <AlertTitle>No shipment found for this agreement.</AlertTitle>
          </Alert>
        )}
      </div>
    </div>
  )
}

type ApproveAlert =
  | { kind: "failure"; failure: FetchApiFailure }
  | { kind: "problems"; problems: string[] }

/**
 * A reading aid above the terms. "From the agreement" is the extraction result
 * and never changes while editing; "Your draft" follows what is filled in now.
 * It decides nothing: the Approve checks and the API still validate the form.
 */
function DraftSummary({
  idPrefix,
  terms,
  drafts,
}: {
  idPrefix: string
  terms: TermsView
  drafts: Record<TermKey, TermDraft>
}) {
  const headingId = `${idPrefix}-summary`
  const verifiedCount = TERM_KEYS.filter((key) => isVerifiedTerm(terms[key])).length
  const unclearCount = TERM_KEYS.length - verifiedCount
  const states = TERM_KEYS.map((key) => ({ key, state: draftTermState(key, terms[key], drafts[key]) }))
  const awaiting = states.filter(({ state }) => state === "awaiting").map(({ key }) => key)
  const entered = states.filter(({ state }) => state === "entered").length
  const edited = states.filter(({ state }) => state === "edited").length

  function goToTerm(key: TermKey) {
    const field = document.getElementById(termFocusId(idPrefix, key, "value"))
    if (!field) return
    // Centred, so the sticky top bar never covers the field.
    field.scrollIntoView({ block: "center" })
    field.focus({ preventScroll: true })
  }

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-4">
      <h2 id={headingId} className="rule-double text-xl">
        Summary
      </h2>
      <dl className="grid gap-x-10 gap-y-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <dt className="text-sm text-ink-muted">From the agreement</dt>
          <dd>
            <span className="font-mono tabular-nums">{verifiedCount}</span> of{" "}
            <span className="font-mono tabular-nums">{TERM_KEYS.length}</span> terms extracted and
            verified, <span className="font-mono tabular-nums">{unclearCount}</span> unclear
          </dd>
        </div>
        <div className="flex flex-col gap-1">
          <dt className="text-sm text-ink-muted">Your draft</dt>
          <dd>
            <span className="font-mono tabular-nums">{awaiting.length}</span> awaiting your input
            {entered > 0 ? (
              <>
                , <span className="font-mono tabular-nums">{entered}</span> entered by you
              </>
            ) : null}
            {edited > 0 ? (
              <>
                , <span className="font-mono tabular-nums">{edited}</span> verified value
                {edited === 1 ? "" : "s"} changed by you
              </>
            ) : null}
          </dd>
        </div>
      </dl>
      {awaiting.length > 0 ? (
        <nav aria-label="Terms awaiting your input" className="flex flex-col gap-2">
          <p className="text-sm text-ink-muted">Go to a term that still needs a value and a supporting sentence:</p>
          <ul className="flex flex-wrap gap-2">
            {awaiting.map((key) => (
              <li key={key}>
                <Button type="button" variant="outline" onClick={() => goToTerm(key)}>
                  {TERM_LABELS[key]}
                </Button>
              </li>
            ))}
          </ul>
        </nav>
      ) : null}
      <p className="max-w-prose text-sm text-ink-muted">
        This summary only counts what is filled in. Every value and sentence is still checked when you approve.
      </p>
    </section>
  )
}

function initialDrafts(terms: TermsView): Record<TermKey, TermDraft> {
  return {
    currency: initialDraft("currency", terms.currency),
    fullRateCents: initialDraft("fullRateCents", terms.fullRateCents),
    reducedRateCents: initialDraft("reducedRateCents", terms.reducedRateCents),
    shockLimitG: initialDraft("shockLimitG", terms.shockLimitG),
    tiltCounts: initialDraft("tiltCounts", terms.tiltCounts),
  }
}

// The starting customer name for a draft: a synthetic example the person can
// change. Only the initial value of the field, so a typed name is never
// replaced. An approved agreement never shows this form.
const DEFAULT_SYNTHETIC_CUSTOMER = "Larkspur Table & Home LLC"

function DraftReview({
  view,
  onAlreadyApproved,
}: {
  view: AgreementView
  onAlreadyApproved: (failure: FetchApiFailure) => void
}) {
  const router = useRouter()
  const [drafts, setDrafts] = useState(() => initialDrafts(view.terms))
  const [termErrors, setTermErrors] = useState<Partial<Record<TermKey, TermErrors>>>({})
  const [customerName, setCustomerName] = useState(DEFAULT_SYNTHETIC_CUSTOMER)
  const [customerError, setCustomerError] = useState<string | null>(null)
  const [alert, setAlert] = useState<ApproveAlert | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [navigating, startNavigation] = useTransition()

  const alertRef = useRef<HTMLDivElement>(null)
  const lifetime = useRef<AbortController | null>(null)

  const id = useId()
  const customerId = `${id}-customer`
  const customerHelpId = `${customerId}-help`
  const customerErrorId = `${customerId}-error`

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [])

  const busy = submitting || navigating
  const currencyCode = view.terms.currency.value

  function updateDraft(key: TermKey, patch: Partial<Pick<TermDraft, "text" | "sentence" | "tilt">>) {
    setDrafts((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }))
    // Clear the error of the field that changed.
    setTermErrors((prev) => {
      const current = prev[key]
      if (!current) return prev
      const next = { ...current }
      if ("sentence" in patch) delete next.sentence
      if ("text" in patch || "tilt" in patch) delete next.value
      return { ...prev, [key]: next }
    })
  }

  function resetTerm(key: TermKey, editing: boolean) {
    setDrafts((prev) => ({ ...prev, [key]: { ...initialDraft(key, view.terms[key]), editing } }))
    setTermErrors((prev) => ({ ...prev, [key]: {} }))
  }

  function showAlert(next: ApproveAlert) {
    // flushSync renders the alert before focus moves to it.
    flushSync(() => {
      setSubmitting(false)
      setAlert(next)
    })
    alertRef.current?.focus()
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return

    const check = checkForm(view.terms, drafts, customerName)
    if (!check.ok) {
      // flushSync puts aria-invalid and the error texts in place before focus lands.
      flushSync(() => {
        setAlert(null)
        setTermErrors(check.termErrors)
        setCustomerError(check.customerError)
      })
      const focusId =
        check.first === "customer"
          ? customerId
          : termFocusId(id, check.first.key, check.first.field)
      document.getElementById(focusId)?.focus()
      return
    }

    const signal = lifetime.current?.signal
    setTermErrors({})
    setCustomerError(null)
    setAlert(null)
    setSubmitting(true)

    // Sent once per click. A failed approval is only repeated when the user clicks again.
    const result = await fetchApi(`/api/contracts/${encodeURIComponent(view.id)}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(check.body),
      signal,
    })
    if (signal?.aborted) return

    if (result.kind === "ok") {
      const shipmentId = (result.body as Partial<ApproveResponse> | null)?.shipmentId
      if (typeof shipmentId !== "string" || shipmentId === "") {
        showAlert({ kind: "failure", failure: unusableSuccess(result.status, result.body) })
        return
      }
      // In Next.js 16 router.push returns at once and runs as a transition. Its
      // pending state keeps the form busy until the next page renders.
      startNavigation(() => {
        setSubmitting(false)
        router.push(`/shipments/${encodeURIComponent(shipmentId)}`)
      })
      return
    }

    if (result.kind === "error" && result.status === 409) {
      setSubmitting(false)
      onAlreadyApproved(result)
      return
    }

    if (result.kind === "error" && result.status === 422) {
      const problems = readProblems(result.body)
      if (problems) {
        showAlert({ kind: "problems", problems })
        return
      }
    }

    showAlert({ kind: "failure", failure: result })
  }

  const customerDescribedBy = customerError
    ? `${customerHelpId} ${customerErrorId}`
    : customerHelpId

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-10">
      <DraftSummary idPrefix={id} terms={view.terms} drafts={drafts} />
      <TermsSection headingId={`${id}-terms`}>
        {TERM_KEYS.map((key) => (
          <TermRow
            key={key}
            mode="draft"
            termKey={key}
            term={view.terms[key]}
            currencyCode={currencyCode}
            idPrefix={id}
            draft={drafts[key]}
            errors={termErrors[key] ?? {}}
            busy={busy}
            onDraftChange={(patch) => updateDraft(key, patch)}
            onChangeValue={() => resetTerm(key, true)}
            onKeepExtracted={() => resetTerm(key, false)}
          />
        ))}
      </TermsSection>

      <section aria-labelledby={`${id}-approval`} className="flex flex-col gap-6">
        <h2 id={`${id}-approval`} className="rule-double text-xl">
          Approval
        </h2>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor={customerId}>Customer name</Label>
            <SimulatedBadge />
          </div>
          <p id={customerHelpId} className="text-sm text-ink-muted">
            Prefilled with a synthetic example. You can change it; use a synthetic name.
          </p>
          <Input
            id={customerId}
            value={customerName}
            onChange={(event) => {
              setCustomerName(event.currentTarget.value)
              setCustomerError(null)
            }}
            readOnly={busy}
            maxLength={120}
            autoComplete="off"
            aria-required="true"
            aria-invalid={customerError ? true : undefined}
            aria-describedby={customerDescribedBy}
            className="sm:max-w-md"
          />
          {customerError ? (
            <p id={customerErrorId} className="text-sm text-destructive">
              {customerError}
            </p>
          ) : null}
        </div>

        <div className="flex max-w-prose flex-col gap-1">
          <p>
            {view.canApprove
              ? "All terms were found and verified in the agreement."
              : "Fill in the terms marked Unclear before approving."}
          </p>
          <p className="text-ink-muted">
            Approving creates the shipment. Approved terms cannot be changed.
          </p>
        </div>

        {alert?.kind === "failure" ? (
          <ApiErrorAlert
            ref={alertRef}
            failure={alert.failure}
            errorText={errorTextFor(alert.failure, approveErrorText)}
          />
        ) : null}
        {alert?.kind === "problems" ? (
          <Alert ref={alertRef} variant="destructive" tabIndex={-1}>
            <AlertTitle>The terms could not be approved</AlertTitle>
            <AlertDescription>
              <ul className="list-disc pl-5">
                {alert.problems.map((problem, index) => (
                  <li key={`${index}-${problem}`}>{problem}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}

        <div>
          <Button type="submit" disabled={busy} className="w-full sm:w-auto">
            {busy ? "Approving…" : "Approve terms"}
          </Button>
        </div>
      </section>
    </form>
  )
}

export { AgreementReview }
