"use client"

// BillingPanel (docs/LLD-billing.md section 17; docs/LLD-ui.md section 8).
// Owned by Garvit. The host page passes only `shipmentId` and reads nothing
// back. It reads GET /api/shipments/:id/billing (database only) and calls the
// billing POSTs only when the operator clicks; a POST repeats only to continue
// the step that click started. Nothing calls Stripe on mount or reload.
//
// PAID and FAILED are shown only from the stored status, which only a verified
// payment webhook sets. Amounts use formatCents; nothing here computes money
// beyond showing the view's values.
import * as React from "react"
import Link from "next/link"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { SimulatedBadge } from "@/components/ui/simulated-badge"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  ACTION_HINTS,
  BILLING_STATUS_EVENT,
  LIMITS,
  actionButton,
  billingSteps,
  classifyResponse,
  describeError,
  formatElapsed,
  paymentStamp,
  phaseFromState,
  progressText,
  retryDelayMs,
  reviewReasonText,
  type ActionButton,
  type ApiResult,
  type ErrorDisplay,
  type ProgressPhase,
} from "@/lib/billing-display"
import { formatCents } from "@/lib/utils"
import type { BillingView } from "@/modules/billing/billing-view"

type Action = ActionButton["action"]

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function callApi(url: string, signal: AbortSignal, init?: RequestInit): Promise<ApiResult> {
  try {
    const response = await fetch(url, { cache: "no-store", ...init, signal })
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      body = null
    }
    return classifyResponse(response.status, body)
  } catch {
    return { kind: "network" }
  }
}

/** Rates come from the view (the approved agreement); null shows a dash. */
function money(cents: number | null): string {
  return cents === null ? "—" : formatCents(cents)
}

function lineAmount(count: number, rate: number | null): string {
  return rate === null ? "—" : formatCents(count * rate)
}

function errorOf(result: ApiResult): ErrorDisplay | null {
  return result.kind === "ok" ? null : describeError(result)
}

