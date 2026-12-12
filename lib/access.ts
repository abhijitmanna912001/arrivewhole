// Shared access control for deployed environments (docs/LLD-billing.md,
// section 16). Used by proxy.ts for every page and API route, and by
// sensitive Route Handlers as a second, independent check.
//
// - Deployed only: VERCEL or APP_DEPLOYED set to any non-empty value. Local
//   `next dev` and `next start` stay open. APP_PUBLIC="1" explicitly turns
//   Basic Auth and origin protection off; no other value does.
// - One shared HTTP Basic credential (APP_BASIC_AUTH_USER/PASSWORD), compared
//   in constant time.
// - Mutations (POST, PUT, PATCH, DELETE) with an Origin header must come from
//   a trusted origin taken from configuration, never from Host or
//   X-Forwarded-Host. No Origin header is allowed (curl, server clients).
//   This is limited origin protection, not comprehensive CSRF protection.
// - Fails closed: a deployment with missing or invalid configuration answers
//   503 for every protected request.
// - Never logs or returns credentials, decoded authentication data or header
//   values. Denials are not cacheable.
import { createHash, timingSafeEqual } from "node:crypto";

export type AccessEnv = Readonly<Record<string, string | undefined>>;
export type AccessDenialCode = "AUTH_REQUIRED" | "ORIGIN_REJECTED" | "AUTH_NOT_CONFIGURED";
export type AccessDenied = { allowed: false; status: 401 | 403 | 503; code: AccessDenialCode };
export type AccessDecision = { allowed: true; deployed: boolean } | AccessDenied;

export const BASIC_REALM = 'Basic realm="ArriveWhole", charset="UTF-8"';
export const MIN_PASSWORD_LENGTH = 20;
const MAX_PASSWORD_LENGTH = 256;
const MAX_USER_LENGTH = 128;
const MAX_AUTHORIZATION_LENGTH = 1024;
const MUTATION_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const VERCEL_URL_VARIABLES = ["VERCEL_URL", "VERCEL_BRANCH_URL", "VERCEL_PROJECT_PRODUCTION_URL"] as const;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const HOST_PATTERN = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;

function isSet(value: string | undefined): boolean {
  return typeof value === "string" && value.length > 0;
}

/** True only for the explicit Basic Auth opt-out value. */
export function isPublicAccessEnabled(env: AccessEnv = process.env): boolean {
  return env.APP_PUBLIC === "1";
}

/** True when running as a deployment (Vercel Preview or Production, or APP_DEPLOYED). */
export function isDeployedEnvironment(env: AccessEnv = process.env): boolean {
  return isSet(env.VERCEL) || isSet(env.APP_DEPLOYED);
}

type AccessConfig = { user: string; password: string; trustedOrigins: ReadonlySet<string> };
type ConfigResult = { ok: true; config: AccessConfig } | { ok: false; problems: string[] };

function originOfBaseUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  return url.origin;
}

function originOfVercelHost(value: string | undefined): string | null {
  if (!isSet(value) || !HOST_PATTERN.test(value as string)) return null;
  try {
    return new URL(`https://${value}`).origin;
  } catch {
    return null;
  }
}

/** Reads and validates the deployed configuration. Problems name variables and rules only, never values. */
export function readAccessConfig(env: AccessEnv = process.env): ConfigResult {
  const problems: string[] = [];
  const user = env.APP_BASIC_AUTH_USER ?? "";
  const password = env.APP_BASIC_AUTH_PASSWORD ?? "";
  const baseUrl = env.APP_BASE_URL ?? "";

  if (user.length === 0) problems.push("APP_BASIC_AUTH_USER is not set.");
  else if (
    user.length > MAX_USER_LENGTH ||
    user.includes(":") ||
    CONTROL_CHARACTERS.test(user) ||
    user.trim() !== user
  ) {
    problems.push(`APP_BASIC_AUTH_USER must be 1 to ${MAX_USER_LENGTH} characters with no colon, control characters or surrounding spaces.`);
  }

  if (password.length === 0) problems.push("APP_BASIC_AUTH_PASSWORD is not set.");
  else if (
    password.length < MIN_PASSWORD_LENGTH ||
    password.length > MAX_PASSWORD_LENGTH ||
    CONTROL_CHARACTERS.test(password) ||
    password.trim() !== password
  ) {
    problems.push(
      `APP_BASIC_AUTH_PASSWORD must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters with no control characters or surrounding spaces.`,
    );
  }

  const baseOrigin = baseUrl.length === 0 ? null : originOfBaseUrl(baseUrl);
  if (baseUrl.length === 0) problems.push("APP_BASE_URL is not set.");
  else if (!baseOrigin) problems.push("APP_BASE_URL must be an https:// origin with no path, query, fragment or credentials.");

  if (problems.length > 0) return { ok: false, problems };

  const trustedOrigins = new Set<string>([baseOrigin as string]);
  for (const name of VERCEL_URL_VARIABLES) {
    const origin = originOfVercelHost(env[name]);
    if (origin) trustedOrigins.add(origin);
  }
  return { ok: true, config: { user, password, trustedOrigins } };
}

