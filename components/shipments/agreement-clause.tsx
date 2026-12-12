"use client"

import { useEffect, useState } from "react"
import Link from "next/link"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { formatAmount } from "@/lib/display-amounts"
import { fetchApi, type FetchApiFailure } from "@/lib/fetch-api"
import type { AgreementView } from "@/modules/agreements/mappers"

type State =
  | { kind: "loading" }
  | { kind: "failed"; failure: FetchApiFailure }
  | { kind: "loaded"; view: AgreementView }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isAgreementView(body: unknown): body is AgreementView {
  if (!isObject(body) || (body.status !== "DRAFT" && body.status !== "APPROVED")) return false
  const terms = body.terms
  if (!isObject(terms)) return false
  return ["reducedRateCents", "shockLimitG", "tiltCounts"].every((key) =>
    isObject(terms[key])
  )
}

function unusableSuccess(status: number, body: unknown): FetchApiFailure {
  return { kind: "error", status, code: null, message: null, body }
}

function failureDescription(failure: FetchApiFailure): string {
  if (failure.kind === "network") return "Check your connection and try again."
  if (failure.kind === "access") {
    if (failure.code === "AUTH_REQUIRED") return "Sign in required. Reload the page to sign in again."
    if (failure.code === "ORIGIN_REJECTED") return "Request blocked."
    return "ArriveWhole is not available right now. Try again later."
  }
  if (failure.status === 500 && failure.message === "Internal error.") {
    return "Internal error. Try again later."
  }
  if (failure.message) return failure.message
  return `The server answered with HTTP ${failure.status}. Try again later.`
}

type RuleProps = {
  label: string
  value: string
  clause: string | null
  enteredByPerson?: boolean
  mono?: boolean
}

function Rule({ label, value, clause, enteredByPerson, mono }: RuleProps) {
  return (
    <div className="grid gap-3 border-t border-rule pt-4 md:grid-cols-2 md:gap-10">
      <div className="flex flex-wrap items-center gap-3">
        <div>
          <h3 className="font-medium">{label}</h3>
          <p className={mono ? "font-mono tabular-nums" : undefined}>{value}</p>
        </div>
        {enteredByPerson ? (
          <Badge variant="manual">Entered by a person</Badge>
        ) : (
          <Badge variant="verified">Verified</Badge>
        )}
      </div>
      {clause === null ? (
        <p className="text-sm text-ink-muted">No clause stored.</p>
      ) : (
        <blockquote className="max-w-prose border-l-2 border-brass pl-4 font-serif wrap-break-word">
          {clause}
        </blockquote>
      )}
    </div>
  )
}

function AgreementClause({ agreementId }: { agreementId: string }) {
  const [state, setState] = useState<State>({ kind: "loading" })

  useEffect(() => {
    const controller = new AbortController()
    void fetchApi(`/api/contracts/${encodeURIComponent(agreementId)}`, {
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return
      if (result.kind !== "ok") {
        setState({ kind: "failed", failure: result })
      } else if (!isAgreementView(result.body)) {
        setState({ kind: "failed", failure: unusableSuccess(result.status, result.body) })
      } else {
        setState({ kind: "loaded", view: result.body })
      }
    })
    return () => controller.abort()
  }, [agreementId])

  return (
    <Card>
      <CardHeader>
        <CardTitle>Rules applied</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {state.kind === "loading" ? (
          <div aria-busy="true" className="flex flex-col gap-4">
            <span className="sr-only">Loading the agreement rules.</span>
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : null}
        {state.kind === "failed" ? (
          <Alert>
            <AlertTitle>The agreement rules could not be loaded.</AlertTitle>
            <AlertDescription>{failureDescription(state.failure)}</AlertDescription>
          </Alert>
        ) : null}
        {state.kind === "loaded" && state.view.status !== "APPROVED" ? (
          <p>The agreement is not approved, so no rules were applied.</p>
        ) : null}
        {state.kind === "loaded" && state.view.status === "APPROVED" ? (
          <>
            <Rule
              label="Reduced rate"
              value={formatAmount(state.view.terms.reducedRateCents.value)}
              clause={state.view.terms.reducedRateCents.clause}
              enteredByPerson={state.view.terms.reducedRateCents.enteredByPerson}
              mono
            />
            <Rule
              label="Shock limit"
              value={`${String(state.view.terms.shockLimitG.value)} g`}
              clause={state.view.terms.shockLimitG.clause}
              enteredByPerson={state.view.terms.shockLimitG.enteredByPerson}
              mono
            />
            <Rule
              label="Tilt rule"
              value={
                state.view.terms.tiltCounts.value
                  ? "Tilt counts toward the reduced rate"
                  : "Tilt does not count"
              }
              clause={state.view.terms.tiltCounts.clause}
              enteredByPerson={state.view.terms.tiltCounts.enteredByPerson}
            />
            <p>
              <Link
                href={`/agreements/${encodeURIComponent(agreementId)}`}
                className="underline underline-offset-4"
              >
                View agreement
              </Link>
            </p>
          </>
        ) : null}
      </CardContent>
    </Card>
  )
}

export { AgreementClause }
