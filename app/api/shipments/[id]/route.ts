import { ShipmentIdSchema } from "@/modules/evidence/schemas";
import { getShipment } from "@/modules/evidence/service";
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
  ctx: RouteContext<"/api/shipments/[id]">,
) {
  const denied = requireAccess(request);
  if (denied) return denied;
  try {
    const { id: rawId } = await ctx.params;
    const id = ShipmentIdSchema.safeParse(rawId);
    if (!id.success) return errorResponse(400, "The id must be a UUID.");

    const result = await getShipment(id.data);
    if (!result.ok) return errorResponse(404, "Shipment not found.");
    return Response.json(result.view, { headers: NO_STORE });
  } catch (error) {
    console.error("GET /api/shipments/[id] failed:", error);
    return errorResponse(500, "Internal error.");
  }
}
