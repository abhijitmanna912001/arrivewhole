"use client"

import { useEffect, useId, useRef, useState, type ChangeEvent, type SubmitEvent } from "react"
import { flushSync } from "react-dom"
import Link from "next/link"

import { ApiErrorAlert, type AlertText } from "@/components/api-error-alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { fetchApi, type FetchApiFailure } from "@/lib/fetch-api"
import type { UploadResponse } from "@/modules/evidence/mappers"

const NO_FILE_ERROR = "Choose a CSV file."
const BYTES_PER_MB = 1024 * 1024
const megabytes = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  roundingMode: "ceil",
})

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isUploadResponse(body: unknown): body is UploadResponse {
  return (
    isObject(body) &&
    typeof body.shipmentId === "string" &&
    body.status === "RATED" &&
    isObject(body.counts) &&
    Array.isArray(body.cartons) &&
    Array.isArray(body.rejectedRows)
  )
}

function uploadErrorText(failure: Extract<FetchApiFailure, { kind: "error" }>): AlertText | null {
  const { status, message } = failure
  if (status === 413) {
    return { title: "File too large", description: message ?? "The file is larger than 1 MB." }
  }
  if (message === null) return null
  if (status === 400) {
    if (message === "The id must be a UUID.") {
      return { title: "This link is not valid", description: message }
    }
    return {
      title: message === "The file is empty." ? "Choose another file" : "The file could not be sent",
      description: message,
    }
  }
  if (status === 404) return { title: "Shipment not found", description: message }
  if (status === 409) {
    return {
      title: message.startsWith("The agreement for this shipment is not approved")
        ? "Not approved yet"
        : "Already uploaded",
      description: message,
    }
  }
  if (status === 422) return { title: "The file was rejected", description: message }
  return null
}

function affectedRows(failure: FetchApiFailure): number[] | null {
  if (failure.kind !== "error" || failure.status !== 422 || !isObject(failure.body)) return null
  if (!Array.isArray(failure.body.rows)) return null
  const rows = failure.body.rows.filter(
    (row): row is number => typeof row === "number" && Number.isSafeInteger(row)
  )
  return rows.length > 10 ? rows : null
}

type Props = {
  shipmentId: string
  agreementId: string
  onRated: (response: UploadResponse) => void
  onAlreadyUploaded: (failure: FetchApiFailure) => void
}

function EvidenceUpload({ shipmentId, agreementId, onRated, onAlreadyUploaded }: Props) {
  const [file, setFile] = useState<File | null>(null)
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [failure, setFailure] = useState<FetchApiFailure | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const alertRef = useRef<HTMLDivElement>(null)
  const lifetime = useRef<AbortController | null>(null)

  const id = useId()
  const inputId = `${id}-file`
  const helpId = `${id}-help`
  const errorId = `${id}-error`

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [])

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    setFile(event.currentTarget.files?.[0] ?? null)
    setFieldError(null)
    setFailure(null)
  }

  function showFailure(next: FetchApiFailure) {
    flushSync(() => {
      setSubmitting(false)
      setFailure(next)
    })
    alertRef.current?.focus()
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return

    if (!file) {
      flushSync(() => {
        setFailure(null)
        setFieldError(NO_FILE_ERROR)
      })
      inputRef.current?.focus()
      return
    }

    const signal = lifetime.current?.signal
    setFieldError(null)
    setFailure(null)
    setSubmitting(true)

    const body = new FormData()
    body.append("file", file)
    // One request per click. There is no automatic retry for this mutation.
    const result = await fetchApi(`/api/shipments/${encodeURIComponent(shipmentId)}/evidence`, {
      method: "POST",
      body,
      signal,
    })
    if (signal?.aborted) return

    if (result.kind !== "ok") {
      if (
        result.kind === "error" &&
        result.status === 409 &&
        result.message === "Evidence has already been uploaded for this shipment."
      ) {
        setSubmitting(false)
        onAlreadyUploaded(result)
        return
      }
      showFailure(result)
      return
    }

    if (result.status !== 201 || !isUploadResponse(result.body)) {
      showFailure({ kind: "error", status: result.status, code: null, message: null, body: result.body })
      return
    }

    setSubmitting(false)
    onRated(result.body)
  }

  const describedBy = fieldError ? `${helpId} ${errorId}` : helpId
  const rows = failure ? affectedRows(failure) : null

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3">
      <Card aria-busy={submitting}>
        <CardHeader>
          <CardTitle>Logger CSV</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <Label htmlFor={inputId}>Logger CSV</Label>
          <p id={helpId} className="max-w-prose text-sm text-ink-muted">
            Header: carton_id,recorded_at,shock_g,tilted. Up to 1 MB. Evidence can be uploaded
            once per shipment; a rejected file saves nothing.
          </p>
          <Input
            ref={inputRef}
            id={inputId}
            type="file"
            accept=".csv,text/csv"
            aria-required="true"
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={describedBy}
            disabled={submitting}
            onChange={handleFileChange}
            className="sm:max-w-xl"
          />
          {fieldError ? (
            <p id={errorId} className="text-sm text-destructive">
              {fieldError}
            </p>
          ) : null}
          {file ? (
            <p className="font-mono text-sm tabular-nums wrap-anywhere">
              {file.name} ({megabytes.format(file.size / BYTES_PER_MB)} MB)
            </p>
          ) : null}
          {failure ? (
            <div className="mt-2 flex flex-col gap-2">
              <ApiErrorAlert
                ref={alertRef}
                failure={failure}
                errorText={failure.kind === "error" ? uploadErrorText(failure) : null}
              />
              {rows ? (
                <p className="font-mono text-sm tabular-nums">All affected rows: {rows.join(", ")}</p>
              ) : null}
              {failure.kind === "error" &&
              failure.status === 409 &&
              failure.message?.startsWith("The agreement for this shipment is not approved") ? (
                <p>
                  <Link
                    href={`/agreements/${encodeURIComponent(agreementId)}`}
                    className="underline underline-offset-4"
                  >
                    View agreement
                  </Link>
                </p>
              ) : null}
            </div>
          ) : null}
        </CardContent>
        <CardFooter>
          <Button type="submit" disabled={submitting} className="w-full sm:w-auto">
            {submitting ? "Rating cartons…" : "Upload evidence"}
          </Button>
        </CardFooter>
      </Card>
      <p role="status" className="text-sm text-ink-muted">
        {submitting ? "Rating the cartons. This can take up to 30 seconds." : null}
      </p>
    </form>
  )
}

export { EvidenceUpload }
