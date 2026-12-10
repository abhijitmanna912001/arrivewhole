import { describe, expect, it, vi } from "vitest";
// The extractor module imports the OpenAI adapter; no live calls in tests.
vi.mock("../../lib/openai.ts", () => ({ parseStructured: vi.fn() }));
import {
  validateModelOutput,
  type AgreementTerms,
  type ExtractionOutcome,
  type ModelOutput,
  type Term,
} from "./extract-agreement.ts";
import {
  agreementRowToView,
  approvalToUpdateData,
  customerNameForSave,
  describeIssues,
  extractionToCreateData,
  parseStoredTerms,
  stripNul,
  stripNulDeep,
  summarizeTerms,
  toCreateResponse,
  type AgreementRow,
} from "./mappers.ts";
import { ApprovalBodySchema } from "./schemas.ts";
import type { ApprovedClauses } from "./resolve-approval.ts";

const NUL = "\u0000";

function found<T>(value: T, clause: string): Term<T> {
  return { value, clause, status: "found", verified: true };
}

function unclear<T>(clause: string | null = null, verified = false): Term<T> {
  return { value: null, clause, status: "unclear", verified };
}

function goodTerms(): AgreementTerms {
  return {
    currency: found("USD", "Amounts are in USD."),
    fullRateCents: found(250, "The full rate is USD 2.50."),
    reducedRateCents: found(175, "The reduced rate is USD 1.75."),
    shockLimitG: found(8.5, "The shock limit is 8.5 g."),
    tiltCounts: found(true, "Tilt counts."),
  };
}

function outcome(terms: AgreementTerms, sourceText = "source text"): ExtractionOutcome {
  return { ...summarizeTerms(terms), terms, sourceText };
}

describe("stripNul / stripNulDeep", () => {
  it("removes every NUL from a string", () => {
    expect(stripNul(`a${NUL}b${NUL}${NUL}c`)).toBe("abc");
    expect(stripNul("clean")).toBe("clean");
  });

  it("removes NULs from nested strings, arrays and object keys", () => {
    const input = {
      [`k${NUL}ey`]: `v${NUL}alue`,
      list: [`a${NUL}`, 1, true, null, { deep: `${NUL}x` }],
    };
    expect(stripNulDeep(input)).toEqual({
      key: "value",
      list: ["a", 1, true, null, { deep: "x" }],
    });
  });

  it("leaves numbers, booleans and null alone and does not mutate the input", () => {
    const input = { n: 1.5, b: false, z: null, s: `a${NUL}` };
    const copy = structuredClone(input);
    expect(stripNulDeep(input)).toEqual({ n: 1.5, b: false, z: null, s: "a" });
    expect(input).toEqual(copy);
  });
});

describe("extractionToCreateData", () => {
  it("sets term columns to the extracted values and saves a DRAFT", () => {
    const terms = goodTerms();
    const data = extractionToCreateData(outcome(terms, "the agreement"));
    expect(data).toEqual({
      status: "DRAFT",
      currency: "USD",
      fullRateCents: 250,
      reducedRateCents: 175,
      shockLimitG: 8.5,
      tiltCounts: true,
      clauses: terms,
      sourceText: "the agreement",
    });
  });

  it("sets unclear terms to null, keeping false for a found tilt rule", () => {
    const terms = goodTerms();
    terms.reducedRateCents = unclear("Maybe a lower rate.", true);
    terms.shockLimitG = unclear();
    terms.tiltCounts = found(false, "Tilt does not count.");
    const data = extractionToCreateData(outcome(terms));
    expect(data.reducedRateCents).toBeNull();
    expect(data.shockLimitG).toBeNull();
    expect(data.tiltCounts).toBe(false);
    expect(data.currency).toBe("USD");
  });

  it("does not set approval fields", () => {
    const data = extractionToCreateData(outcome(goodTerms()));
    expect(data).not.toHaveProperty("approvedAt");
    expect(data).not.toHaveProperty("id");
  });

  it("strips NUL from sourceText", () => {
    const data = extractionToCreateData(outcome(goodTerms(), `ab${NUL}c${NUL}`));
    expect(data.sourceText).toBe("abc");
  });

  it("strips NUL from every string inside clauses, including problem text", () => {
    const terms = goodTerms();
    terms.currency = found("USD", `Amounts${NUL} are in USD.`);
    terms.fullRateCents = {
      ...unclear<number>(`full${NUL} rate`),
      problem: `bad${NUL} value`,
    };
    const data = extractionToCreateData(outcome(terms));
    const clauses = data.clauses as Record<string, Record<string, unknown>>;
    expect(clauses.currency.clause).toBe("Amounts are in USD.");
    expect(clauses.fullRateCents.clause).toBe("full rate");
    expect(clauses.fullRateCents.problem).toBe("bad value");
    expect(JSON.stringify(data.clauses)).not.toContain("\\u0000");
  });

  it("does not change the extractor outcome it was given", () => {
    const terms = goodTerms();
    terms.currency = found("USD", `A${NUL}`);
    const input = outcome(terms, `x${NUL}`);
    extractionToCreateData(input);
    expect(input.sourceText).toBe(`x${NUL}`);
    expect(input.terms.currency.clause).toBe(`A${NUL}`);
  });
});

