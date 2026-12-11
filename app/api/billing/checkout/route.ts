import { z } from "zod";
import { requireAccess } from "@/lib/access";
import { startCheckout } from "@/modules/billing/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_STORE = { "Cache-Control": "no-store" };

// Unknown keys are stripped (z.object default).
const BodySchema = z.object({ shipmentId: z.uuid() });

export async function POST(request: Request) {
  const denied = requireAccess(request);
  if (denied) return denied;
  try {
    let json: unknown;
    try {
      json = await request.json();
    } catch {
      return Response.json({ error: "The request body must be valid JSON.", code: "INVALID_REQUEST" }, { status: 400, headers: NO_STORE });
    }
    const body = BodySchema.safeParse(json);
    if (!body.success) {
      return Response.json({ error: "shipmentId must be a UUID.", code: "INVALID_REQUEST" }, { status: 400, headers: NO_STORE });
    }
    const result = await startCheckout(body.data.shipmentId);
    if (result.ok) return Response.json(result.body, { status: result.status, headers: NO_STORE });
    const error: Record<string, unknown> = { error: result.error, code: result.code };
    if ("reason" in result) error.reason = result.reason;
    if ("problems" in result) error.problems = result.problems;
    return Response.json(error, { status: result.status, headers: NO_STORE });
  } catch (error) {
    console.error("POST /api/billing/checkout failed:", error instanceof Error ? error.message : "unknown error");
    return Response.json({ error: "Internal error.", code: "INTERNAL" }, { status: 500, headers: NO_STORE });
  }
}
