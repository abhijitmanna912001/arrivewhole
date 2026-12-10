import { describe, expect, it } from "vitest";
import {
  MAX_DATA_ROWS,
  parseEvidenceCsv,
  type EvidenceFileError,
  type ParsedEvidence,
} from "./parse-evidence-csv";
import { rateShipment } from "./rate-carton";

const HEADER = "carton_id,recorded_at,shock_g,tilted";

function csv(...lines: string[]): string {
  return [HEADER, ...lines].join("\n");
}

function expectParsed(result: ParsedEvidence | EvidenceFileError): ParsedEvidence {
  if ("fileError" in result) {
    throw new Error(`Unexpected file error: ${result.fileError}`);
  }
  return result;
}

function expectFileError(result: ParsedEvidence | EvidenceFileError): string {
  if (!("fileError" in result)) {
    throw new Error("Expected a file error");
  }
  return result.fileError;
}

describe("parseEvidenceCsv: clean file", () => {
  it("accepts every row and groups readings by carton", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(
          "C1,2025-01-31T10:00:00Z,1.5,false",
          "C1,2025-01-31T10:05:00Z,3,true",
          "C2,2025-01-31T10:00:00.250Z,0,0",
        ),
      ),
    );
    expect(result.rejected).toEqual([]);
    expect(result.reviewCartonIds).toEqual([]);
    expect(result.readings).toEqual([
      {
        cartonId: "C1",
        recordedAt: new Date("2025-01-31T10:00:00Z"),
        shockG: 1.5,
        tilted: false,
      },
      {
        cartonId: "C1",
        recordedAt: new Date("2025-01-31T10:05:00Z"),
        shockG: 3,
        tilted: true,
      },
      {
        cartonId: "C2",
        recordedAt: new Date("2025-01-31T10:00:00.250Z"),
        shockG: 0,
        tilted: false,
      },
    ]);
    expect(result.readingsByCartonId).toEqual({
      C1: [
        { shockG: 1.5, tilted: false },
        { shockG: 3, tilted: true },
      ],
      C2: [{ shockG: 0, tilted: false }],
    });
  });

  it("converts offsets to the same UTC instant", () => {
    const result = expectParsed(
      parseEvidenceCsv(csv("C1,2025-01-31T15:30:00+05:30,1,false")),
    );
    expect(result.readings[0].recordedAt.toISOString()).toBe(
      "2025-01-31T10:00:00.000Z",
    );
  });

  it("accepts true/false/1/0 in any case and trims spaces", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(
          " C1 , 2025-01-31T10:00:00Z , 1 , TRUE ",
          "C1,2025-01-31T10:01:00Z,1,False",
          "C1,2025-01-31T10:02:00Z,1,1",
          "C1,2025-01-31T10:03:00Z,1,0",
        ),
      ),
    );
    expect(result.rejected).toEqual([]);
    expect(result.readings.map((r) => r.tilted)).toEqual([
      true,
      false,
      true,
      false,
    ]);
    expect(result.readings[0].cartonId).toBe("C1");
  });

  it("ignores extra columns and a leading byte order mark", () => {
    const text = `\uFEFFnote,${HEADER}\nhello,C1,2025-01-31T10:00:00Z,2,false`;
    const result = expectParsed(parseEvidenceCsv(text));
    expect(result.rejected).toEqual([]);
    expect(result.readings).toHaveLength(1);
  });

  it("skips blank lines without using up a row number", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv("", "C1,2025-01-31T10:00:00Z,1,false", "", "C2,bad,1,false"),
      ),
    );
    expect(result.readings).toHaveLength(1);
    expect(result.rejected.map((r) => r.row)).toEqual([2]);
  });
});

