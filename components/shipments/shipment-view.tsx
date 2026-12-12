"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { flushSync } from "react-dom"
import Link from "next/link"

import { ApiErrorAlert, type AlertText } from "@/components/api-error-alert"
import { AgreementClause } from "@/components/shipments/agreement-clause"
import { CartonTable } from "@/components/shipments/carton-table"
import { EvidenceUpload } from "@/components/shipments/evidence-upload"
import { PhotographicEvidence } from "@/components/shipments/photographic-evidence"
import { RejectedRowsTable } from "@/components/shipments/rejected-rows-table"
import { ResultCounts } from "@/components/shipments/result-counts"
import { StepIndicator } from "@/components/step-indicator"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { SimulatedBadge } from "@/components/ui/simulated-badge"
import { Skeleton } from "@/components/ui/skeleton"
import { BILLING_STATUS_EVENT, flowPosition } from "@/lib/billing-display"
import { formatAmount } from "@/lib/display-amounts"
import { fetchApi, type FetchApiFailure } from "@/lib/fetch-api"
import type { ShipmentView as ShipmentViewType, UploadResponse } from "@/modules/evidence/mappers"

type LoadState =
  | { kind: "loading" }
  | { kind: "failed"; failure: FetchApiFailure }
  | { kind: "loaded"; view: ShipmentViewType }

const RATED_STATUSES = new Set<ShipmentViewType["status"]>([
  "RATED",
  "METERED",
  "INVOICED",
  "PAID",
  "FAILED",
])

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isShipmentView(body: unknown): body is ShipmentViewType {
  if (!isObject(body) || typeof body.id !== "string" || typeof body.agreementId !== "string") {
    return false
  }
  if (
    !["DRAFT", "APPROVED", "RATED", "METERED", "INVOICED", "PAID", "FAILED"].includes(
      String(body.status)
    )
  ) {
    return false
  }
  return (
    typeof body.customerName === "string" &&
    isObject(body.rates) &&
    isObject(body.counts) &&
    Array.isArray(body.cartons)
  )
}

function unusableSuccess(status: number, body: unknown): FetchApiFailure {
  return { kind: "error", status, code: null, message: null, body }
}

async function fetchShipment(
  shipmentId: string,
  signal: AbortSignal | undefined
): Promise<Exclude<LoadState, { kind: "loading" }>> {
  const result = await fetchApi(`/api/shipments/${encodeURIComponent(shipmentId)}`, { signal })
  if (result.kind !== "ok") return { kind: "failed", failure: result }
  if (!isShipmentView(result.body)) {
    return { kind: "failed", failure: unusableSuccess(result.status, result.body) }
  }
  return { kind: "loaded", view: result.body }
}

function loadErrorText(failure: Extract<FetchApiFailure, { kind: "error" }>): AlertText | null {
  if (failure.message === null) return null
  if (failure.status === 400) {
    return { title: "This link is not valid", description: failure.message }
  }
  if (failure.status === 404) {
    return { title: "Shipment not found", description: failure.message }
  }
  return null
}

function ShipmentSkeleton() {
  return (
    <div aria-busy="true" className="mt-6 flex flex-col gap-8">
      <span className="sr-only">Loading the shipment.</span>
      <div className="grid gap-4 sm:grid-cols-3">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
      <Skeleton className="h-56 w-full" />
    </div>
  )
}

function LoadFailure({ failure }: { failure: FetchApiFailure }) {
  const linkToUpload = failure.kind === "error" && (failure.status === 400 || failure.status === 404)
  return (
    <div className="mt-6 flex flex-col gap-3">
      <ApiErrorAlert
        failure={failure}
        errorText={failure.kind === "error" ? loadErrorText(failure) : null}
      />
      {linkToUpload ? (
        <p>
          <Link href="/upload" className="underline underline-offset-4">
            Upload an agreement
          </Link>
        </p>
      ) : null}
    </div>
  )
}

function ShipmentSummary({ view }: { view: ShipmentViewType }) {
  return (
    <section aria-labelledby="shipment-summary-heading" className="mt-6">
      <h2 id="shipment-summary-heading" className="sr-only">
        Shipment summary
      </h2>
      <dl className="grid gap-x-8 gap-y-5 border-y border-rule py-5 sm:grid-cols-3">
        <div className="flex flex-col gap-1">
          <dt className="text-sm text-ink-muted">Customer</dt>
          <dd className="flex flex-wrap items-center gap-2">
            <span>{view.customerName}</span>
            <SimulatedBadge />
          </dd>
        </div>
        <div className="flex flex-col gap-1">
          <dt className="text-sm text-ink-muted">Full rate per carton</dt>
          <dd className="font-mono tabular-nums">{formatAmount(view.rates.fullRateCents)}</dd>
        </div>
        <div className="flex flex-col gap-1">
          <dt className="text-sm text-ink-muted">Reduced rate per carton</dt>
          <dd className="font-mono tabular-nums">{formatAmount(view.rates.reducedRateCents)}</dd>
        </div>
      </dl>
      <p className="mt-3">
        <Link
          href={`/agreements/${encodeURIComponent(view.agreementId)}`}
          className="underline underline-offset-4"
        >
          View agreement
        </Link>
      </p>
    </section>
  )
}