describe("summarizeTerms", () => {
  it("reports canApprove when every term is found and verified", () => {
    expect(summarizeTerms(goodTerms())).toEqual({
      unclearFields: [],
      unverifiedClauses: [],
      canApprove: true,
    });
  });

  it("lists unclear terms and blocks approval", () => {
    const terms = goodTerms();
    terms.shockLimitG = unclear();
    terms.tiltCounts = unclear();
    expect(summarizeTerms(terms)).toEqual({
      unclearFields: ["shockLimitG", "tiltCounts"],
      unverifiedClauses: [],
      canApprove: false,
    });
  });

  it("lists found terms whose clause is not verified and blocks approval", () => {
    const terms = goodTerms();
    terms.currency = { ...found("USD", "Made-up sentence."), verified: false };
    expect(summarizeTerms(terms)).toEqual({
      unclearFields: [],
      unverifiedClauses: ["currency"],
      canApprove: false,
    });
  });

  it("agrees with the extractor's own result for the same terms", () => {
    const docText =
      "Amounts are in USD. The full rate is USD 2.50. The shock limit is 8.5 g.";
    const model: ModelOutput = {
      currency: { value: "USD", clause: "Amounts are in USD.", status: "found" },
      fullRate: { value: 2.5, clause: "The full rate is USD 2.50.", status: "found" },
      reducedRate: { value: null, clause: null, status: "unclear" },
      shockLimitG: { value: 8.5, clause: "The shock limit is 8.5 g.", status: "found" },
      tiltCounts: { value: true, clause: "Tilt counts as damage.", status: "found" },
    };
    const extracted = validateModelOutput(model, docText);
    expect(extracted.unclearFields.length).toBeGreaterThan(0);
    expect(extracted.unverifiedClauses).toEqual(["tiltCounts"]);
    expect(summarizeTerms(extracted.terms)).toEqual({
      unclearFields: extracted.unclearFields,
      unverifiedClauses: extracted.unverifiedClauses,
      canApprove: extracted.canApprove,
    });
  });
});

describe("toCreateResponse", () => {
  it("returns id, terms and the summary", () => {
    const terms = goodTerms();
    terms.shockLimitG = unclear();
    const response = toCreateResponse("abc", outcome(terms));
    expect(response).toEqual({
      id: "abc",
      terms,
      unclearFields: ["shockLimitG"],
      unverifiedClauses: [],
      canApprove: false,
    });
  });

  it("returns the same NUL-free terms that are stored", () => {
    const terms = goodTerms();
    terms.currency = found("USD", `A${NUL}B`);
    const response = toCreateResponse("abc", outcome(terms));
    expect(response.terms.currency.clause).toBe("AB");
  });
});

describe("parseStoredTerms", () => {
  it("reads draft terms and approved terms", () => {
    expect(parseStoredTerms(goodTerms()).ok).toBe(true);
    const approved = { ...goodTerms() } as Record<string, unknown>;
    approved.currency = { ...goodTerms().currency, enteredByPerson: true };
    expect(parseStoredTerms(approved).ok).toBe(true);
  });

  it("rejects values that are not terms", () => {
    expect(parseStoredTerms(null).ok).toBe(false);
    expect(parseStoredTerms([]).ok).toBe(false);
    expect(parseStoredTerms({}).ok).toBe(false);
    expect(parseStoredTerms({ ...goodTerms(), tiltCounts: "yes" }).ok).toBe(false);
    expect(
      parseStoredTerms({
        ...goodTerms(),
        fullRateCents: { ...goodTerms().fullRateCents, value: "250" },
      }).ok,
    ).toBe(false);
  });
});