describe("parseEvidenceCsv: file-level errors", () => {
  it("names every missing column", () => {
    const text = "carton_id,shock_g\nC1,1";
    const message = expectFileError(parseEvidenceCsv(text));
    expect(message).toContain("recorded_at");
    expect(message).toContain("tilted");
    expect(message).toMatch(/missing required column\(s\): recorded_at, tilted\./);
  });

  it("names a single missing column", () => {
    const text = "carton_id,recorded_at,shock_g\nC1,2025-01-31T10:00:00Z,1";
    expect(expectFileError(parseEvidenceCsv(text))).toMatch(
      /missing required column\(s\): tilted\./,
    );
  });

  it("matches column names exactly", () => {
    const text = "Carton_ID,recorded_at,shock_g,tilted\nC1,2025-01-31T10:00:00Z,1,false";
    expect(expectFileError(parseEvidenceCsv(text))).toContain("carton_id");
  });

  it.each([["empty string", ""], ["only whitespace", "  \n \r\n"]])(
    "rejects an empty file (%s)",
    (_name, text) => {
      expect(expectFileError(parseEvidenceCsv(text))).toBe("The file is empty.");
    },
  );

  it("rejects a file with a header but no data rows", () => {
    expect(expectFileError(parseEvidenceCsv(HEADER))).toBe(
      "The file has a header row but no data rows.",
    );
    expect(expectFileError(parseEvidenceCsv(`${HEADER}\n\n  \n`))).toBe(
      "The file has a header row but no data rows.",
    );
  });

  it("rejects an unclosed quote instead of guessing at the rows", () => {
    const text = csv('"C1,2025-01-31T10:00:00Z,1,false', "C2,2025-01-31T10:00:00Z,1,false");
    expect(expectFileError(parseEvidenceCsv(text))).toMatch(/quote/);
  });
});

describe("parseEvidenceCsv: row limit", () => {
  const rows = (count: number) =>
    Array.from(
      { length: count },
      (_, i) => `C${i},2025-01-31T10:00:00Z,1,false`,
    );

  it(`accepts exactly ${MAX_DATA_ROWS} data rows`, () => {
    const result = expectParsed(parseEvidenceCsv(csv(...rows(MAX_DATA_ROWS))));
    expect(result.readings).toHaveLength(MAX_DATA_ROWS);
    expect(result.rejected).toEqual([]);
  });

  it(`rejects more than ${MAX_DATA_ROWS} data rows`, () => {
    const message = expectFileError(
      parseEvidenceCsv(csv(...rows(MAX_DATA_ROWS + 1))),
    );
    expect(message).toContain(String(MAX_DATA_ROWS));
  });

  it("does not count blank lines towards the limit", () => {
    const lines = [...rows(MAX_DATA_ROWS), "", ""];
    expect(parseEvidenceCsv(csv(...lines))).not.toHaveProperty("fileError");
  });
});

describe("parseEvidenceCsv: bad shock_g", () => {
  it.each([
    ["text", "abc", /shock_g "abc" is not a number/],
    ["NaN", "NaN", /shock_g "NaN" is not a number/],
    ["Infinity", "Infinity", /shock_g "Infinity" is not a number/],
    ["hex", "0x10", /is not a number/],
    ["blank", "", /shock_g is blank/],
    ["negative", "-0.5", /shock_g "-0.5" is negative, it must be 0 or more/],
    ["overflow", "1e999", /too large/],
  ])("rejects %s", (_name, value, reason) => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(`C1,2025-01-31T10:00:00Z,${value},false`, "C2,2025-01-31T10:00:00Z,1,false"),
      ),
    );
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].row).toBe(1);
    expect(result.rejected[0].cartonId).toBe("C1");
    expect(result.rejected[0].reason).toMatch(/^Data row 1: /);
    expect(result.rejected[0].reason).toMatch(reason);
    expect(result.readingsByCartonId).toEqual({
      C2: [{ shockG: 1, tilted: false }],
    });
    expect(result.reviewCartonIds).toEqual(["C1"]);
  });

  it("accepts zero, negative zero and exponent notation", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(
          "C1,2025-01-31T10:00:00Z,0,false",
          "C1,2025-01-31T10:01:00Z,-0,false",
          "C1,2025-01-31T10:02:00Z,1e2,false",
        ),
      ),
    );
    expect(result.rejected).toEqual([]);
    expect(result.readings.map((r) => r.shockG)).toEqual([0, 0, 100]);
    expect(Object.is(result.readings[1].shockG, 0)).toBe(true);
  });
});

