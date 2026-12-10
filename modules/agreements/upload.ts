// PDF upload checks for POST /api/contracts (FR1). Pure: no I/O. The route
// calls these in order: content length, then file metadata (before any bytes
// are read), then the magic bytes. Each failure carries a reason code and a
// message that is safe to show to the client. The route maps reasons to HTTP
// status codes with uploadErrorStatus.

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
// Multipart framing (boundaries, headers) adds a little to the file size.
export const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export type UploadErrorReason = "empty" | "too_large" | "not_pdf";

export type UploadCheck =
  | { ok: true }
  | { ok: false; reason: UploadErrorReason; error: string };

const MAX_MB = MAX_UPLOAD_BYTES / 1024 / 1024;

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
  if (length > MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES) return TOO_LARGE;
  return { ok: true };
}

/**
 * Checks the File's size and declared type. Size comes first so an oversized
 * file is never read. The declared type is client-supplied, so it is a
 * necessary check but not sufficient: checkPdfMagic checks the bytes.
 */
export function checkPdfMeta(file: { size: number; type: string }): UploadCheck {
  if (file.size === 0) {
    return { ok: false, reason: "empty", error: "The file is empty." };
  }
  if (file.size > MAX_UPLOAD_BYTES) return TOO_LARGE;
  const declared = file.type.split(";")[0].trim().toLowerCase();
  if (declared !== "application/pdf") {
    return { ok: false, reason: "not_pdf", error: "The file must be a PDF." };
  }
  return { ok: true };
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"

/** True PDFs start with "%PDF-" at byte 0. */
export function checkPdfMagic(bytes: Uint8Array): UploadCheck {
  const matches =
    bytes.byteLength >= PDF_MAGIC.length &&
    PDF_MAGIC.every((byte, i) => bytes[i] === byte);
  return matches
    ? { ok: true }
    : { ok: false, reason: "not_pdf", error: "The file must be a PDF." };
}
