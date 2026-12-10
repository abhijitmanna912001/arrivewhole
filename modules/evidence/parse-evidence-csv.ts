// Pure CSV parser and validator for shock/tilt evidence (FR3). No database,
// network, Prisma or clock access. Bad rows are rejected with a plain-language
// reason and never stop the other rows. Reasons are shown to a human reviewer.
import Papa from "papaparse";
import { z } from "zod";

export const MAX_DATA_ROWS = 5000;

const REQUIRED_COLUMNS = [
  "carton_id",
  "recorded_at",
  "shock_g",
  "tilted",
] as const;

export type EvidenceReading = {
  cartonId: string;
  recordedAt: Date;
  shockG: number;
  tilted: boolean;
};

export type RejectedRow = {
  /** 1-based data row number. The header row is not counted. */
  row: number;
  cartonId: string | null;
  reason: string;
};

export type ParsedEvidence = {
  readings: EvidenceReading[];
  readingsByCartonId: Record<string, { shockG: number; tilted: boolean }[]>;
  rejected: RejectedRow[];
  reviewCartonIds: string[];
};

export type EvidenceFileError = { fileError: string };

// Plain decimal literals only. Number() alone would accept "" (0) and "0x10" (16).
const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i;

const TILTED_VALUES: Record<string, boolean> = {
  true: true,
  false: false,
  "1": true,
  "0": false,
};

// Quoted, truncated and escaped, so odd input stays readable in one line.
function show(value: unknown): string {
  const text = typeof value === "string" ? value : String(value);
  return JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}...` : text);
}

const requiredText = (column: string) =>
  z.string({ error: `${column} is missing` });

const rowSchema = z.object({
  carton_id: requiredText("carton_id").trim().min(1, "carton_id is blank"),

  recorded_at: requiredText("recorded_at")
    .trim()
    .pipe(
      z.iso.datetime({
        offset: true,
        error: (issue) =>
          issue.input === ""
            ? "recorded_at is blank"
            : `recorded_at ${show(issue.input)} is not a valid date and time with a UTC offset or Z (for example 2025-01-31T10:00:00Z)`,
      }),
    )
    .transform((value, ctx) => {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) {
        ctx.issues.push({
          code: "custom",
          message: `recorded_at ${show(value)} is not a real date and time`,
          input: value,
        });
        return z.NEVER;
      }
      return date;
    }),

  shock_g: requiredText("shock_g")
    .trim()
    .transform((value, ctx) => {
      const fail = (message: string) => {
        ctx.issues.push({ code: "custom", message, input: value });
        return z.NEVER;
      };
      if (value === "") return fail("shock_g is blank");
      if (!DECIMAL.test(value)) {
        return fail(`shock_g ${show(value)} is not a number`);
      }
      const number = Number(value);
      if (!Number.isFinite(number)) {
        return fail(`shock_g ${show(value)} is too large to be a real reading`);
      }
      if (number < 0) {
        return fail(`shock_g ${show(value)} is negative, it must be 0 or more`);
      }
      return number + 0; // turns -0 into 0
    }),

  tilted: requiredText("tilted")
    .trim()
    .transform((value, ctx) => {
      const parsed = TILTED_VALUES[value.toLowerCase()];
      if (parsed === undefined) {
        ctx.issues.push({
          code: "custom",
          message:
            value === ""
              ? "tilted is blank"
              : `tilted ${show(value)} is not recognised, use true, false, 1 or 0`,
          input: value,
        });
        return z.NEVER;
      }
      return parsed;
    }),
});

function fileError(message: string): EvidenceFileError {
  return { fileError: message };
}

function cartonIdOf(row: Record<string, unknown>): string | null {
  const value = row.carton_id;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function parseEvidenceCsv(
  text: string,
): ParsedEvidence | EvidenceFileError {
  const content = text.replace(/^\uFEFF/, "");
  if (content.trim() === "") {
    return fileError("The file is empty.");
  }

  const parsed = Papa.parse<Record<string, unknown>>(content, {
    header: true,
    delimiter: ",",
    skipEmptyLines: "greedy",
    transformHeader: (header) => header.trim(),
    // One more than the limit is enough to know the file is too long, and it
    // stops a huge file from being parsed in full.
    preview: MAX_DATA_ROWS + 1,
  });

  // An unclosed or misplaced quote makes every later row unreliable.
  if (parsed.errors.some((error) => error.type === "Quotes")) {
    return fileError(
      "The file has a quote character that is not closed or is in the wrong place, so the rows cannot be read reliably. Fix the quoting and upload it again.",
    );
  }

  const fields = parsed.meta.fields ?? [];
  const missing = REQUIRED_COLUMNS.filter((column) => !fields.includes(column));
  if (missing.length > 0) {
    return fileError(
      `The header row is missing required column(s): ${missing.join(", ")}. The required columns are ${REQUIRED_COLUMNS.join(", ")}.`,
    );
  }

  const rows = parsed.data;
  if (rows.length === 0) {
    return fileError("The file has a header row but no data rows.");
  }
  if (rows.length > MAX_DATA_ROWS) {
    return fileError(
      `The file has more than ${MAX_DATA_ROWS} data rows. Split it into smaller files.`,
    );
  }

  // PapaParse reports rows whose value count differs from the header.
  const shapeProblems = new Map<number, string>();
  for (const error of parsed.errors) {
    if (error.type !== "FieldMismatch" || error.row === undefined) continue;
    shapeProblems.set(
      error.row,
      error.code === "TooFewFields"
        ? "has fewer values than the header has columns"
        : "has more values than the header has columns",
    );
  }

  const readings: EvidenceReading[] = [];
  const rejected: RejectedRow[] = [];
  const reviewCartonIds = new Set<string>();
  const firstRowByKey = new Map<string, number>();

  const reject = (
    row: number,
    cartonId: string | null,
    problem: string,
  ): void => {
    rejected.push({ row, cartonId, reason: `Data row ${row}: ${problem}` });
    if (cartonId !== null) reviewCartonIds.add(cartonId);
  };

  rows.forEach((raw, index) => {
    const row = index + 1;

    const shapeProblem = shapeProblems.get(index);
    if (shapeProblem !== undefined) {
      reject(row, cartonIdOf(raw), shapeProblem);
      return;
    }

    const result = rowSchema.safeParse(raw);
    if (!result.success) {
      reject(
        row,
        cartonIdOf(raw),
        result.error.issues.map((issue) => issue.message).join("; "),
      );
      return;
    }

    const { carton_id: cartonId, recorded_at: recordedAt } = result.data;
    const key = JSON.stringify([cartonId, recordedAt.getTime()]);
    const firstRow = firstRowByKey.get(key);
    if (firstRow !== undefined) {
      reject(
        row,
        cartonId,
        `carton ${show(cartonId)} already has a reading at ${recordedAt.toISOString()} in data row ${firstRow}. The same carton and time cannot be recorded twice`,
      );
      return;
    }
    firstRowByKey.set(key, row);

    readings.push({
      cartonId,
      recordedAt,
      shockG: result.data.shock_g,
      tilted: result.data.tilted,
    });
  });

  const grouped = new Map<string, { shockG: number; tilted: boolean }[]>();
  for (const reading of readings) {
    const list = grouped.get(reading.cartonId) ?? [];
    list.push({ shockG: reading.shockG, tilted: reading.tilted });
    grouped.set(reading.cartonId, list);
  }

  return {
    readings,
    // fromEntries defines own properties, so a carton id like "__proto__" is safe.
    readingsByCartonId: Object.fromEntries(grouped),
    rejected,
    reviewCartonIds: [...reviewCartonIds],
  };
}