describe("agreementRowToView", () => {
  const draftRow = (overrides: Partial<AgreementRow> = {}): AgreementRow => ({
    id: "id-1",
    status: "DRAFT",
    clauses: goodTerms() as unknown as AgreementRow["clauses"],
    approvedAt: null,
    shipments: [],
    ...overrides,
  });

  it("maps a draft: no approvedAt, no shipmentId", () => {
    const result = agreementRowToView(draftRow());
    expect(result).toEqual({
      ok: true,
      view: {
        id: "id-1",
        status: "DRAFT",
        terms: goodTerms(),
        unclearFields: [],
        canApprove: true,
        approvedAt: null,
        shipmentId: null,
      },
    });
  });

  it("maps an approved agreement with its shipment and an ISO UTC time", () => {
    const result = agreementRowToView(
      draftRow({
        status: "APPROVED",
        approvedAt: new Date("2025-12-09T10:30:00.000Z"),
        shipments: [{ id: "ship-1" }],
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      view: {
        status: "APPROVED",
        approvedAt: "2025-12-09T10:30:00.000Z",
        shipmentId: "ship-1",
      },
    });
  });

  it("computes unclearFields and canApprove from the stored terms", () => {
    const terms = goodTerms();
    terms.reducedRateCents = unclear("Vague.", true);
    const result = agreementRowToView(
      draftRow({ clauses: terms as unknown as AgreementRow["clauses"] }),
    );
    expect(result).toMatchObject({
      ok: true,
      view: { unclearFields: ["reducedRateCents"], canApprove: false },
    });
  });

  it("uses the same summary as the POST response", () => {
    const terms = goodTerms();
    terms.shockLimitG = unclear();
    const view = agreementRowToView(
      draftRow({ clauses: terms as unknown as AgreementRow["clauses"] }),
    );
    const post = toCreateResponse("id-1", outcome(terms));
    expect(view.ok && view.view.unclearFields).toEqual(post.unclearFields);
    expect(view.ok && view.view.canApprove).toBe(post.canApprove);
  });

  it("reports corrupt clauses instead of throwing", () => {
    const result = agreementRowToView(
      draftRow({ clauses: { currency: 1 } as unknown as AgreementRow["clauses"] }),
    );
    expect(result).toEqual({ ok: false, reason: "CORRUPT_CLAUSES" });
  });
});

describe("approvalToUpdateData", () => {
  const clause = <T>(value: T, text: string) => ({
    value,
    clause: text,
    status: "found" as const,
    verified: true as const,
    enteredByPerson: false,
  });
  const clauses: ApprovedClauses = {
    currency: clause("USD", "c1"),
    fullRateCents: clause(250, "c2"),
    reducedRateCents: clause(175, "c3"),
    shockLimitG: clause(8.5, "c4"),
    tiltCounts: clause(true, "c5"),
  };
  const terms = {
    currency: "USD",
    fullRateCents: 250,
    reducedRateCents: 175,
    shockLimitG: 8.5,
    tiltCounts: true,
  };

  it("sets APPROVED, the time, the five columns and the resolved clauses", () => {
    const now = new Date("2025-12-09T10:30:00.000Z");
    expect(approvalToUpdateData({ terms, clauses }, now)).toEqual({
      status: "APPROVED",
      approvedAt: now,
      ...terms,
      clauses,
    });
  });

  it("produces clauses that GET can read back", () => {
    const data = approvalToUpdateData({ terms, clauses }, new Date());
    expect(parseStoredTerms(data.clauses).ok).toBe(true);
  });
});

describe("customerNameForSave", () => {
  it("strips NUL and keeps the rest", () => {
    expect(customerNameForSave(`arrivewhole-${NUL}buyer`)).toBe("arrivewhole-buyer");
  });
});

describe("describeIssues", () => {
  it("joins path and message for each issue", () => {
    const result = ApprovalBodySchema.safeParse({ customerName: "", fullRateCents: "x" });
    expect(result.success).toBe(false);
    if (result.success) return;
    const text = describeIssues(result.error);
    expect(text).toContain("customerName: ");
    expect(text).toContain("fullRateCents: ");
    expect(text).toContain("; ");
  });

  it("uses only the message when the path is empty", () => {
    const result = ApprovalBodySchema.safeParse(null);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(describeIssues(result.error)).not.toMatch(/^: /);
  });
});
