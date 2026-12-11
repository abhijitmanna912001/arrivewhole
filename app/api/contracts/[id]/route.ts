import { getAgreement } from "@/modules/agreements/service";
import { AgreementIdSchema } from "@/modules/agreements/schemas";
import { requireAccess } from "@/lib/access";

export const runtime = "nodejs";
// Never prerender or cache: every call must reach the database.
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function errorResponse(status: number, message: string) {
  return Response.json({ error: message }, { status, headers: NO_STORE });
}

export async function GET(
  request: Request,
  ctx: RouteContext<"/api/contracts/[id]">,
) {
  const denied = requireAccess(request);
  if (denied) return denied;
  try {
    const { id: rawId } = await ctx.params;
    const id = AgreementIdSchema.safeParse(rawId);
    if (!id.success) return errorResponse(400, "The id must be a UUID.");

    const result = await getAgreement(id.data);
    if (!result.ok) {
      return result.reason === "NOT_FOUND"
        ? errorResponse(404, "Agreement not found.")
        : errorResponse(500, "Internal error.");
    }
    return Response.json(result.view, { headers: NO_STORE });
  } catch (error) {
    console.error("GET /api/contracts/[id] failed:", error);
    return errorResponse(500, "Internal error.");
  }
}
