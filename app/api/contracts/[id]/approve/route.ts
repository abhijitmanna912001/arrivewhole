import { describeIssues } from "@/modules/agreements/mappers";
import { AgreementIdSchema, ApprovalBodySchema } from "@/modules/agreements/schemas";
import { approveAgreement } from "@/modules/agreements/service";
import { requireAccess } from "@/lib/access";

export const runtime = "nodejs";
// Never prerender or cache: every call must reach the database.
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function errorResponse(status: number, message: string) {
  return Response.json({ error: message }, { status, headers: NO_STORE });
}

export async function POST(
  request: Request,
  ctx: RouteContext<"/api/contracts/[id]/approve">,
) {
  const denied = requireAccess(request);
  if (denied) return denied;
  try {
    const { id: rawId } = await ctx.params;
    const id = AgreementIdSchema.safeParse(rawId);
    if (!id.success) return errorResponse(400, "The id must be a UUID.");

    let json: unknown;
    try {
      json = await request.json();
    } catch {
      return errorResponse(400, "The request body must be valid JSON.");
    }
    const body = ApprovalBodySchema.safeParse(json);
    if (!body.success) {
      return errorResponse(400, `Invalid request body. ${describeIssues(body.error)}`);
    }

    const result = await approveAgreement(id.data, body.data);
    if (result.ok) {
      return Response.json(
        {
          agreementId: result.agreementId,
          customerId: result.customerId,
          shipmentId: result.shipmentId,
        },
        { headers: NO_STORE },
      );
    }
    switch (result.reason) {
      case "NOT_FOUND":
        return errorResponse(404, "Agreement not found.");
      case "NOT_DRAFT":
        return errorResponse(409, "This agreement is already approved.");
      case "PROBLEMS":
        return Response.json(
          { problems: result.problems },
          { status: 422, headers: NO_STORE },
        );
      case "CORRUPT_DATA":
        return errorResponse(500, "Internal error.");
    }
  } catch (error) {
    console.error("POST /api/contracts/[id]/approve failed:", error);
    return errorResponse(500, "Internal error.");
  }
}
