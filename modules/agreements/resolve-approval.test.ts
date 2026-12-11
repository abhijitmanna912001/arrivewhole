import { describe, expect, it } from "vitest";
import type { AgreementTerms, Term } from "./extract-agreement.ts";
import { resolveApproval } from "./resolve-approval.ts";
import type { SubmittedTerms } from "./schemas.ts";

const CLAUSES = {
  currency: "All amounts in this agreement are stated in USD.",
  fullRateCents: "The full rate is USD 2.50 per carton.",
  reducedRateCents:
    "A reduced rate of USD 1.75 per carton applies to any carton recording a shock above 8.5 g.",
  shockLimitG: "The shock limit is 8.5 g.",
  tiltCounts: "A recorded tilt event also triggers the reduced rate.",
};

// Extra sentences the agreement contains, which a reviewer may cite when
// entering their own value.
const EXTRA = {
  fullRate300: "For express cartons the full rate is USD 3.00 per carton.",
  reduced300: "Damaged cartons are billed at USD 3.00 per carton.",
  reduced200: "A discount rate of USD 2.00 per carton may be agreed.",
  limit10: "Cartons are inspected against a shock limit of 10 g.",
};

const SOURCE = [...Object.values(CLAUSES), ...Object.values(EXTRA)].join(" ");

function found<T>(value: T, clause: string): Term<T> {
  return { value, clause, status: "found", verified: true };
}

function unclear<T>(clause: string | null = null): Term<T> {
  return { value: null, clause, status: "unclear", verified: false };
}

function draft(overrides: Partial<AgreementTerms> = {}): AgreementTerms {
  return {
    currency: found("USD", CLAUSES.currency),
    fullRateCents: found(250, CLAUSES.fullRateCents),
    reducedRateCents: found(175, CLAUSES.reducedRateCents),
    shockLimitG: found(8.5, CLAUSES.shockLimitG),
    tiltCounts: found(true, CLAUSES.tiltCounts),
    ...overrides,
  };
}

function submit(overrides: Partial<SubmittedTerms> = {}): SubmittedTerms {
  return {
    currency: "USD",
    fullRateCents: 250,
    reducedRateCents: 175,
    shockLimitG: 8.5,
    tiltCounts: true,
    ...overrides,
  };
}

function expectProblems(result: ReturnType<typeof resolveApproval>) {
  if (result.ok) throw new Error("expected problems, got ok");
  return result.problems;
}

function expectOk(result: ReturnType<typeof resolveApproval>) {
  if (!result.ok) throw new Error(`expected ok, got: ${result.problems.join(" | ")}`);
  return result;
}

describe("resolveApproval: unchanged terms", () => {
  it("accepts all terms unchanged and keeps the draft clauses", () => {
    const result = expectOk(resolveApproval(draft(), SOURCE, submit()));
    expect(result.terms).toEqual({
      currency: "USD",
      fullRateCents: 250,
      reducedRateCents: 175,
      shockLimitG: 8.5,
      tiltCounts: true,
    });
    expect(result.clauses).toEqual({
      currency: { value: "USD", clause: CLAUSES.currency, status: "found", verified: true, enteredByPerson: false },
      fullRateCents: { value: 250, clause: CLAUSES.fullRateCents, status: "found", verified: true, enteredByPerson: false },
      reducedRateCents: { value: 175, clause: CLAUSES.reducedRateCents, status: "found", verified: true, enteredByPerson: false },
      shockLimitG: { value: 8.5, clause: CLAUSES.shockLimitG, status: "found", verified: true, enteredByPerson: false },
      tiltCounts: { value: true, clause: CLAUSES.tiltCounts, status: "found", verified: true, enteredByPerson: false },
    });
  });

  it("ignores a clause submitted for an unchanged term", () => {
    const result = expectOk(
      resolveApproval(
        draft(),
        SOURCE,
        submit({ clauses: { fullRateCents: "something that is not in the agreement" } }),
      ),
    );
    expect(result.clauses.fullRateCents.clause).toBe(CLAUSES.fullRateCents);
    expect(result.clauses.fullRateCents.enteredByPerson).toBe(false);
  });

  it("accepts an unchanged false tilt rule", () => {
    const result = expectOk(
      resolveApproval(
        draft({ tiltCounts: found(false, "Tilt does not count.") }),
        `${SOURCE} Tilt does not count.`,
        submit({ tiltCounts: false }),
      ),
    );
    expect(result.clauses.tiltCounts.enteredByPerson).toBe(false);
  });
});

