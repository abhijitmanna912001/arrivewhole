// Stripe webhook receiver (docs/LLD-billing.md section 13). Authenticated only
// by the Stripe signature over the raw body: proxy.ts exempts exactly
// POST /api/webhooks/stripe, and this route has no Basic auth or origin check.
import { handleStripeWebhook } from "@/modules/billing/webhooks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 10;

export async function POST(request: Request) {
  // The raw body, exactly as received: signature verification needs it unparsed.
  const raw = await request.text();
  const outcome = await handleStripeWebhook(raw, request.headers.get("stripe-signature"));
  return Response.json(outcome.body, { status: outcome.status, headers: { "Cache-Control": "no-store" } });
}
