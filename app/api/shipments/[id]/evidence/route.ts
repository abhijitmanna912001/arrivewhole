import { ShipmentIdSchema } from "@/modules/evidence/schemas";
import { uploadEvidence } from "@/modules/evidence/service";
import {
  checkContentLength,
  checkCsvFileMeta,
  uploadErrorStatus,
  type UploadCheck,
} from "@/modules/evidence/upload";
import { requireAccess } from "@/lib/access";

export const runtime = "nodejs";
// Never prerender or cache: every call must reach the database.
export const dynamic = "force-dynamic";
// Seconds. Parsing plus a transaction of up to 15,000 inserts. Only Vercel
// enforces this.
export const maxDuration = 30;

const NO_STORE = { "Cache-Control": "no-store" };

function errorResponse(status: number, message: string) {
  return Response.json({ error: message }, { status, headers: NO_STORE });
}

function rejectUpload(check: Extract<UploadCheck, { ok: false }>) {
  return errorResponse(uploadErrorStatus(check.reason), check.error);
}

export async function POST(
  request: Request,
  ctx: RouteContext<"/api/shipments/[id]/evidence">,
) {
  const denied = requireAccess(request);
  if (denied) return denied;
  try {
    // Reject oversized bodies before anything else, and before they are parsed.
    const length = checkContentLength(request.headers.get("content-length"));
    if (!length.ok) return rejectUpload(length);

    const { id: rawId } = await ctx.params;
    const id = ShipmentIdSchema.safeParse(rawId);
    if (!id.success) return errorResponse(400, "The id must be a UUID.");

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return errorResponse(400, 'Send a multipart form with one field named "file".');
    }
    const file = form.get("file");
    if (!(file instanceof File)) {
      return errorResponse(400, 'Upload a CSV file in the form field named "file".');
    }

    // Size is checked before any bytes are read.
    const meta = checkCsvFileMeta({ size: file.size });
    if (!meta.ok) return rejectUpload(meta);

    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await uploadEvidence(id.data, bytes);
    if (result.ok) {
      return Response.json(result.response, { status: 201, headers: NO_STORE });
    }
    switch (result.reason) {
      case "NOT_FOUND":
        return errorResponse(404, "Shipment not found.");
      case "NOT_APPROVED":
        return errorResponse(
          409,
          "The agreement for this shipment is not approved yet. Approve it before uploading evidence.",
        );
      case "ALREADY_RATED":
        return errorResponse(409, "Evidence has already been uploaded for this shipment.");
      case "INVALID_FILE":
        return Response.json(
          result.rows ? { error: result.error, rows: result.rows } : { error: result.error },
          { status: 422, headers: NO_STORE },
        );
      case "CORRUPT_DATA":
        return errorResponse(500, "Internal error.");
    }
  } catch (error) {
    console.error("POST /api/shipments/[id]/evidence failed:", error);
    return errorResponse(500, "Internal error.");
  }
}