describe("resolveApproval: terms entered by a person", () => {
  it("accepts one changed value with a clause that is in the agreement", () => {
    const result = expectOk(
      resolveApproval(
        draft(),
        SOURCE,
        submit({
          fullRateCents: 300,
          clauses: { fullRateCents: EXTRA.fullRate300 },
        }),
      ),
    );
    expect(result.terms.fullRateCents).toBe(300);
    expect(result.clauses.fullRateCents).toEqual({
      value: 300,
      clause: EXTRA.fullRate300,
      status: "found",
      verified: true,
      enteredByPerson: true,
    });
    // The other terms stay as extracted.
    expect(result.clauses.currency.enteredByPerson).toBe(false);
    expect(result.clauses.reducedRateCents.enteredByPerson).toBe(false);
    expect(result.clauses.shockLimitG.enteredByPerson).toBe(false);
    expect(result.clauses.tiltCounts.enteredByPerson).toBe(false);
  });

  it("rejects a changed value with no clause, naming the term", () => {
    const problems = expectProblems(
      resolveApproval(draft(), SOURCE, submit({ fullRateCents: 300 })),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^Full rate:/);
    expect(problems[0]).toMatch(/changed/);
  });

  it("rejects a clause that is only whitespace", () => {
    const problems = expectProblems(
      resolveApproval(
        draft(),
        SOURCE,
        submit({ fullRateCents: 300, clauses: { fullRateCents: "  \n\t " } }),
      ),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^Full rate:/);
  });

  it("rejects a changed value whose clause is not in the agreement text", () => {
    const problems = expectProblems(
      resolveApproval(
        draft(),
        SOURCE,
        submit({
          fullRateCents: 300,
          clauses: { fullRateCents: "The full rate is USD 3.00 for all goods." },
        }),
      ),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^Full rate:/);
    expect(problems[0]).toMatch(/does not appear in the agreement/);
  });

  it("accepts an unclear term filled in with a real clause", () => {
    const result = expectOk(
      resolveApproval(
        draft({ shockLimitG: unclear() }),
        SOURCE,
        submit({ shockLimitG: 10, clauses: { shockLimitG: EXTRA.limit10 } }),
      ),
    );
    expect(result.terms.shockLimitG).toBe(10);
    expect(result.clauses.shockLimitG).toEqual({
      value: 10,
      clause: EXTRA.limit10,
      status: "found",
      verified: true,
      enteredByPerson: true,
    });
  });

  it("requires a clause for an unclear term, even if the value matches nothing", () => {
    const problems = expectProblems(
      resolveApproval(draft({ shockLimitG: unclear() }), SOURCE, submit()),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^Shock limit:/);
    expect(problems[0]).toMatch(/did not clearly define/);
  });

  it("treats a found but unverified draft term as needing a clause, even with the same value", () => {
    const unverified: Term<number> = {
      value: 250,
      clause: "The full rate is USD 2.50 for everything.",
      status: "found",
      verified: false,
    };
    const problems = expectProblems(
      resolveApproval(draft({ fullRateCents: unverified }), SOURCE, submit()),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^Full rate:/);

    const result = expectOk(
      resolveApproval(
        draft({ fullRateCents: unverified }),
        SOURCE,
        submit({ clauses: { fullRateCents: CLAUSES.fullRateCents } }),
      ),
    );
    expect(result.clauses.fullRateCents.enteredByPerson).toBe(true);
  });

  it("treats an unclear draft term with an old quote as needing the person's clause", () => {
    const result = expectOk(
      resolveApproval(
        draft({ currency: unclear("Prices are in dollars.") }),
        SOURCE,
        submit({ clauses: { currency: CLAUSES.currency } }),
      ),
    );
    expect(result.clauses.currency.clause).toBe(CLAUSES.currency);
    expect(result.clauses.currency.enteredByPerson).toBe(true);
  });

  describe.each([
    ["a non-USD draft currency", found("EUR", "All amounts in this agreement are stated in EUR.")],
    ["an unclear draft currency", unclear<string>("Prices are in dollars.")],
  ])("submitting USD against %s", (_label, draftCurrency) => {
    it("needs a pasted clause", () => {
      const problems = expectProblems(
        resolveApproval(draft({ currency: draftCurrency }), SOURCE, submit()),
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^Currency:/);
    });

    it("rejects a clause that is not in the agreement", () => {
      const problems = expectProblems(
        resolveApproval(
          draft({ currency: draftCurrency }),
          SOURCE,
          submit({ clauses: { currency: "All amounts are in US dollars." } }),
        ),
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^Currency: the sentence you pasted does not appear/);
    });

    it("accepts a clause from the agreement that supports USD", () => {
      const result = expectOk(
        resolveApproval(
          draft({ currency: draftCurrency }),
          SOURCE,
          submit({ clauses: { currency: CLAUSES.currency } }),
        ),
      );
      expect(result.terms.currency).toBe("USD");
      expect(result.clauses.currency.clause).toBe(CLAUSES.currency);
      expect(result.clauses.currency.enteredByPerson).toBe(true);
    });
  });

  it("saves the clause trimmed", () => {
    const result = expectOk(
      resolveApproval(
        draft(),
        SOURCE,
        submit({
          fullRateCents: 300,
          clauses: { fullRateCents: `  ${EXTRA.fullRate300}\n` },
        }),
      ),
    );
    expect(result.clauses.fullRateCents.clause).toBe(EXTRA.fullRate300);
  });
});

