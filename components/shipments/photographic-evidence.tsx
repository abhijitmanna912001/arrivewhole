"use client"

import { useEffect, useId, useRef, useState, type ChangeEvent } from "react"
import Image from "next/image"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"

// Optional photographs next to the logger evidence (shipment screen, Evidence
// section). Preview only: the files stay in this component's state and are
// shown through object URLs. Nothing here calls fetch, writes to localStorage
// or sessionStorage, or reads or changes the rating or billing state.
//
// The parent mounts it with key={shipmentId}, so the state (and the object
// URLs) of one shipment can never show under another.

export const MAX_PHOTOS = 5
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024
const ACCEPTED_TYPES = ["image/jpeg", "image/png", "image/webp"]
const CARTON_ID_MAX = 40
const DESCRIPTION_MAX = 300

type Photo = {
  /** Name, size and modified time: the same file is not added twice. */
  key: string
  url: string
  name: string
  sizeBytes: number
  cartonId: string
  description: string
  /** The browser could not decode the file as an image (damaged, or not really an image). */
  unreadable: boolean
}

const megabytes = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1, minimumFractionDigits: 1 })
const kilobytes = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 })

function sizeText(bytes: number): string {
  if (bytes < 1024 * 1024) return `${kilobytes.format(Math.max(1, Math.round(bytes / 1024)))} KB`
  return `${megabytes.format(bytes / (1024 * 1024))} MB`
}

