// CSV upload checks for POST /api/shipments/[id]/evidence (FR3). Pure: no I/O.
// The route calls checkContentLength (before the body is parsed), then
// checkCsvFileMeta (before any file bytes are read). The service decodes the
// bytes with decodeCsv after the shipment checks, so a missing or already
// rated shipment answers 404 or 409 before any file content problem (422).
// No declared MIME type is required: browsers and
// operating systems label CSV files differently, and the parser is the real
// check. Every error message is safe to show to the client.

export const MAX_EVIDENCE_BYTES = 1024 * 1024;
// Multipart framing (boundaries, headers) adds a little to the file size.
export const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export type UploadErrorReason = "empty" | "too_large";

export type UploadCheck =
  | { ok: true }
  | { ok: false; reason: UploadErrorReason; error: string };

const MAX_MB = MAX_EVIDENCE_BYTES / 1024 / 1024;

const TOO_LARGE: UploadCheck = {
  ok: false,
  reason: "too_large",
  error: `The file is larger than ${MAX_MB} MB.`,
};

export function uploadErrorStatus(reason: UploadErrorReason): 400 | 413 {
  return reason === "too_large" ? 413 : 400;
}

/**
 * Early rejection from the Content-Length header, before the body is parsed.
 * A missing or unparseable header passes: the file size check still applies
 * after parsing, and a client can lie about this header anyway.
 */
export function checkContentLength(header: string | null): UploadCheck {
  if (header === null || !/^\d+$/.test(header.trim())) return { ok: true };
  const length = Number(header.trim());
  if (length > MAX_EVIDENCE_BYTES + MULTIPART_OVERHEAD_BYTES) return TOO_LARGE;
  return { ok: true };
}

/** Checks the File's size only, so an empty or oversized file is never read. */
export function checkCsvFileMeta(file: { size: number }): UploadCheck {
  if (file.size === 0) {
    return { ok: false, reason: "empty", error: "The file is empty." };
  }
  if (file.size > MAX_EVIDENCE_BYTES) return TOO_LARGE;
  return { ok: true };
}

export type DecodeResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

/**
 * Strict UTF-8 decoding. Invalid bytes fail instead of becoming U+FFFD, so a
 * Latin-1 or UTF-16 export is reported rather than silently altered. A
 * leading UTF-8 byte order mark is removed (TextDecoder's default). NUL is
 * rejected because Postgres cannot store it in a text column.
 */
export function decodeCsv(bytes: Uint8Array): DecodeResult {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      error:
        "The file is not UTF-8 text. Save it as CSV UTF-8 and upload it again.",
    };
  }
  if (text.includes("\u0000")) {
    return {
      ok: false,
      error:
        "The file contains NUL characters, so it is not a plain text CSV. Export it again as CSV UTF-8.",
    };
  }
  return { ok: true, text };
}