describe("resolveApproval: reduced rate must be below the full rate", () => {
  it("rejects a reduced rate equal to the full rate", () => {
    const problems = expectProblems(
      resolveApproval(
        draft(),
        SOURCE,
        submit({ reducedRateCents: 250, clauses: { reducedRateCents: EXTRA.fullRate300 } }),
      ),
    );
    expect(problems).toEqual(["The reduced rate must be lower than the full rate."]);
  });

  it("rejects a reduced rate above the full rate", () => {
    const problems = expectProblems(
      resolveApproval(
        draft(),
        SOURCE,
        submit({ reducedRateCents: 300, clauses: { reducedRateCents: EXTRA.reduced300 } }),
      ),
    );
    expect(problems).toEqual(["The reduced rate must be lower than the full rate."]);
  });

  it("accepts a reduced rate one cent below the full rate", () => {
    const result = expectOk(
      resolveApproval(
        draft(),
        SOURCE,
        submit({ reducedRateCents: 249, clauses: { reducedRateCents: EXTRA.reduced200 } }),
      ),
    );
    expect(result.terms.reducedRateCents).toBe(249);
  });
});

describe("resolveApproval: several problems at once", () => {
  it("reports every problem, not just the first", () => {
    const problems = expectProblems(
      resolveApproval(
        draft({
          currency: found("EUR", "All amounts in this agreement are stated in EUR."),
          tiltCounts: unclear(),
        }),
        SOURCE,
        submit({
          currency: "USD", // differs from the draft's EUR, no clause
          fullRateCents: 200, // changed, clause not in agreement
          reducedRateCents: 200, // not below full rate, clause is real
          tiltCounts: false, // unclear in draft, no clause
          clauses: {
            fullRateCents: "The full rate is USD 2.00 per carton.",
            reducedRateCents: EXTRA.reduced200,
          },
        }),
      ),
    );
    expect(problems).toHaveLength(4);
    expect(problems.some((p) => p.startsWith("Currency:"))).toBe(true);
    expect(problems.some((p) => p.startsWith("Full rate:"))).toBe(true);
    expect(problems.some((p) => p.startsWith("Tilt rule:"))).toBe(true);
    expect(problems).toContain("The reduced rate must be lower than the full rate.");
  });
});

describe("resolveApproval: whitespace and line wraps in the pasted clause", () => {
  it("matches a clause with different spacing and line breaks", () => {
    const pasted = "For express   cartons the\nfull rate is\tUSD 3.00\r\nper carton.";
    const result = expectOk(
      resolveApproval(
        draft(),
        SOURCE,
        submit({ fullRateCents: 300, clauses: { fullRateCents: pasted } }),
      ),
    );
    expect(result.clauses.fullRateCents.enteredByPerson).toBe(true);
  });

  it("matches when the agreement text lost a space at a line wrap", () => {
    const source = `${SOURCE} The buyer may allowa reasonable period for inspection.`;
    const result = expectOk(
      resolveApproval(
        draft(),
        source,
        submit({
          fullRateCents: 300,
          clauses: { fullRateCents: "The buyer may allow a reasonable period for inspection." },
        }),
      ),
    );
    expect(result.clauses.fullRateCents.verified).toBe(true);
  });

  it("matches curly quotes and dashes in the agreement against straight ones", () => {
    const source = `${SOURCE} The \u201Cexpress\u201D rate \u2014 USD 3.00 \u2014 applies.`;
    expectOk(
      resolveApproval(
        draft(),
        source,
        submit({
          fullRateCents: 300,
          clauses: { fullRateCents: 'The "express" rate - USD 3.00 - applies.' },
        }),
      ),
    );
  });

  it("still rejects a clause where one digit differs", () => {
    const problems = expectProblems(
      resolveApproval(
        draft(),
        SOURCE,
        submit({
          fullRateCents: 300,
          clauses: { fullRateCents: "For express cartons the full rate is USD 3.01 per carton." },
        }),
      ),
    );
    expect(problems[0]).toMatch(/does not appear/);
  });
});
