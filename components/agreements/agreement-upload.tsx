"use client"

import {
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
  type ChangeEvent,
  type SubmitEvent,
} from "react"
import { flushSync } from "react-dom"
import { useRouter } from "next/navigation"

import { ApiErrorAlert, type AlertText } from "@/components/api-error-alert"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { fetchApi, type FetchApiFailure } from "@/lib/fetch-api"
import type { CreateResponse } from "@/modules/agreements/mappers"

// Screen 1: upload an agreement PDF (docs/LLD-ui.md section 5).
// POST /api/contracts, then open /agreements/{id} from the 201 body.

const NO_FILE_ERROR = "Choose a PDF file."

// The API's 4 MB limit is 4 MiB, so sizes use 1,048,576 bytes per MB.
// Rounded up, so a file over the limit never reads "4.00 MB".
const BYTES_PER_MB = 1024 * 1024
const megabytes = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  roundingMode: "ceil",
})

/**
 * Titles for the errors POST /api/contracts documents. Descriptions are the
 * API message as returned. Null means "use the common text" in ApiErrorAlert.
 */
function uploadErrorText(
  failure: Extract<FetchApiFailure, { kind: "error" }>
): AlertText | null {
  const { status, message } = failure
  if (status === 413) {
    // A platform limit can reject the body before the route, without JSON.
    return { title: "File too large", description: message ?? "The file is larger than 4 MB." }
  }
  if (message === null) return null
  if (status === 400) {
    const fileProblem = message === "The file is empty." || message === "The file must be a PDF."
    return {
      title: fileProblem ? "Choose another file" : "The file could not be sent",
      description: message,
    }
  }
  if (status === 502) return { title: "The agreement could not be read", description: message }
  return null
}

function AgreementUpload() {
  const router = useRouter()
  const [file, setFile] = useState<File | null>(null)
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [failure, setFailure] = useState<FetchApiFailure | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [navigating, startNavigation] = useTransition()

  const inputRef = useRef<HTMLInputElement>(null)
  const alertRef = useRef<HTMLDivElement>(null)
  // Aborted on unmount, so an in-flight upload is cancelled when the user leaves.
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

  const busy = submitting || navigating

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    setFile(event.currentTarget.files?.[0] ?? null)
    setFieldError(null)
    setFailure(null)
  }

  function showFailure(next: FetchApiFailure) {
    // flushSync renders the alert before focus moves to it.
    flushSync(() => {
      setSubmitting(false)
      setFailure(next)
    })
    alertRef.current?.focus()
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return

    if (!file) {
      // flushSync puts aria-invalid and the error text in place before focus
      // lands, so they are announced with the field.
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
    // Sent once per click. A failed upload is only repeated when the user clicks again.
    const result = await fetchApi("/api/contracts", { method: "POST", body, signal })
    if (signal?.aborted) return

    if (result.kind !== "ok") {
      showFailure(result)
      return
    }

    const createdId = (result.body as Partial<CreateResponse> | null)?.id
    if (typeof createdId !== "string" || createdId === "") {
      // No usable id (for example the body was cut off): show the common
      // fallback instead of navigating to a broken link.
      showFailure({ kind: "error", status: result.status, code: null, message: null, body: result.body })
      return
    }

    // In Next.js 16 router.push returns at once and runs as a transition. The
    // transition's pending state keeps the form busy until the next page
    // renders, so there is no window for a second POST.
    startNavigation(() => {
      setSubmitting(false)
      router.push(`/agreements/${encodeURIComponent(createdId)}`)
    })
  }

  const describedBy = fieldError ? `${helpId} ${errorId}` : helpId

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3">
      <Card aria-busy={busy}>
        <CardHeader>
          <CardTitle>Agreement PDF</CardTitle>
          <CardDescription id={helpId} className="max-w-prose">
            PDF only, up to 4 MB. The terms are read by AI and you approve them on the next
            screen.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <Label htmlFor={inputId}>Agreement PDF</Label>
          <Input
            ref={inputRef}
            id={inputId}
            type="file"
            accept="application/pdf"
            aria-required="true"
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={describedBy}
            disabled={busy}
            onChange={handleFileChange}
            className="min-h-11 py-2 sm:max-w-xl"
          />
          {fieldError ? (
            <p id={errorId} className="text-sm text-destructive">
              {fieldError}
            </p>
          ) : null}
          {file ? (
            <p className="flex flex-wrap gap-x-2 border-l-2 border-brass pl-3 text-sm">
              <span className="text-ink-muted">Selected file</span>
              <span className="font-mono tabular-nums wrap-anywhere">
                {file.name} ({megabytes.format(file.size / BYTES_PER_MB)} MB)
              </span>
            </p>
          ) : (
            <p className="text-sm text-ink-muted">
              No file selected yet. Nothing is sent until you choose Read agreement.
            </p>
          )}
          {failure ? (
            <div className="mt-2">
              <ApiErrorAlert
                ref={alertRef}
                failure={failure}
                errorText={failure.kind === "error" ? uploadErrorText(failure) : null}
              />
            </div>
          ) : null}
        </CardContent>
        <CardFooter>
          <Button type="submit" disabled={busy} className="w-full sm:w-auto">
            {busy ? "Reading agreement…" : "Read agreement"}
          </Button>
        </CardFooter>
      </Card>
      {/* Outside the aria-busy card: screen readers may hold back announcements
          from inside a busy region until it is no longer busy. */}
      <p role="status" className="text-sm text-ink-muted">
        {busy ? "Reading the agreement. This can take up to a minute." : null}
      </p>
    </form>
  )
}

export { AgreementUpload }
