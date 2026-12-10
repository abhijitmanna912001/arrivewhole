import { describe, expect, it } from "vitest";
import {
  MAX_UPLOAD_BYTES,
  MULTIPART_OVERHEAD_BYTES,
  checkContentLength,
  checkPdfMagic,
  checkPdfMeta,
  uploadErrorStatus,
} from "./upload.ts";

describe("MAX_UPLOAD_BYTES", () => {
  it("is 4 MB", () => {
    expect(MAX_UPLOAD_BYTES).toBe(4 * 1024 * 1024);
  });
});

describe("checkContentLength", () => {
  const limit = MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES;

  it("passes when the header is absent", () => {
    expect(checkContentLength(null)).toEqual({ ok: true });
  });

  it("passes when the header is not a plain integer", () => {
    expect(checkContentLength("abc")).toEqual({ ok: true });
    expect(checkContentLength("-5")).toEqual({ ok: true });
    expect(checkContentLength("1e9")).toEqual({ ok: true });
    expect(checkContentLength("")).toEqual({ ok: true });
  });

  it("passes at exactly the limit plus the multipart allowance", () => {
    expect(checkContentLength(String(limit))).toEqual({ ok: true });
  });

  it("rejects one byte over", () => {
    const result = checkContentLength(String(limit + 1));
    expect(result).toEqual({
      ok: false,
      reason: "too_large",
      error: "The file is larger than 4 MB.",
    });
  });

  it("tolerates surrounding whitespace", () => {
    expect(checkContentLength(` ${limit + 1} `)).toMatchObject({
      ok: false,
      reason: "too_large",
    });
  });
});

describe("checkPdfMeta", () => {
  it("accepts a non-empty application/pdf file at the size limit", () => {
    expect(
      checkPdfMeta({ size: MAX_UPLOAD_BYTES, type: "application/pdf" }),
    ).toEqual({ ok: true });
  });

  it("rejects an empty file", () => {
    expect(checkPdfMeta({ size: 0, type: "application/pdf" })).toMatchObject({
      ok: false,
      reason: "empty",
    });
  });

  it("rejects a file one byte over the limit as too large", () => {
    expect(
      checkPdfMeta({ size: MAX_UPLOAD_BYTES + 1, type: "application/pdf" }),
    ).toMatchObject({ ok: false, reason: "too_large" });
  });

  it("checks size before type", () => {
    expect(
      checkPdfMeta({ size: MAX_UPLOAD_BYTES + 1, type: "text/plain" }),
    ).toMatchObject({ ok: false, reason: "too_large" });
  });

  it("rejects other declared types and an empty type", () => {
    for (const type of ["text/plain", "application/octet-stream", "image/png", ""]) {
      expect(checkPdfMeta({ size: 10, type })).toMatchObject({
        ok: false,
        reason: "not_pdf",
      });
    }
  });

  it("ignores case and media type parameters", () => {
    expect(checkPdfMeta({ size: 10, type: "Application/PDF" })).toEqual({ ok: true });
    expect(
      checkPdfMeta({ size: 10, type: "application/pdf; name=a.pdf" }),
    ).toEqual({ ok: true });
  });

  it("does not accept a type that merely starts with application/pdf", () => {
    expect(checkPdfMeta({ size: 10, type: "application/pdfx" })).toMatchObject({
      ok: false,
      reason: "not_pdf",
    });
  });
});

describe("checkPdfMagic", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it("accepts bytes that start with %PDF-", () => {
    expect(checkPdfMagic(bytes("%PDF-1.7\n..."))).toEqual({ ok: true });
  });

  it("accepts exactly the five magic bytes", () => {
    expect(checkPdfMagic(bytes("%PDF-"))).toEqual({ ok: true });
  });

  it("rejects fewer than five bytes", () => {
    expect(checkPdfMagic(bytes("%PDF"))).toMatchObject({ ok: false, reason: "not_pdf" });
    expect(checkPdfMagic(new Uint8Array())).toMatchObject({
      ok: false,
      reason: "not_pdf",
    });
  });

  it("rejects other content, including a leading space or newline", () => {
    for (const text of ["<html>", "PK\u0003\u0004", " %PDF-1.4", "\n%PDF-1.4", "%PDF1.4"]) {
      expect(checkPdfMagic(bytes(text))).toMatchObject({ ok: false, reason: "not_pdf" });
    }
  });
});

describe("uploadErrorStatus", () => {
  it("maps too_large to 413 and the rest to 400", () => {
    expect(uploadErrorStatus("too_large")).toBe(413);
    expect(uploadErrorStatus("empty")).toBe(400);
    expect(uploadErrorStatus("not_pdf")).toBe(400);
  });
});