function fileKey(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}`
}

function PhotographicEvidence() {
  const id = useId()
  const [photos, setPhotos] = useState<Photo[]>([])
  const [problems, setProblems] = useState<string[]>([])
  const [enlargedKey, setEnlargedKey] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  // The current list, for the unmount cleanup below.
  const photosRef = useRef<Photo[]>([])

  useEffect(() => {
    photosRef.current = photos
  }, [photos])

  // Leaving the shipment (or the page): release every preview.
  useEffect(() => {
    return () => {
      for (const photo of photosRef.current) URL.revokeObjectURL(photo.url)
    }
  }, [])

  const enlarged = photos.find((photo) => photo.key === enlargedKey) ?? null

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (enlarged && !dialog.open) dialog.showModal()
    if (!enlarged && dialog.open) dialog.close()
  }, [enlarged])

  function handleSelect(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.currentTarget.files ?? [])
    // Cleared so the same file can be chosen again later; duplicates are caught below.
    event.currentTarget.value = ""
    if (selected.length === 0) return

    const nextProblems: string[] = []
    const accepted: File[] = []
    const taken = new Set(photos.map((photo) => photo.key))
    let overLimit = 0

    for (const file of selected) {
      if (!ACCEPTED_TYPES.includes(file.type)) {
        nextProblems.push(`${file.name}: not a JPEG, PNG or WebP image.`)
        continue
      }
      if (file.size > MAX_PHOTO_BYTES) {
        nextProblems.push(`${file.name}: ${sizeText(file.size)} is over the 5 MB limit.`)
        continue
      }
      if (file.size === 0) {
        nextProblems.push(`${file.name}: the file is empty.`)
        continue
      }
      const key = fileKey(file)
      if (taken.has(key)) {
        nextProblems.push(`${file.name}: already selected.`)
        continue
      }
      if (photos.length + accepted.length >= MAX_PHOTOS) {
        overLimit += 1
        continue
      }
      taken.add(key)
      accepted.push(file)
    }
    if (overLimit > 0) {
      nextProblems.push(
        `Only ${MAX_PHOTOS} photographs can be selected. ${overLimit} ${overLimit === 1 ? "was" : "were"} not added.`
      )
    }

    setProblems(nextProblems)
    if (accepted.length === 0) return
    const added = accepted.map((file) => ({
      key: fileKey(file),
      url: URL.createObjectURL(file),
      name: file.name,
      sizeBytes: file.size,
      cartonId: "",
      description: "",
      unreadable: false,
    }))
    setPhotos((previous) => [...previous, ...added])
  }

  function handleRemove(key: string) {
    const photo = photos.find((item) => item.key === key)
    if (!photo) return
    URL.revokeObjectURL(photo.url)
    if (enlargedKey === key) setEnlargedKey(null)
    setPhotos((previous) => previous.filter((item) => item.key !== key))
    setProblems([])
  }

  function handleUnreadable(key: string) {
    setPhotos((previous) => previous.map((item) => (item.key === key ? { ...item, unreadable: true } : item)))
    if (enlargedKey === key) setEnlargedKey(null)
  }

  function handleEdit(key: string, patch: Partial<Pick<Photo, "cartonId" | "description">>) {
    setPhotos((previous) => previous.map((item) => (item.key === key ? { ...item, ...patch } : item)))
  }

  const inputId = `${id}-files`
  const helpId = `${id}-help`
  const problemsId = `${id}-problems`
  const full = photos.length >= MAX_PHOTOS

  return (
    <section aria-labelledby={`${id}-heading`} className="flex flex-col gap-4 border-t border-rule pt-6">
      <div className="flex flex-wrap items-center gap-3">
        <h3 id={`${id}-heading`} className="text-lg">
          Photographic evidence
        </h3>
        <Badge variant="outline">Optional</Badge>
      </div>

      <p className="max-w-prose">
        Add photographs that help a person inspect the shipment: the carton label, the outer
        packaging, and any visible damage to the product.
      </p>

      <Alert>
        <AlertTitle>Photographs are not uploaded</AlertTitle>
        <AlertDescription>
          Preview only. Photographs remain in this browser session and are not saved or shared.
          They support manual inspection and do not independently verify damage or affect billing.
        </AlertDescription>
      </Alert>

      <div className="flex flex-col gap-2">
        <Label htmlFor={inputId}>Photographs</Label>
        <p id={helpId} className="max-w-prose text-sm text-ink-muted">
          JPEG, PNG or WebP. Up to {MAX_PHOTOS} photographs, 5 MB each. You can select several at
          once.
        </p>
        <Input
          id={inputId}
          type="file"
          multiple
          accept={ACCEPTED_TYPES.join(",")}
          disabled={full}
          aria-invalid={problems.length > 0 ? true : undefined}
          aria-describedby={problems.length > 0 ? `${helpId} ${problemsId}` : helpId}
          onChange={handleSelect}
          className="min-h-11 py-2 sm:max-w-xl"
        />
        <p aria-live="polite" className="font-mono text-sm tabular-nums">
          {photos.length} of {MAX_PHOTOS} photographs selected
          {full ? ". Remove one to add another." : ""}
        </p>
      </div>

      {problems.length > 0 ? (
        <Alert id={problemsId} variant="destructive" role="alert">
          <AlertTitle>
            {problems.length === 1 ? "One file was not added" : "Some files were not added"}
          </AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-5">
              {problems.map((problem) => (
                <li key={problem} className="wrap-anywhere">
                  {problem}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {photos.length === 0 ? (
        <p className="rounded-xl border border-dashed border-rule px-4 py-6 text-center text-sm text-ink-muted">
          No photographs selected. This step is optional and does not affect the rating.
        </p>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2">
          {photos.map((photo, index) => {
            const cartonInputId = `${id}-${index}-carton`
            const descriptionId = `${id}-${index}-description`
            return (
              <li key={photo.key}>
                <Card className="h-full">
                  <CardContent className="flex flex-col gap-3">
                    {photo.unreadable ? (
                      <p
                        role="alert"
                        className="flex aspect-4/3 w-full items-center justify-center rounded-lg border border-danger px-4 text-center text-sm text-danger"
                      >
                        This file cannot be shown as an image. It may be damaged. Remove it and
                        choose another photograph.
                      </p>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setEnlargedKey(photo.key)}
                        className="relative block aspect-4/3 w-full cursor-zoom-in overflow-hidden rounded-lg border border-rule bg-highlight focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                      >
                        <Image
                          src={photo.url}
                          alt={`Photograph ${index + 1}: ${photo.name}`}
                          fill
                          unoptimized
                          sizes="(min-width: 640px) 50vw, 100vw"
                          className="object-cover"
                          onError={() => handleUnreadable(photo.key)}
                        />
                        <span className="sr-only">Enlarge photograph {index + 1}</span>
                      </button>
                    )}
                    <p className="font-mono text-sm tabular-nums wrap-anywhere">
                      {photo.name} ({sizeText(photo.sizeBytes)})
                    </p>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor={cartonInputId}>
                        Carton ID <span className="font-normal text-ink-muted">(optional)</span>
                      </Label>
                      <Input
                        id={cartonInputId}
                        value={photo.cartonId}
                        maxLength={CARTON_ID_MAX}
                        autoComplete="off"
                        onChange={(event) => handleEdit(photo.key, { cartonId: event.currentTarget.value })}
                        className="min-h-11 font-mono sm:min-h-8"
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor={descriptionId}>
                        Damage description{" "}
                        <span className="font-normal text-ink-muted">(optional)</span>
                      </Label>
                      <Textarea
                        id={descriptionId}
                        value={photo.description}
                        maxLength={DESCRIPTION_MAX}
                        onChange={(event) => handleEdit(photo.key, { description: event.currentTarget.value })}
                      />
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        disabled={photo.unreadable}
                        onClick={() => setEnlargedKey(photo.key)}
                        className="min-h-11 sm:min-h-8"
                      >
                        Enlarge
                        <span className="sr-only"> photograph {index + 1}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => handleRemove(photo.key)}
                        className="min-h-11 sm:min-h-8"
                      >
                        Remove
                        <span className="sr-only">
                          {" "}
                          photograph {index + 1}, {photo.name}
                        </span>
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              </li>
            )
          })}
        </ul>
      )}

      {/* Native dialog: focus stays inside it, Escape closes it, and focus returns to the opener. */}
      <dialog
        ref={dialogRef}
        aria-labelledby={`${id}-dialog-title`}
        onClose={() => setEnlargedKey(null)}
        onClick={(event) => {
          if (event.target === event.currentTarget) setEnlargedKey(null)
        }}
        className="m-auto w-[min(92vw,64rem)] max-w-none rounded-xl border border-rule bg-paper p-0 text-ink backdrop:bg-ink/60"
      >
        {enlarged ? (
          <div className="flex flex-col gap-3 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <h4 id={`${id}-dialog-title`} className="text-lg wrap-anywhere">
                  {enlarged.name}
                </h4>
                <p className="text-sm text-ink-muted">
                  Preview only. Not saved, not shared, and not used for rating or billing.
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                onClick={() => setEnlargedKey(null)}
                className="min-h-11 sm:min-h-8"
              >
                Close
              </Button>
            </div>
            <div className="relative h-[70vh] w-full overflow-hidden rounded-lg border border-rule bg-highlight">
              <Image
                src={enlarged.url}
                alt={`Enlarged photograph: ${enlarged.name}`}
                fill
                unoptimized
                sizes="92vw"
                className="object-contain"
              />
            </div>
            {enlarged.cartonId || enlarged.description ? (
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                {enlarged.cartonId ? (
                  <>
                    <dt className="text-ink-muted">Carton ID</dt>
                    <dd className="font-mono wrap-anywhere">{enlarged.cartonId}</dd>
                  </>
                ) : null}
                {enlarged.description ? (
                  <>
                    <dt className="text-ink-muted">Damage description</dt>
                    <dd className="wrap-anywhere">{enlarged.description}</dd>
                  </>
                ) : null}
              </dl>
            ) : null}
          </div>
        ) : null}
      </dialog>
    </section>
  )
}

export { PhotographicEvidence }
