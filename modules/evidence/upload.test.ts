import { describe, expect, it } from "vitest";
import { parseEvidenceCsv } from "./parse-evidence-csv.ts";
import {
  MAX_EVIDENCE_BYTES,
  MULTIPART_OVERHEAD_BYTES,
  checkContentLength,
  checkCsvFileMeta,
  decodeCsv,
  uploadErrorStatus,
} from "./upload.ts";

const encode = (text: string) => new TextEncoder().encode(text);

describe("MAX_EVIDENCE_BYTES", () => {
  it("is 1 MiB", () => {
    expect(MAX_EVIDENCE_BYTES).toBe(1024 * 1024);
  });
});

describe("checkContentLength", () => {
  const limit = MAX_EVIDENCE_BYTES + MULTIPART_OVERHEAD_BYTES;

  it("passes when the header is absent or not a plain integer", () => {
    for (const header of [null, "", "abc", "-5", "1e9"]) {
      expect(checkContentLength(header)).toEqual({ ok: true });
    }
  });

  it("passes at exactly the limit plus the 64 KB multipart allowance", () => {
    expect(MULTIPART_OVERHEAD_BYTES).toBe(64 * 1024);
    expect(checkContentLength(String(limit))).toEqual({ ok: true });
  });

  it("rejects one byte over as too large", () => {
    expect(checkContentLength(String(limit + 1))).toEqual({
      ok: false,
      reason: "too_large",
      error: "The file is larger than 1 MB.",
    });
  });

  it("tolerates surrounding whitespace", () => {
    expect(checkContentLength(` ${limit + 1} `)).toMatchObject({
      ok: false,
      reason: "too_large",
    });
  });
});

describe("checkCsvFileMeta", () => {
  it("rejects an empty file", () => {
    expect(checkCsvFileMeta({ size: 0 })).toEqual({
      ok: false,
      reason: "empty",
      error: "The file is empty.",
    });
  });

  it("accepts a file of exactly 1 MiB", () => {
    expect(checkCsvFileMeta({ size: MAX_EVIDENCE_BYTES })).toEqual({ ok: true });
  });

  it("rejects a file one byte over 1 MiB as too large", () => {
    expect(checkCsvFileMeta({ size: MAX_EVIDENCE_BYTES + 1 })).toMatchObject({
      ok: false,
      reason: "too_large",
    });
  });

  it("does not look at a declared type", () => {
    const file = { size: 10, type: "application/vnd.ms-excel" };
    expect(checkCsvFileMeta(file)).toEqual({ ok: true });
  });
});

describe("uploadErrorStatus", () => {
  it("maps too_large to 413 and empty to 400", () => {
    expect(uploadErrorStatus("too_large")).toBe(413);
    expect(uploadErrorStatus("empty")).toBe(400);
  });
});

describe("decodeCsv", () => {
  const CSV = "carton_id,recorded_at,shock_g,tilted\nC1,2025-01-31T10:00:00Z,1.5,false\n";

  it("decodes UTF-8 text, including non-ASCII characters", () => {
    expect(decodeCsv(encode("carton_id\nKüche-1\n"))).toEqual({
      ok: true,
      text: "carton_id\nKüche-1\n",
    });
  });

  it("strips a UTF-8 byte order mark, so the parser's exact header check passes", () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...encode(CSV)]);
    const decoded = decodeCsv(withBom);
    if (!decoded.ok) throw new Error(decoded.error);
    expect(decoded.text.startsWith("carton_id,")).toBe(true);

    const parsed = parseEvidenceCsv(decoded.text);
    expect(parsed).not.toHaveProperty("fileError");
    expect(parsed).toMatchObject({
      readings: [{ cartonId: "C1", shockG: 1.5, tilted: false }],
      rejected: [],
    });
  });

  it("rejects invalid UTF-8, such as a Latin-1 é", () => {
    const latin1 = new Uint8Array([...encode("carton_id\nCaf"), 0xe9, 0x0a]);
    expect(decodeCsv(latin1)).toEqual({
      ok: false,
      error: "The file is not UTF-8 text. Save it as CSV UTF-8 and upload it again.",
    });
  });

  it("rejects a UTF-16 file (its byte order mark is not valid UTF-8)", () => {
    const utf16le = new Uint8Array([0xff, 0xfe, 0x63, 0x00, 0x61, 0x00]);
    expect(decodeCsv(utf16le)).toMatchObject({ ok: false });
  });

  it("rejects a NUL anywhere in the file", () => {
    for (const text of ["\u0000carton_id", "carton_id\nC\u00001\n", "carton_id\n\u0000"]) {
      expect(decodeCsv(encode(text))).toMatchObject({
        ok: false,
        error: expect.stringContaining("NUL"),
      });
    }
  });
});