type Credentials = { user: string; password: string };

/** Parses `Authorization: Basic …`. Anything malformed is treated as missing. */
export function parseBasicAuthorization(header: string | null): Credentials | null {
  if (header === null || header.length === 0 || header.length > MAX_AUTHORIZATION_LENGTH) return null;
  const match = /^Basic +([A-Za-z0-9+/]+={0,2}) *$/i.exec(header);
  if (!match || match[1].length % 4 !== 0) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(match[1], "base64"));
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  return { user: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time comparison of both fields; both are always compared. */
function credentialsMatch(given: Credentials, expected: AccessConfig): boolean {
  const userOk = timingSafeEqual(digest(given.user), digest(expected.user));
  const passwordOk = timingSafeEqual(digest(given.password), digest(expected.password));
  return userOk && passwordOk;
}

function originAllowed(request: Request, config: AccessConfig): boolean {
  if (!MUTATION_METHODS.has(request.method.toUpperCase())) return true;
  const origin = request.headers.get("origin");
  if (origin === null) return true; // authenticated curl and server-side clients
  if (origin === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  // An Origin header is scheme://host[:port] only; anything else is rejected.
  if (parsed.origin !== origin) return false;
  return config.trustedOrigins.has(parsed.origin);
}

const denied = (status: AccessDenied["status"], code: AccessDenialCode): AccessDenied => ({ allowed: false, status, code });

/**
 * The access decision for one request. Pure apart from reading `env`
 * (default: process.env) and logging configuration problems by name.
 */
export function checkAccess(request: Request, env: AccessEnv = process.env): AccessDecision {
  if (!isDeployedEnvironment(env)) return { allowed: true, deployed: false };
  if (isPublicAccessEnabled(env)) return { allowed: true, deployed: true };

  const configResult = readAccessConfig(env);
  if (!configResult.ok) {
    console.error(`Access control is not configured: ${configResult.problems.join(" ")}`);
    return denied(503, "AUTH_NOT_CONFIGURED");
  }
  const { config } = configResult;

  const credentials = parseBasicAuthorization(request.headers.get("authorization"));
  if (!credentials || !credentialsMatch(credentials, config)) return denied(401, "AUTH_REQUIRED");

  if (!originAllowed(request, config)) return denied(403, "ORIGIN_REJECTED");

  return { allowed: true, deployed: true };
}

const MESSAGES: Record<AccessDenialCode, string> = {
  AUTH_REQUIRED: "Authentication required.",
  ORIGIN_REJECTED: "Request origin not allowed.",
  AUTH_NOT_CONFIGURED: "Access control is not configured.",
};

/** The response for a denial: JSON, never cached, 401 with a Basic challenge. */
export function accessDeniedResponse(denial: AccessDenied): Response {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (denial.status === 401) headers.set("WWW-Authenticate", BASIC_REALM);
  return Response.json({ error: MESSAGES[denial.code], code: denial.code }, { status: denial.status, headers });
}

/**
 * For Route Handlers: returns a denial Response, or null when the request may
 * continue.
 *
 *   const denied = requireAccess(request);
 *   if (denied) return denied;
 */
export function requireAccess(request: Request, env: AccessEnv = process.env): Response | null {
  const decision = checkAccess(request, env);
  return decision.allowed ? null : accessDeniedResponse(decision);
}
