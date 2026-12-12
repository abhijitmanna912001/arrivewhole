import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { formatAmount } from "@/lib/display-amounts"
import { centsToUsdInput, parseUsdToCents } from "@/lib/usd-input"
import type { AgreementView } from "@/modules/agreements/mappers"

// One agreement term on the review screen (docs/LLD-ui.md section 6). Runs in
// the browser as part of agreement-review.tsx, which is the "use client"
// entry; all form state lives there and comes in through props.

export const TERM_KEYS = [
  "currency",
  "fullRateCents",
  "reducedRateCents",
  "shockLimitG",
  "tiltCounts",
] as const

export type TermKey = (typeof TERM_KEYS)[number]
export type TermsView = AgreementView["terms"]
export type AnyTerm = TermsView[TermKey]

// The same words resolveApproval puts at the start of each 422 problem, so a
// problem can be matched to its row by reading it.
export const TERM_LABELS: Record<TermKey, string> = {
  currency: "Currency",
  fullRateCents: "Full rate",
  reducedRateCents: "Reduced rate",
  shockLimitG: "Shock limit",
  tiltCounts: "Tilt rule",
}

const TERM_DESCRIPTIONS: Partial<Record<TermKey, string>> = {
  fullRateCents: "per carton",
  reducedRateCents: "per carton",
}

const VALUE_LABELS: Record<Exclude<TermKey, "tiltCounts">, string> = {
  currency: "Currency code",
  fullRateCents: "Full rate per carton, in US dollars",
  reducedRateCents: "Reduced rate per carton, in US dollars",
  shockLimitG: "Shock limit in g",
}

const TILT_COUNTS = "Tilt counts toward the reduced rate"
const TILT_DOES_NOT_COUNT = "Tilt does not count"

// A decimal number such as 2 or 2.5. Ranges stay with the API.
const SHOCK_TEXT = /^\d+(\.\d+)?$/

/** What the person has entered for one term. */
export type TermDraft = {
  /** The editor is open. Always true for an Unclear term. */
  editing: boolean
  /** Currency code, rate in US dollars, or shock limit in g. */
  text: string
  sentence: string
  /** Tilt rule choice; null means nothing chosen. */
  tilt: boolean | null
}

export type TermErrors = { value?: string; sentence?: string }

/**
 * Found and verified, so approval can keep the draft clause. Matches the badge
 * rule and resolveApproval, which also needs a stored clause and value.
 */
export function isVerifiedTerm(term: AnyTerm): boolean {
  return term.status === "found" && term.verified && term.clause !== null && term.value !== null
}

export function initialDraft(key: TermKey, term: AnyTerm): TermDraft {
  const verified = isVerifiedTerm(term)
  const { value } = term
  let text = ""
  if (key === "currency" && typeof value === "string") text = value
  if ((key === "fullRateCents" || key === "reducedRateCents") && typeof value === "number") {
    text = centsToUsdInput(value)
  }
  if (key === "shockLimitG" && typeof value === "number") text = String(value)
  return {
    editing: !verified,
    text,
    sentence: "",
    // An Unclear tilt term is never preselected, even if the draft has a value.
    tilt: verified && typeof value === "boolean" ? value : null,
  }
}

/** The value the editor holds, or null when it is blank or not readable. */
export function enteredValue(key: TermKey, draft: TermDraft): string | number | boolean | null {
  const text = draft.text.trim()
  switch (key) {
    case "currency":
      return text === "" ? null : text
    case "fullRateCents":
    case "reducedRateCents":
      return parseUsdToCents(text)
    case "shockLimitG":
      return SHOCK_TEXT.test(text) ? Number(text) : null
    case "tiltCounts":
      return draft.tilt
  }
}

/** True when this term needs a person's value and supporting sentence. */
export function isPersonEntered(key: TermKey, term: AnyTerm, draft: TermDraft): boolean {
  if (!isVerifiedTerm(term)) return true
  return draft.editing && enteredValue(key, draft) !== term.value
}

/**
 * Where a draft term stands, for its badges only. It never decides approval:
 * the Approve checks and the API still validate every value and sentence.
 * - "verified": extracted and verified, unchanged.
 * - "edited": extracted and verified, but the person changed the value.
 * - "awaiting": unclear, and the person has not yet supplied both a value and
 *   a supporting sentence.
 * - "entered": unclear, and the person has supplied both.
 */
export type DraftTermState = "verified" | "edited" | "awaiting" | "entered"

export function draftTermState(key: TermKey, term: AnyTerm, draft: TermDraft): DraftTermState {
  if (isVerifiedTerm(term)) return isPersonEntered(key, term, draft) ? "edited" : "verified"
  const supplied = enteredValue(key, draft) !== null && draft.sentence.trim() !== ""
  return supplied ? "entered" : "awaiting"
}

/** The id of the control focus moves to for a field error. */
export function termFocusId(idPrefix: string, key: TermKey, field: "value" | "sentence"): string {
  if (field === "value" && key === "tiltCounts") return `${idPrefix}-${key}-true`
  return `${idPrefix}-${key}-${field}`
}