describe("parseEvidenceCsv: bad recorded_at", () => {
  it.each([
    ["no offset", "2025-01-31T10:00:00"],
    ["date only", "2025-01-31"],
    ["space instead of T", "2025-01-31 10:00:00Z"],
    ["impossible date", "2025-02-30T10:00:00Z"],
    ["impossible month", "2025-13-01T10:00:00Z"],
    ["impossible hour", "2025-01-31T25:00:00Z"],
    ["not a date", "yesterday"],
    ["blank", ""],
  ])("rejects %s", (_name, value) => {
    const result = expectParsed(
      parseEvidenceCsv(csv(`C1,${value},1,false`, "C2,2025-01-31T10:00:00Z,1,false")),
    );
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({ row: 1, cartonId: "C1" });
    expect(result.rejected[0].reason).toMatch(/^Data row 1: recorded_at /);
    expect(result.readings.map((r) => r.cartonId)).toEqual(["C2"]);
  });

  it("explains how to fix a missing offset", () => {
    const result = expectParsed(
      parseEvidenceCsv(csv("C1,2025-01-31T10:00:00,1,false")),
    );
    expect(result.rejected[0].reason).toContain("UTC offset or Z");
  });
});

describe("parseEvidenceCsv: bad tilted", () => {
  it.each([["yes"], ["2"], ["t"], [""]])("rejects %j", (value) => {
    const result = expectParsed(
      parseEvidenceCsv(csv(`C1,2025-01-31T10:00:00Z,1,${value}`)),
    );
    expect(result.readings).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].reason).toMatch(/^Data row 1: tilted /);
    expect(result.reviewCartonIds).toEqual(["C1"]);
  });

  it("tells the reviewer which values are allowed", () => {
    const result = expectParsed(
      parseEvidenceCsv(csv("C1,2025-01-31T10:00:00Z,1,yes")),
    );
    expect(result.rejected[0].reason).toBe(
      'Data row 1: tilted "yes" is not recognised, use true, false, 1 or 0',
    );
  });
});

describe("parseEvidenceCsv: duplicates", () => {
  it("rejects the second row with the same carton and time", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(
          "C1,2025-01-31T10:00:00Z,1,false",
          "C2,2025-01-31T10:00:00Z,1,false",
          "C1,2025-01-31T10:00:00Z,9,true",
        ),
      ),
    );
    expect(result.readingsByCartonId.C1).toEqual([{ shockG: 1, tilted: false }]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({ row: 3, cartonId: "C1" });
    expect(result.rejected[0].reason).toMatch(/^Data row 3: /);
    expect(result.rejected[0].reason).toContain("data row 1");
    expect(result.reviewCartonIds).toEqual(["C1"]);
  });

  it("treats Z and +00:00 and other offsets for one instant as duplicates", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(
          "C1,2025-01-31T10:00:00Z,1,false",
          "C1,2025-01-31T10:00:00+00:00,1,false",
          "C1,2025-01-31T15:30:00+05:30,1,false",
          "C1,2025-01-31T10:00:00.000Z,1,false",
        ),
      ),
    );
    expect(result.readings).toHaveLength(1);
    expect(result.rejected.map((r) => r.row)).toEqual([2, 3, 4]);
  });

  it("does not treat the same time on different cartons as a duplicate", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv("C1,2025-01-31T10:00:00Z,1,false", "C2,2025-01-31T10:00:00Z,1,false"),
      ),
    );
    expect(result.rejected).toEqual([]);
  });
});

describe("parseEvidenceCsv: blank carton_id", () => {
  it("rejects with cartonId null and keeps it out of reviewCartonIds", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(",2025-01-31T10:00:00Z,1,false", "   ,2025-01-31T10:00:00Z,1,false"),
      ),
    );
    expect(result.readings).toEqual([]);
    expect(result.reviewCartonIds).toEqual([]);
    expect(result.rejected).toEqual([
      { row: 1, cartonId: null, reason: "Data row 1: carton_id is blank" },
      { row: 2, cartonId: null, reason: "Data row 2: carton_id is blank" },
    ]);
  });
});

describe("parseEvidenceCsv: rows with the wrong number of values", () => {
  it("rejects short and long rows and keeps the carton id", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(
          "C1,2025-01-31T10:00:00Z,1",
          "C2,2025-01-31T10:00:00Z,1,false,extra",
          "C3,2025-01-31T10:00:00Z,1,false",
        ),
      ),
    );
    expect(result.rejected).toEqual([
      {
        row: 1,
        cartonId: "C1",
        reason: "Data row 1: has fewer values than the header has columns",
      },
      {
        row: 2,
        cartonId: "C2",
        reason: "Data row 2: has more values than the header has columns",
      },
    ]);
    expect(result.reviewCartonIds).toEqual(["C1", "C2"]);
    expect(Object.keys(result.readingsByCartonId)).toEqual(["C3"]);
  });
});

