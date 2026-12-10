import { prisma } from "@/lib/db";

export const runtime = "nodejs";
// Never prerender or cache: every call must reach the database.
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return Response.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    // Log the real error server-side only. The response never carries error details.
    console.error("Health check failed:", error);
    return Response.json({ ok: false }, { status: 500, headers: NO_STORE });
  }
}