function displayValue(key: TermKey, value: unknown, currencyCode: string | null): string {
  if (value === null || value === undefined) return "Not found in the agreement"
  switch (key) {
    case "fullRateCents":
    case "reducedRateCents":
      if (currencyCode === "USD") return formatAmount(value)
      return currencyCode ? `${String(value)} cents (${currencyCode})` : `${String(value)} cents`
    case "shockLimitG":
      return `${String(value)} g`
    case "tiltCounts":
      return value === true ? TILT_COUNTS : TILT_DOES_NOT_COUNT
    case "currency":
      return String(value)
  }
}

type CommonProps = {
  termKey: TermKey
  term: AnyTerm
  /** The agreement's currency code, for showing rates. */
  currencyCode: string | null
}

type ApprovedProps = CommonProps & { mode: "approved" }

type DraftProps = CommonProps & {
  mode: "draft"
  idPrefix: string
  draft: TermDraft
  errors: TermErrors
  /** While the approval is being sent: inputs read-only, buttons and radios disabled. */
  busy: boolean
  onDraftChange: (patch: Partial<Pick<TermDraft, "text" | "sentence" | "tilt">>) => void
  onChangeValue: () => void
  onKeepExtracted: () => void
}

type TermRowProps = ApprovedProps | DraftProps

function TermRow(props: TermRowProps) {
  const { termKey, term, currencyCode } = props
  const label = TERM_LABELS[termKey]
  const description = TERM_DESCRIPTIONS[termKey]
  const verified = isVerifiedTerm(term)
  const personEntered =
    props.mode === "approved"
      ? term.enteredByPerson === true
      : isPersonEntered(termKey, term, props.draft)

  return (
    <li className="grid gap-4 py-6 md:grid-cols-2 md:gap-10">
      <div className="flex min-w-0 flex-col gap-3">
        <h3 className="text-lg">
          {label}
          {description ? (
            <span className="ml-2 font-sans text-sm text-ink-muted">{description}</span>
          ) : null}
        </h3>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p className={termKey === "tiltCounts" ? undefined : "font-mono tabular-nums"}>
            {displayValue(termKey, term.value, currencyCode)}
          </p>
          {props.mode === "approved" ? (
            <ApprovedBadge personEntered={personEntered} />
          ) : (
            <DraftBadges state={draftTermState(termKey, term, props.draft)} />
          )}
        </div>
        {term.problem ? <p className="text-sm text-ink-muted">{term.problem}</p> : null}
        {props.mode === "draft" ? (
          <TermEditor {...props} verified={verified} personEntered={personEntered} />
        ) : null}
      </div>
      <TermClause
        mode={props.mode}
        term={term}
        useClause={
          // Only while the supporting-sentence field is open, and only for a
          // clause that was found in the agreement text.
          props.mode === "draft" && props.draft.editing && term.clause !== null && term.verified
            ? {
                label,
                busy: props.busy,
                valueIsClear: verified,
                noteId: `${props.idPrefix}-${termKey}-use-clause-note`,
                onUse: () => props.onDraftChange({ sentence: term.clause ?? "" }),
              }
            : null
        }
      />
    </li>
  )
}

// Approved terms are always found and verified: the badge says who entered
// them, from the server's enteredByPerson.
function ApprovedBadge({ personEntered }: { personEntered: boolean }) {
  return personEntered ? (
    <Badge variant="manual">Entered by a person</Badge>
  ) : (
    <Badge variant="verified">Verified</Badge>
  )
}

// Draft terms: "Entered by a person" appears only once the person has supplied
// a value and a sentence, never for an unclear term that is still empty.
function DraftBadges({ state }: { state: DraftTermState }) {
  if (state === "verified") return <Badge variant="verified">Verified</Badge>
  if (state === "edited") return <Badge variant="manual">Edited by a person</Badge>
  return (
    <span className="flex flex-wrap gap-2">
      <Badge variant="unclear">Unclear</Badge>
      {state === "entered" ? (
        <Badge variant="manual">Entered by a person</Badge>
      ) : (
        <Badge variant="outline">Human input required</Badge>
      )}
    </span>
  )
}

type UseClause = {
  label: string
  busy: boolean
  /** False for an unclear term: the clause was quoted but gave no clear value. */
  valueIsClear: boolean
  noteId: string
  onUse: () => void
}

