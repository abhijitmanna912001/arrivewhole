// Approval rules (FR2). Pure: no I/O. The reviewer may keep the extracted
// terms or enter their own. A term the person changed or filled in must come
// with a clause that really appears in the agreement text, checked with the
// extractor's own normalisation. Nothing is billed from these terms before
// this function returns ok and a human has approved.
import {
  clauseAppearsInText,
  type AgreementTerms,
  type Term,
  type TermName,
} from "./extract-agreement.ts";
import type { SubmittedTerms } from "./schemas.ts";

export type ResolvedTerm<TValue> = {
  value: TValue;
  clause: string;
  status: "found";
  verified: true;
  enteredByPerson: boolean;
};

export type ApprovedTerms = {
  currency: string;
  fullRateCents: number;
  reducedRateCents: number;
  shockLimitG: number;
  tiltCounts: boolean;
};

/** What is saved in Agreement.clauses. */
export type ApprovedClauses = {
  currency: ResolvedTerm<string>;
  fullRateCents: ResolvedTerm<number>;
  reducedRateCents: ResolvedTerm<number>;
  shockLimitG: ResolvedTerm<number>;
  tiltCounts: ResolvedTerm<boolean>;
};

export type ResolveApprovalResult =
  | { ok: true; terms: ApprovedTerms; clauses: ApprovedClauses }
  | { ok: false; problems: string[] };

const TERM_LABELS: Record<TermName, string> = {
  currency: "Currency",
  fullRateCents: "Full rate",
  reducedRateCents: "Reduced rate",
  shockLimitG: "Shock limit",
  tiltCounts: "Tilt rule",
};

type TermOutcome<TValue> =
  | { ok: true; term: ResolvedTerm<TValue> }
  | { ok: false; problem: string };

function resolveTerm<TValue>(
  name: TermName,
  draft: Term<TValue>,
  submittedValue: TValue,
  submittedClause: string | undefined,
  sourceText: string,
): TermOutcome<TValue> {
  const label = TERM_LABELS[name];

  const draftClause = draft.clause;
  if (
    draft.status === "found" &&
    draft.verified &&
    draftClause !== null &&
    draft.value === submittedValue
  ) {
    return {
      ok: true,
      term: {
        value: submittedValue,
        clause: draftClause,
        status: "found",
        verified: true,
        enteredByPerson: false,
      },
    };
  }

  const reason =
    draft.status === "found" && draft.verified
      ? "you changed this value"
      : "the agreement did not clearly define this term";

  const clause = submittedClause?.trim() ?? "";
  if (clause === "") {
    return {
      ok: false,
      problem: `${label}: ${reason}, so paste the sentence from the agreement that supports it.`,
    };
  }
  if (!clauseAppearsInText(clause, sourceText)) {
    return {
      ok: false,
      problem: `${label}: the sentence you pasted does not appear in the agreement text. Copy it exactly from the agreement.`,
    };
  }
  return {
    ok: true,
    term: {
      value: submittedValue,
      clause,
      status: "found",
      verified: true,
      enteredByPerson: true,
    },
  };
}

export function resolveApproval(
  draftTerms: AgreementTerms,
  sourceText: string,
  submitted: SubmittedTerms,
): ResolveApprovalResult {
  const given = submitted.clauses ?? {};
  const problems: string[] = [];

  const collect = <TValue>(outcome: TermOutcome<TValue>) => {
    if (outcome.ok) return outcome.term;
    problems.push(outcome.problem);
    return null;
  };

  const currency = collect(
    resolveTerm("currency", draftTerms.currency, submitted.currency, given.currency, sourceText),
  );
  const fullRateCents = collect(
    resolveTerm(
      "fullRateCents",
      draftTerms.fullRateCents,
      submitted.fullRateCents,
      given.fullRateCents,
      sourceText,
    ),
  );
  const reducedRateCents = collect(
    resolveTerm(
      "reducedRateCents",
      draftTerms.reducedRateCents,
      submitted.reducedRateCents,
      given.reducedRateCents,
      sourceText,
    ),
  );
  const shockLimitG = collect(
    resolveTerm(
      "shockLimitG",
      draftTerms.shockLimitG,
      submitted.shockLimitG,
      given.shockLimitG,
      sourceText,
    ),
  );
  const tiltCounts = collect(
    resolveTerm(
      "tiltCounts",
      draftTerms.tiltCounts,
      submitted.tiltCounts,
      given.tiltCounts,
      sourceText,
    ),
  );

  if (submitted.reducedRateCents >= submitted.fullRateCents) {
    problems.push("The reduced rate must be lower than the full rate.");
  }

  if (
    problems.length > 0 ||
    !currency ||
    !fullRateCents ||
    !reducedRateCents ||
    !shockLimitG ||
    !tiltCounts
  ) {
    return { ok: false, problems };
  }

  return {
    ok: true,
    terms: {
      currency: currency.value,
      fullRateCents: fullRateCents.value,
      reducedRateCents: reducedRateCents.value,
      shockLimitG: shockLimitG.value,
      tiltCounts: tiltCounts.value,
    },
    clauses: { currency, fullRateCents, reducedRateCents, shockLimitG, tiltCounts },
  };
}
