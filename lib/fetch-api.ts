// Client-safe wrapper around fetch for the app's own API routes
// (docs/LLD-ui.md sections 4 and 10). No server imports, so client components
// can use it. Each call sends the request once and never retries: a POST is
// only repeated when the user clicks again.

/**
 * Access denial codes from lib/access.ts, each with the only status it is sent
 * with. A code on any other status is a normal error.
 */
const ACCESS_STATUS = {
  AUTH_REQUIRED: 401,
  ORIGIN_REJECTED: 403,
  AUTH_NOT_CONFIGURED: 503,
} as const;

export type AccessCode = keyof typeof ACCESS_STATUS;

export type FetchApiResult =
  | { kind: "ok"; status: number; body: unknown }
  | {
      kind: "access";
      status: (typeof ACCESS_STATUS)[AccessCode];
      code: AccessCode;
      message: string | null;
    }
  | {
      kind: "error";
      status: number;
      code: string | null;
      message: string | null;
      /** Kept because some errors carry more than `error` (approve 422 `problems`, evidence 422 `rows`). */
      body: unknown;
    }
  | { kind: "network" };

export type FetchApiFailure = Exclude<FetchApiResult, { kind: "ok" }>;

/**
 * Calls a same-origin API route. Never served from the HTTP cache. The body is
 * parsed as JSON when possible, else null. `code` and `message` are the body's
 * `code` and `error` when they are strings, else null.
 */
export async function fetchApi(
  path: `/api/${string}`,
  init: RequestInit = {},
): Promise<FetchApiResult> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, cache: "no-store" });
  } catch {
    // Offline, DNS failure, or the request was aborted.
    return { kind: "network" };
  }

  const { status } = response;
  const body = await readJsonBody(response);
  if (response.ok) return { kind: "ok", status, body };

  const code = stringField(body, "code");
  const message = stringField(body, "error");
  if (code !== null && isAccessCode(code) && ACCESS_STATUS[code] === status) {
    return { kind: "access", status: ACCESS_STATUS[code], code, message };
  }
  return { kind: "error", status, code, message, body };
}

async function readJsonBody(response: Response): Promise<unknown> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    // The connection dropped (or the request was aborted) while the body was read.
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function stringField(body: unknown, key: "code" | "error"): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

function isAccessCode(code: string): code is AccessCode {
  return Object.hasOwn(ACCESS_STATUS, code);
}