function TermClause({
  mode,
  term,
  useClause = null,
}: {
  mode: TermRowProps["mode"]
  term: AnyTerm
  useClause?: UseClause | null
}) {
  if (term.clause === null) {
    return (
      <p className="text-sm text-ink-muted">
        {mode === "approved" ? "No clause stored." : "No clause quoted."}
      </p>
    )
  }
  const heading =
    mode === "approved" || term.verified
      ? "Quoted clause"
      : "Suggested clause, not found in the agreement text"
  return (
    <figure className="flex min-w-0 flex-col gap-2">
      <figcaption className="text-sm text-ink-muted">{heading}</figcaption>
      <blockquote className="max-w-prose border-l-2 border-brass pl-4 text-base wrap-break-word">
        {term.clause}
      </blockquote>
      {useClause ? (
        <div className="flex flex-col gap-2 pt-2">
          <div>
            <Button
              type="button"
              variant="outline"
              disabled={useClause.busy}
              aria-describedby={useClause.noteId}
              onClick={useClause.onUse}
            >
              Use this clause
              <span className="sr-only"> as the supporting sentence ({useClause.label})</span>
            </Button>
          </div>
          <p id={useClause.noteId} className="max-w-prose text-sm text-ink-muted">
            {useClause.valueIsClear
              ? "Copies this clause into the supporting sentence only. The value is not changed; check that the sentence supports the value you enter."
              : "Copies this clause into the supporting sentence only. It gave no clear value, so it does not set a price, threshold or rule by itself: enter the value yourself. Nothing is approved until you approve."}
          </p>
        </div>
      ) : null}
    </figure>
  )
}

function TermEditor(props: DraftProps & { verified: boolean; personEntered: boolean }) {
  const { termKey, idPrefix, draft, errors, busy, verified, personEntered } = props
  const label = TERM_LABELS[termKey]

  if (verified && !draft.editing) {
    return (
      <div>
        <Button type="button" variant="outline" disabled={busy} onClick={props.onChangeValue}>
          Change value
        </Button>
      </div>
    )
  }

  const valueErrorId = `${idPrefix}-${termKey}-value-error`
  const sentenceId = termFocusId(idPrefix, termKey, "sentence")
  const sentenceHelpId = `${sentenceId}-help`
  const sentenceErrorId = `${sentenceId}-error`

  return (
    <div className="flex flex-col gap-4 border-t border-rule pt-4">
      {termKey === "tiltCounts" ? (
        <fieldset
          aria-invalid={errors.value ? true : undefined}
          aria-describedby={errors.value ? valueErrorId : undefined}
          className="flex flex-col gap-2"
        >
          <legend className="mb-2 text-sm font-medium">Tilt rule</legend>
          {([true, false] as const).map((choice) => (
            <Label key={String(choice)} className="font-normal">
              <input
                type="radio"
                id={`${idPrefix}-${termKey}-${String(choice)}`}
                name={`${idPrefix}-${termKey}`}
                checked={draft.tilt === choice}
                disabled={busy}
                onChange={() => props.onDraftChange({ tilt: choice })}
                className="size-4 accent-ink"
              />
              {choice ? TILT_COUNTS : TILT_DOES_NOT_COUNT}
            </Label>
          ))}
          {errors.value ? (
            <p id={valueErrorId} className="text-sm text-destructive">
              {errors.value}
            </p>
          ) : null}
        </fieldset>
      ) : (
        <div className="flex flex-col gap-2">
          <Label htmlFor={termFocusId(idPrefix, termKey, "value")}>{VALUE_LABELS[termKey]}</Label>
          <div className="flex items-center gap-2">
            <Input
              id={termFocusId(idPrefix, termKey, "value")}
              value={draft.text}
              onChange={(event) => props.onDraftChange({ text: event.currentTarget.value })}
              readOnly={busy}
              inputMode={termKey === "currency" ? undefined : "decimal"}
              autoComplete="off"
              aria-required="true"
              aria-invalid={errors.value ? true : undefined}
              aria-describedby={errors.value ? valueErrorId : undefined}
              className="font-mono tabular-nums sm:max-w-xs"
            />
            {termKey === "shockLimitG" ? (
              <span aria-hidden="true" className="font-mono">
                g
              </span>
            ) : null}
          </div>
          {errors.value ? (
            <p id={valueErrorId} className="text-sm text-destructive">
              {errors.value}
            </p>
          ) : null}
        </div>
      )}

      <div className="flex flex-col gap-2">
        <Label htmlFor={sentenceId}>
          Supporting sentence from the agreement
          <span className="sr-only"> ({label})</span>
        </Label>
        <p id={sentenceHelpId} className="max-w-prose text-sm text-ink-muted">
          Paste the exact sentence. It must appear in the agreement text.
        </p>
        <Textarea
          id={sentenceId}
          value={draft.sentence}
          onChange={(event) => props.onDraftChange({ sentence: event.currentTarget.value })}
          readOnly={busy}
          aria-required={personEntered ? "true" : undefined}
          aria-invalid={errors.sentence ? true : undefined}
          aria-describedby={
            errors.sentence ? `${sentenceHelpId} ${sentenceErrorId}` : sentenceHelpId
          }
        />
        {errors.sentence ? (
          <p id={sentenceErrorId} className="text-sm text-destructive">
            {errors.sentence}
          </p>
        ) : null}
      </div>

      {verified ? (
        <div>
          <Button type="button" variant="outline" disabled={busy} onClick={props.onKeepExtracted}>
            Keep extracted value
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export { TermRow }
