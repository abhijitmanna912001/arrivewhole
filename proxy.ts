// Next.js 16 Proxy (the renamed middleware; Node.js runtime by default).
// Applies the shared access control in lib/access.ts to every page and API
// route in a deployment. Local `next dev` and `next start` stay open.
// APP_PUBLIC="1" explicitly makes every request public.
//
// Exempt, by exact method, path and query combination only:
// - GET or HEAD /                   (landing page; no query string)
// - GET /api/health                 (uptime check; returns no data)
// - POST /api/webhooks/stripe       (Stripe authenticates by its raw-body signature;
//                                    the handler verifies it. Not implemented in R1.)
// - GET or HEAD /favicon.ico
// - /_next/static/...               (build assets; excluded by the matcher)
// Everything else, including other methods on those paths and look-alike
// paths, goes through checkAccess. Sensitive Route Handlers also call
// requireAccess themselves: the proxy is not the only check.
import { NextResponse, type NextRequest } from "next/server";
import { accessDeniedResponse, checkAccess, isPublicAccessEnabled } from "./lib/access";

/** True only for the exact public method, path and query combinations listed above. */
export function isExemptRequest(method: string, pathname: string, search = ""): boolean {
  if ((method === "GET" || method === "HEAD") && pathname === "/" && search === "") return true;
  if (method === "GET" && pathname === "/api/health") return true;
  if (method === "POST" && pathname === "/api/webhooks/stripe") return true;
  if ((method === "GET" || method === "HEAD") && pathname === "/favicon.ico") return true;
  return false;
}

export function proxy(request: NextRequest) {
  if (isPublicAccessEnabled()) return NextResponse.next();
  if (isExemptRequest(request.method, request.nextUrl.pathname, request.nextUrl.search)) return NextResponse.next();
  const decision = checkAccess(request);
  if (!decision.allowed) return accessDeniedResponse(decision);
  return NextResponse.next();
}

export const config = {
  // Every path except Next.js build assets under /_next/static/.
  matcher: ["/((?!_next/static/).*)"],
};