export function BillingPanel({ shipmentId }: { shipmentId: string }) {
  const [view, setView] = React.useState<BillingView | null>(null)
  const [loadError, setLoadError] = React.useState<ErrorDisplay | null>(null)
  const [actionError, setActionError] = React.useState<ErrorDisplay | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [waitingForCard, setWaitingForCard] = React.useState(false)
  const [offerSendAgain, setOfferSendAgain] = React.useState(false)
  // What the panel is waiting for, set only from a sent request or a server
  // answer, and when the wait began. Shown with the elapsed time below.
  const [progress, setProgress] = React.useState<{ phase: ProgressPhase; startedAt: number } | null>(null)
  const [elapsedMs, setElapsedMs] = React.useState(0)
  const lastStatusRef = React.useRef<string | null>(null)
  const controllerRef = React.useRef<AbortController | null>(null)
  const headingId = React.useId()
  const base = `/api/shipments/${encodeURIComponent(shipmentId)}`

  const signal = () => {
    if (!controllerRef.current) controllerRef.current = new AbortController()
    return controllerRef.current.signal
  }

  const refresh = React.useCallback(async (): Promise<BillingView | null> => {
    const result = await callApi(`${base}/billing`, signal())
    if (result.kind === "ok") {
      setView(result.body as BillingView)
      setLoadError(null)
      return result.body as BillingView
    }
    setLoadError(errorOf(result))
    return null
  }, [base])

  /** GET every 1.5 s, up to 5 minutes, until `done` says stop. GET never moves work forward. */
  const pollView = React.useCallback(
    async (done: (v: BillingView) => boolean) => {
      const until = Date.now() + LIMITS.pollForMs
      while (Date.now() < until && !signal().aborted) {
        const current = await refresh()
        if (current && done(current)) return
        await sleep(LIMITS.readPollEveryMs, signal())
      }
    },
    [refresh],
  )

  /** Starts a wait, or moves it to a new phase while keeping when it began. */
  const showProgress = React.useCallback((phase: ProgressPhase) => {
    setProgress((previous) => ({ phase, startedAt: previous?.startedAt ?? Date.now() }))
  }, [])

  // Elapsed waiting time, counted from the clock once a second while waiting.
  const waitingSince = progress?.startedAt ?? null
  React.useEffect(() => {
    if (waitingSince === null) return
    const update = () => setElapsedMs(Date.now() - waitingSince)
    update()
    const timer = setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [waitingSince])

  // Tell the host page when the stored status this panel reads has changed, so
  // it can re-read its own status. The event carries only the shipment id.
  const storedStatus = view?.status ?? null
  React.useEffect(() => {
    if (storedStatus === null) return
    if (lastStatusRef.current !== null && lastStatusRef.current !== storedStatus) {
      window.dispatchEvent(new CustomEvent(BILLING_STATUS_EVENT, { detail: { shipmentId } }))
    }
    lastStatusRef.current = storedStatus
  }, [storedStatus, shipmentId])

  React.useEffect(() => {
    controllerRef.current = new AbortController()
    void refresh().then((current) => {
      // Back from hosted Checkout: wait (reading only) for the verified card webhook.
      const back = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("checkout") === "success"
      if (back && current && !current.card.saved) {
        setWaitingForCard(true)
        showProgress("WAITING_FOR_CARD_WEBHOOK")
        void pollView((v) => v.card.saved).finally(() => {
          setWaitingForCard(false)
          setProgress(null)
        })
      }
    })
    return () => controllerRef.current?.abort()
  }, [refresh, pollView, showProgress])

  async function post(url: string, body?: unknown): Promise<ApiResult> {
    return callApi(url, signal(), {
      method: "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }

  /** Repeats a resumable POST while it answers 202, every retryAfterSeconds, up to `forMs`. */
  async function resumable(url: string, forMs: number): Promise<ApiResult> {
    const until = Date.now() + forMs
    let result = await post(url)
    while (result.kind === "ok" && result.status === 202 && Date.now() < until && !signal().aborted) {
      // The wait and the repeat are unchanged; the answer's state only updates the message.
      const phase = phaseFromState((result.body as { state?: unknown } | null)?.state)
      if (phase) showProgress(phase)
      await sleep(retryDelayMs(result.body, LIMITS.pollEveryMs), signal())
      result = await post(url)
    }
    return result
  }

  async function run(action: Action) {
    setActionError(null)
    setOfferSendAgain(false)
    setBusy(action)
    setProgress({ phase: "REQUEST_SENT", startedAt: Date.now() })
    try {
      if (action === "SAVE_CARD") {
        const result = await post("/api/billing/checkout", { shipmentId })
        if (result.kind === "ok" && result.status === 200) {
          const url = (result.body as { url?: unknown }).url
          if (typeof url === "string" && url.startsWith("https://")) {
            window.location.assign(url)
            return
          }
        }
        if (result.kind === "ok" && result.status === 202) {
          setWaitingForCard(true)
          showProgress("WAITING_FOR_CARD_WEBHOOK")
          await pollView((v) => v.card.saved)
          setWaitingForCard(false)
          return
        }
        setActionError(errorOf(result))
        return
      }

      if (action === "SEND_USAGE") {
        for (let call = 0; call < LIMITS.sendUsageCalls && !signal().aborted; call += 1) {
          showProgress("SENDING_USAGE")
          const result = await post(`${base}/send-usage`)
          if (result.kind !== "ok") {
            setActionError(errorOf(result))
            break
          }
          const body = result.body as { done?: boolean; retryAfterSeconds?: number }
          if (body.done || body.retryAfterSeconds === undefined) break
          await sleep(retryDelayMs(body, LIMITS.sendUsageDefaultWaitMs), signal())
        }
        return
      }

      if (action === "RECONCILE_USAGE") {
        const until = Date.now() + LIMITS.reconcileForMs
        while (Date.now() < until && !signal().aborted) {
          const result = await post(`${base}/reconcile-usage`)
          if (result.kind !== "ok") {
            setActionError(errorOf(result))
            break
          }
          const state = (result.body as { state?: string }).state
          if (state === "SEND_AVAILABLE") {
            // Section 9: the UI offers send-usage; only an operator click sends.
            setOfferSendAgain(true)
            break
          }
          if (state !== "PENDING") break
          showProgress("USAGE_PENDING")
          await sleep(LIMITS.reconcileEveryMs, signal())
        }
        return
      }

      if (action === "CLOSE_PERIOD") {
        const result = await resumable(`${base}/close-period`, LIMITS.resumableForMs)
        if (result.kind !== "ok") setActionError(errorOf(result))
        return
      }

      // COLLECT: advance while 202, then read (GET only) until the verified webhook state arrives.
      const result = await resumable(`${base}/collect`, LIMITS.resumableForMs)
      if (result.kind !== "ok") {
        setActionError(errorOf(result))
        return
      }
      if (result.status === 200) {
        showProgress("AWAITING_PAYMENT_WEBHOOK")
        await pollView((v) => v.status === "PAID" || v.status === "FAILED")
      }
    } finally {
      setBusy(null)
      setProgress(null)
      await refresh()
    }
  }

  if (!view) {
    return (
      <div aria-busy={!loadError} className="space-y-3">
        {loadError ? <ErrorAlert error={loadError} /> : <Skeleton className="h-40 w-full" />}
      </div>
    )
  }

  const steps = billingSteps(view, waitingForCard)
  const button = actionButton(view.nextAction)
  const stamp = paymentStamp(view)
  const blocked = actionError?.blocking === true || view.reviewRequired !== null

  return (
    <Card>
      <CardHeader>
        <CardTitle>Stripe sandbox</CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-2">
          <span>Synthetic buyer</span>
          <SimulatedBadge />
          <span>Simulated time (Stripe test clock)</span>
          {stamp ? <Badge variant={stamp.variant}>{stamp.text}</Badge> : null}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {!view.simulatedTime ? (
          <Alert>
            <AlertTitle>Simulated time is off</AlertTitle>
            <AlertDescription>Billing needs BILLING_SIMULATED_TIME=true on the server.</AlertDescription>
          </Alert>
        ) : null}
        {!view.pricing.ok ? (
          <Alert variant="destructive">
            <AlertTitle>Pricing does not match the sandbox prices</AlertTitle>
            <AlertDescription>
              <ul className="list-disc pl-5">
                {view.pricing.problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}
        {view.reviewRequired ? (
          <Alert variant="destructive">
            <AlertTitle>Manual review required</AlertTitle>
            <AlertDescription>{reviewReasonText(view.reviewRequired.reason)}</AlertDescription>
          </Alert>
        ) : null}

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Line</TableHead>
              <TableHead className="text-right">Cartons</TableHead>
              <TableHead className="text-right">Rate</TableHead>
              <TableHead className="text-right">Amount</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell><Badge variant="full">Full</Badge></TableCell>
              <TableCell className="text-right font-mono tabular-nums">{view.counts.full}</TableCell>
              <TableCell className="text-right font-mono tabular-nums">{money(view.pricing.fullRateCents)}</TableCell>
              <TableCell className="text-right font-mono tabular-nums">{lineAmount(view.counts.full, view.pricing.fullRateCents)}</TableCell>
            </TableRow>
            <TableRow>
              <TableCell><Badge variant="reduced">Reduced</Badge></TableCell>
              <TableCell className="text-right font-mono tabular-nums">{view.counts.reduced}</TableCell>
              <TableCell className="text-right font-mono tabular-nums">{money(view.pricing.reducedRateCents)}</TableCell>
              <TableCell className="text-right font-mono tabular-nums">{lineAmount(view.counts.reduced, view.pricing.reducedRateCents)}</TableCell>
            </TableRow>
            <TableRow className="bg-highlight">
              <TableCell><Badge variant="review">Not billed</Badge></TableCell>
              <TableCell className="text-right font-mono tabular-nums">{view.counts.review}</TableCell>
              <TableCell className="text-right">—</TableCell>
              <TableCell className="text-right font-mono tabular-nums">{formatCents(0)}</TableCell>
            </TableRow>
          </TableBody>
          <TableFooter>
            <TableRow>
              <TableCell colSpan={3}>Expected subtotal (USD)</TableCell>
              <TableCell className="text-right font-mono tabular-nums">{formatCents(view.expectedSubtotalCents)}</TableCell>
            </TableRow>
          </TableFooter>
        </Table>

        {!view.billable && view.status !== "DRAFT" && view.status !== "APPROVED" ? (
          <p>No billable cartons: nothing is billed and no Stripe step is offered.</p>
        ) : (
          <ol className="space-y-2">
            {steps.map((step, index) => (
              <li key={step.key} className="flex flex-wrap items-baseline gap-2">
                <span className="font-mono tabular-nums">{index + 1}.</span>
                <span className="font-medium">{step.label}</span>
                <Badge variant={step.state === "done" ? "verified" : step.state === "failed" ? "review" : "outline"}>
                  {step.state === "done" ? "Done" : step.state === "failed" ? "Failed" : step.state === "waiting" ? "Waiting" : step.state === "current" ? "Next" : "Later"}
                </Badge>
                <span className="text-ink-muted">{step.text}</span>
              </li>
            ))}
          </ol>
        )}

        {view.invoice ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            <dt>Invoice total</dt>
            <dd className="font-mono tabular-nums">{formatCents(view.invoice.totalCents)}</dd>
            <dt>Amount paid</dt>
            <dd className="font-mono tabular-nums">{view.invoice.amountPaidCents === null ? "—" : formatCents(view.invoice.amountPaidCents)}</dd>
            <dt>Amount remaining</dt>
            <dd className="font-mono tabular-nums">{view.invoice.amountRemainingCents === null ? "—" : formatCents(view.invoice.amountRemainingCents)}</dd>
            {view.invoice.hostedUrl ? (
              <>
                <dt>Stripe invoice</dt>
                <dd>
                  <a className="underline" href={view.invoice.hostedUrl} target="_blank" rel="noreferrer">
                    Open the Stripe-hosted invoice
                  </a>
                </dd>
              </>
            ) : null}
          </dl>
        ) : null}

        {/* Only for the stored status PAID, which only a verified payment webhook sets. */}
        {view.status === "PAID" ? (
          <section aria-labelledby={`${headingId}-complete`} className="space-y-3 border-t border-rule pt-5">
            <h3 id={`${headingId}-complete`} className="font-heading text-lg">
              Shipment billing complete
            </h3>
            <p className="max-w-prose">
              The payment has been confirmed by Stripe. You can return home or start another shipment.
            </p>
            <div className="flex flex-col gap-3 sm:flex-row">
              <Link
                href="/upload"
                prefetch={false}
                className={buttonVariants({ className: "min-h-11 px-4 sm:min-h-8" })}
              >
                Start a new shipment
              </Link>
              <Link
                href="/"
                prefetch={false}
                className={buttonVariants({ variant: "outline", className: "min-h-11 px-4 sm:min-h-8" })}
              >
                Back to home
              </Link>
            </div>
          </section>
        ) : null}

        <div aria-live="polite" className="space-y-3">
          {actionError ? <ErrorAlert error={actionError} /> : null}
          {progress ? <p aria-busy="true">{progressText(progress.phase)}</p> : null}
          {view.nextAction === "WAIT_FOR_PAYMENT_WEBHOOK" && !busy ? <p>Waiting for Stripe&apos;s payment webhook.</p> : null}
        </div>
        {/* Outside the live region, so the ticking time is not announced every second. */}
        {progress ? (
          <p className="font-mono text-sm tabular-nums text-ink-muted">
            Waiting {formatElapsed(elapsedMs)}
          </p>
        ) : null}
        {button && !progress ? (
          <p className="max-w-prose text-sm text-ink-muted">{ACTION_HINTS[button.action]}</p>
        ) : null}

        <div className="flex flex-wrap gap-3">
          {button ? (
            <Button
              disabled={busy !== null || blocked || waitingForCard}
              onClick={() => void run(button.action)}
              className="min-h-11 px-4 sm:min-h-8"
            >
              {button.label}
            </Button>
          ) : null}
          {offerSendAgain && view.nextAction !== "SEND_USAGE" ? (
            <Button
              variant="outline"
              disabled={busy !== null || blocked}
              onClick={() => void run("SEND_USAGE")}
              className="min-h-11 px-4 sm:min-h-8"
            >
              Send unconfirmed usage again
            </Button>
          ) : null}
          {view.nextAction === "WAIT_FOR_PAYMENT_WEBHOOK" || view.nextAction === "NONE" ? (
            <Button
              variant="outline"
              disabled={busy !== null}
              onClick={() => void refresh()}
              className="min-h-11 px-4 sm:min-h-8"
            >
              Refresh
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}

function ErrorAlert({ error }: { error: ErrorDisplay }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>{error.title}</AlertTitle>
      <AlertDescription>
        <p>{error.description}</p>
        {error.details.length > 0 ? (
          <ul className="list-disc pl-5">
            {error.details.map((detail) => (
              <li key={detail}>{detail}</li>
            ))}
          </ul>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}
