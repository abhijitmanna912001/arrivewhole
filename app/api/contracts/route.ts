import { createDraftAgreement } from "@/modules/agreements/service";
import {
  checkContentLength,
  checkPdfMagic,
  checkPdfMeta,
  uploadErrorStatus,
  type UploadCheck,
} from "@/modules/agreements/upload";
import { requireAccess } from "@/lib/access";

export const runtime = "nodejs";
// Never prerender or cache: every call must reach the database.
export const dynamic = "force-dynamic";
// Seconds. PDF text extraction plus the model call can take several seconds.
// Only Vercel enforces this.
export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store" };

function errorResponse(status: number, message: string) {
  return Response.json({ error: message }, { status, headers: NO_STORE });
}

function rejectUpload(check: Extract<UploadCheck, { ok: false }>) {
  return errorResponse(uploadErrorStatus(check.reason), check.error);
}

export async function POST(request: Request) {
  const denied = requireAccess(request);
  if (denied) return denied;
  try {
    // Reject oversized bodies before they are parsed into memory.
    const length = checkContentLength(request.headers.get("content-length"));
    if (!length.ok) return rejectUpload(length);

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return errorResponse(400, 'Send a multipart form with one field named "file".');
    }
    const file = form.get("file");
    if (!(file instanceof File)) {
      return errorResponse(400, 'Upload a PDF in the form field named "file".');
    }

    // Size and declared type are checked before the bytes are read.
    const meta = checkPdfMeta({ size: file.size, type: file.type });
    if (!meta.ok) return rejectUpload(meta);

    const bytes = new Uint8Array(await file.arrayBuffer());
    const magic = checkPdfMagic(bytes);
    if (!magic.ok) return rejectUpload(magic);

    const result = await createDraftAgreement(bytes);
    if (!result.ok) {
      return errorResponse(502, "The agreement could not be read. Try again later.");
    }
    return Response.json(result.response, { status: 201, headers: NO_STORE });
  } catch (error) {
    console.error("POST /api/contracts failed:", error);
    return errorResponse(500, "Internal error.");
  }
}
