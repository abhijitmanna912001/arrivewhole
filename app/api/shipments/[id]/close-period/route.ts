import { z } from "zod";
import { requireAccess } from "@/lib/access";
import { closePeriod } from "@/modules/billing/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_STORE = { "Cache-Control": "no-store" };
const IdSchema = z.uuid();

// No request body (section 15.2). Resumable: the UI repeats it while it answers 202.
export async function POST(request: Request, ctx: RouteContext<"/api/shipments/[id]/close-period">) {
  const denied = requireAccess(request);
  if (denied) return denied;
  try {
    const { id: rawId } = await ctx.params;
    const id = IdSchema.safeParse(rawId);
    if (!id.success) return Response.json({ error: "The id must be a UUID.", code: "INVALID_REQUEST" }, { status: 400, headers: NO_STORE });
    const result = await closePeriod(id.data);
    if (result.ok) return Response.json(result.body, { status: result.status, headers: NO_STORE });
    const error: Record<string, unknown> = { error: result.error, code: result.code };
    if ("reason" in result) error.reason = result.reason;
    if ("problems" in result) error.problems = result.problems;
    return Response.json(error, { status: result.status, headers: NO_STORE });
  } catch (error) {
    console.error("POST /api/shipments/[id]/close-period failed:", error instanceof Error ? error.message : "unknown error");
    return Response.json({ error: "Internal error.", code: "INTERNAL" }, { status: 500, headers: NO_STORE });
  }
}
