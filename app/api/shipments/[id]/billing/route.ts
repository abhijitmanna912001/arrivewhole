import { z } from "zod";
import { requireAccess } from "@/lib/access";
import { getBillingView } from "@/modules/billing/service";

export const runtime = "nodejs";
// Database only, never cached: every call reads the current state.
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_STORE = { "Cache-Control": "no-store" };
const IdSchema = z.uuid();

export async function GET(request: Request, ctx: RouteContext<"/api/shipments/[id]/billing">) {
  const denied = requireAccess(request);
  if (denied) return denied;
  try {
    const { id: rawId } = await ctx.params;
    const id = IdSchema.safeParse(rawId);
    if (!id.success) return Response.json({ error: "The id must be a UUID.", code: "INVALID_REQUEST" }, { status: 400, headers: NO_STORE });
    const result = await getBillingView(id.data);
    if (!result.ok) return Response.json({ error: result.error, code: result.code }, { status: result.status, headers: NO_STORE });
    return Response.json(result.view, { headers: NO_STORE });
  } catch (error) {
    console.error("GET /api/shipments/[id]/billing failed:", error instanceof Error ? error.message : "unknown error");
    return Response.json({ error: "Internal error.", code: "INTERNAL" }, { status: 500, headers: NO_STORE });
  }
}