// In-page links to the sections below. A section that has nothing to show yet
// (Results and Billing before the evidence is rated) is listed as text, not as
// a link. The headings carry scroll-mt so the sticky top bar never covers
// them, and tabIndex -1 so following a link moves keyboard focus there.
const SECTION_LINK =
  "inline-flex min-h-11 items-center underline underline-offset-4 sm:min-h-8"
const SECTION_HEADING = "scroll-mt-20 outline-none"

function SectionNav({ rated }: { rated: boolean }) {
  const later = [
    { id: "results-heading", label: "Results" },
    { id: "billing-heading", label: "Billing" },
  ]
  return (
    <nav aria-label="Shipment sections" className="-my-4">
      <ul className="flex flex-wrap items-center gap-x-6 gap-y-1">
        <li>
          <a href="#evidence-heading" className={SECTION_LINK}>
            Evidence
          </a>
        </li>
        {later.map(({ id, label }) => (
          <li key={id}>
            {rated ? (
              <a href={`#${id}`} className={SECTION_LINK}>
                {label}
              </a>
            ) : (
              <span className="inline-flex min-h-11 items-center text-ink-muted sm:min-h-8">
                {label}
                <span className="ml-1 text-sm">(after the evidence is rated)</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    </nav>
  )
}

type Props = {
  shipmentId: string
  billingSlot: ReactNode
}

function ShipmentView({ shipmentId, billingSlot }: Props) {
  const [load, setLoad] = useState<LoadState>({ kind: "loading" })
  // Undefined after GET; an array exists only for the immediate 201 response.
  const [rejectedRows, setRejectedRows] = useState<UploadResponse["rejectedRows"] | undefined>()
  const [notice, setNotice] = useState<FetchApiFailure | null>(null)
  const lifetime = useRef<AbortController | null>(null)
  const noticeRef = useRef<HTMLDivElement>(null)
  const resultsRef = useRef<HTMLElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    void fetchShipment(shipmentId, controller.signal).then((next) => {
      if (!controller.signal.aborted) setLoad(next)
    })
    return () => controller.abort()
  }, [shipmentId])

  // BillingPanel announces that the stored status it reads has changed (for
  // example to PAID after the verified webhook). This view then re-reads the
  // status from its own API and keeps everything else as it is. The event is
  // only a signal: the status always comes from the GET, never from the event.
  useEffect(() => {
    function handleBillingStatus(event: Event) {
      const detail = (event as CustomEvent<{ shipmentId?: unknown }>).detail
      if (detail?.shipmentId !== shipmentId) return
      const signal = lifetime.current?.signal
      void fetchShipment(shipmentId, signal).then((next) => {
        if (signal?.aborted || next.kind !== "loaded") return
        setLoad((previous) =>
          previous.kind === "loaded"
            ? { kind: "loaded", view: { ...previous.view, status: next.view.status } }
            : previous
        )
      })
    }
    window.addEventListener(BILLING_STATUS_EVENT, handleBillingStatus)
    return () => window.removeEventListener(BILLING_STATUS_EVENT, handleBillingStatus)
  }, [shipmentId])

  function handleRated(response: UploadResponse) {
    if (load.kind !== "loaded") return
    flushSync(() => {
      setNotice(null)
      setRejectedRows(response.rejectedRows)
      setLoad({
        kind: "loaded",
        view: {
          ...load.view,
          status: response.status,
          counts: response.counts,
          cartons: response.cartons,
        },
      })
    })
    resultsRef.current?.focus()
  }

  async function handleAlreadyUploaded(failure: FetchApiFailure) {
    const signal = lifetime.current?.signal
    flushSync(() => {
      setNotice(failure)
      setRejectedRows(undefined)
      setLoad({ kind: "loading" })
    })
    noticeRef.current?.focus()
    const next = await fetchShipment(shipmentId, signal)
    if (signal?.aborted) return
    setLoad(next)
  }

  const rated = load.kind === "loaded" && RATED_STATUSES.has(load.view.status)
  // Steps 1 to 4 are complete once the evidence is rated and Billing is
  // current; every step is complete only for the stored status PAID.
  const position = load.kind === "loaded" ? flowPosition(load.view.status) : flowPosition("")

  return (
    <>
      <StepIndicator current={position.current} allCompleted={position.allCompleted} />
      <h1 className="mt-8 text-3xl">Shipment</h1>

      {notice ? (
        <div className="mt-6">
          <ApiErrorAlert
            ref={noticeRef}
            failure={notice}
            errorText={{
              title: "Already uploaded",
              description: "Evidence has already been uploaded for this shipment.",
            }}
          />
        </div>
      ) : null}

      {load.kind === "loading" ? <ShipmentSkeleton /> : null}
      {load.kind === "failed" ? <LoadFailure failure={load.failure} /> : null}
      {load.kind === "loaded" ? (
        <div className="flex flex-col gap-10">
          <ShipmentSummary view={load.view} />
          <SectionNav rated={rated} />

          <section aria-labelledby="evidence-heading" className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center gap-3">
              <h2
                id="evidence-heading"
                tabIndex={-1}
                className={`rule-double flex-1 text-xl ${SECTION_HEADING}`}
              >
                Evidence
              </h2>
              <SimulatedBadge />
            </div>
            <div className="flex max-w-prose flex-col gap-1 text-sm text-ink-muted">
              <p>
                The submitted logger readings are evaluated against the approved commercial
                agreement. They provide evidence of handling conditions, not independent proof of
                physical damage or authenticity.
              </p>
              <p>This version does not authenticate the source of an uploaded CSV.</p>
            </div>
            {load.view.status === "DRAFT" ? (
              <Alert>
                <AlertTitle>The agreement for this shipment is not approved yet.</AlertTitle>
                <AlertDescription>
                  <Link href={`/agreements/${encodeURIComponent(load.view.agreementId)}`}>
                    View agreement
                  </Link>
                </AlertDescription>
              </Alert>
            ) : null}
            {load.view.status === "APPROVED" ? (
              <EvidenceUpload
                shipmentId={load.view.id}
                agreementId={load.view.agreementId}
                onRated={handleRated}
                onAlreadyUploaded={handleAlreadyUploaded}
              />
            ) : null}
            {RATED_STATUSES.has(load.view.status) ? (
              <p>Evidence has been uploaded for this shipment. It can be uploaded only once.</p>
            ) : null}
            {/* Optional, browser-only, and independent of the CSV. The key ties it to this shipment. */}
            <PhotographicEvidence key={load.view.id} />
          </section>

          <section
            ref={resultsRef}
            tabIndex={-1}
            aria-labelledby="results-heading"
            className="flex flex-col gap-6"
          >
            <div className="flex flex-wrap items-center gap-3">
              <h2
                id="results-heading"
                tabIndex={-1}
                className={`rule-double flex-1 text-xl ${SECTION_HEADING}`}
              >
                Results
              </h2>
              <SimulatedBadge />
            </div>
            {!rated ? (
              <p>No evidence uploaded yet. Upload the logger CSV to rate the cartons.</p>
            ) : (
              <>
                <ResultCounts
                  counts={load.view.counts}
                  rates={load.view.rates}
                  currency={load.view.currency}
                  rejectedRowsCount={rejectedRows?.length ?? null}
                />
                <AgreementClause agreementId={load.view.agreementId} />
                <CartonTable cartons={load.view.cartons} rates={load.view.rates} />
                {rejectedRows && rejectedRows.length > 0 ? (
                  <div className="flex flex-col gap-3">
                    <Alert>
                      <AlertTitle>Some rows were rejected</AlertTitle>
                      <AlertDescription>
                        These rows were not used. Their cartons are rated Review and are not billed.
                      </AlertDescription>
                    </Alert>
                    <RejectedRowsTable rows={rejectedRows} />
                  </div>
                ) : null}
                {rejectedRows === undefined ? (
                  <p className="text-sm text-ink-muted">
                    Rejected rows are returned only right after upload. They are not stored.
                  </p>
                ) : null}
              </>
            )}
          </section>

          <section aria-labelledby="billing-heading" className="flex flex-col gap-5">
            <h2
              id="billing-heading"
              tabIndex={-1}
              className={`rule-double text-xl ${SECTION_HEADING}`}
            >
              Billing
            </h2>
            {rated ? billingSlot : <p>Billing starts after the evidence is rated.</p>}
          </section>
        </div>
      ) : null}
    </>
  )
}

export { ShipmentView }