describe("parseEvidenceCsv: mixed carton", () => {
  it("lists a carton with one good and one bad row in both outputs", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(
          "C1,2025-01-31T10:00:00Z,1,false",
          "C1,2025-01-31T10:05:00Z,abc,false",
          "C2,2025-01-31T10:00:00Z,1,false",
          "C1,2025-01-31T10:10:00Z,-1,false",
        ),
      ),
    );
    expect(result.readingsByCartonId.C1).toEqual([{ shockG: 1, tilted: false }]);
    expect(result.readingsByCartonId.C2).toEqual([{ shockG: 1, tilted: false }]);
    expect(result.rejected.map((r) => r.row)).toEqual([2, 4]);
    // Listed once, although two of its rows were rejected.
    expect(result.reviewCartonIds).toEqual(["C1"]);
  });

  it("reports several problems in one row together", () => {
    const result = expectParsed(
      parseEvidenceCsv(csv("C1,not-a-date,abc,maybe")),
    );
    expect(result.rejected).toHaveLength(1);
    const { reason } = result.rejected[0];
    expect(reason).toMatch(/^Data row 1: /);
    expect(reason).toContain("recorded_at");
    expect(reason).toContain("shock_g");
    expect(reason).toContain("tilted");
  });
});

describe("parseEvidenceCsv: quoting and line endings", () => {
  it("reads quoted fields, including commas and escaped quotes", () => {
    const text = csv(
      '"C,1","2025-01-31T10:00:00Z","1.5","false"',
      '"C ""2""",2025-01-31T10:00:00Z,2,true',
    );
    const result = expectParsed(parseEvidenceCsv(text));
    expect(result.rejected).toEqual([]);
    expect(Object.keys(result.readingsByCartonId)).toEqual(["C,1", 'C "2"']);
  });

  it("reads Windows line endings, with or without a final newline", () => {
    const body = [
      HEADER,
      "C1,2025-01-31T10:00:00Z,1,false",
      "C2,2025-01-31T10:00:00Z,2,true",
    ].join("\r\n");
    for (const text of [body, `${body}\r\n`]) {
      const result = expectParsed(parseEvidenceCsv(text));
      expect(result.rejected).toEqual([]);
      expect(result.readings.map((r) => r.cartonId)).toEqual(["C1", "C2"]);
      expect(result.readings[1].tilted).toBe(true);
    }
  });

  it("reads a quoted field that spans a line break", () => {
    const text = csv('"C1\nA",2025-01-31T10:00:00Z,1,false');
    const result = expectParsed(parseEvidenceCsv(text));
    expect(result.readings[0].cartonId).toBe("C1\nA");
  });
});

describe("parseEvidenceCsv: safety and integration", () => {
  it("handles carton ids that match Object prototype names", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(
          "__proto__,2025-01-31T10:00:00Z,1,false",
          "constructor,2025-01-31T10:00:00Z,1,false",
        ),
      ),
    );
    expect(Object.keys(result.readingsByCartonId)).toEqual([
      "__proto__",
      "constructor",
    ]);
    expect(Object.getPrototypeOf(result.readingsByCartonId)).toBe(
      Object.prototype,
    );
  });

  it("produces output that rateShipment accepts", () => {
    const result = expectParsed(
      parseEvidenceCsv(
        csv(
          "OK,2025-01-31T10:00:00Z,1,false",
          "HARD,2025-01-31T10:00:00Z,9,false",
          "MIXED,2025-01-31T10:00:00Z,1,false",
          "MIXED,2025-01-31T10:01:00Z,oops,false",
          "ONLYBAD,2025-01-31T10:00:00Z,-3,false",
        ),
      ),
    );
    const lines = rateShipment(
      { status: "APPROVED", shockLimitG: 5, tiltCounts: true },
      result.readingsByCartonId,
      result.reviewCartonIds,
    );
    expect(lines.map((l) => [l.cartonId, l.result])).toEqual([
      ["OK", "FULL"],
      ["HARD", "REDUCED"],
      ["MIXED", "REVIEW"],
      ["ONLYBAD", "REVIEW"],
    ]);
  });
});
