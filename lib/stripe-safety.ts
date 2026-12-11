// Pure safety helpers for the Stripe adapter (lib/stripe.ts). No Stripe SDK,
// no network, no environment access: callers pass values in, so Vitest can
// test every rule. Nothing here ever returns or logs a secret value.

export type SecretCheck = { ok: true } | { ok: false; reason: string };

/**
 * AGENTS.md: Stripe keys must be sk_test_ or rk_test_. Anything else (a live
 * key, a publishable key, an empty value) is refused before a client exists.
 * The reason never contains the key itself.
 */
export function checkTestModeSecretKey(key: string | undefined): SecretCheck {
  const value = key?.trim() ?? "";
  if (value.length === 0) {
    return {
      ok: false,
      reason:
        "STRIPE_SECRET_KEY is not set. Put a sandbox key (sk_test_ or rk_test_) in .env (server only).",
    };
  }
  if (value.startsWith("sk_test_") || value.startsWith("rk_test_")) {
    return { ok: true };
  }
  if (value.startsWith("sk_live_") || value.startsWith("rk_live_")) {
    return { ok: false, reason: "STRIPE_SECRET_KEY is a live-mode key. Only sandbox keys are allowed." };
  }
  if (value.startsWith("pk_")) {
    return { ok: false, reason: "STRIPE_SECRET_KEY is a publishable key. Use a sandbox secret or restricted key." };
  }
  return { ok: false, reason: "STRIPE_SECRET_KEY must start with sk_test_ or rk_test_." };
}

/** Webhook signing secrets start with whsec_. The value itself is never echoed. */
export function checkWebhookSecret(secret: string | undefined): SecretCheck {
  const value = secret?.trim() ?? "";
  if (value.length === 0) {
    return {
      ok: false,
      reason:
        "STRIPE_WEBHOOK_SECRET is not set. Copy the whsec_ value printed by `stripe listen` into .env yourself.",
    };
  }
  if (!value.startsWith("whsec_")) {
    return { ok: false, reason: "STRIPE_WEBHOOK_SECRET must start with whsec_." };
  }
  return { ok: true };
}

const SECRET_PATTERN = /\b(sk|rk|pk)_(test|live)_[A-Za-z0-9*]+|\bwhsec_[A-Za-z0-9*]+/g;

/** Replaces anything shaped like a Stripe key or signing secret with a marker. */
export function redactSecrets(text: string): string {
  return text.replace(SECRET_PATTERN, "[redacted]");
}

/**
 * How certain we are about what Stripe did with a failed request.
 * - REJECTED: Stripe answered with a 4xx validation error; nothing was created.
 * - AUTH: bad key or missing permission; nothing was created.
 * - IDEMPOTENCY_CONFLICT: the same idempotency key was reused with different
 *   parameters; treat the original outcome as unknown.
 * - NOT_FOUND: the object does not exist.
 * - UNCERTAIN: connection failure, timeout, 5xx, HTTP 429 or a non-Stripe
 *   error. The request may or may not have taken effect; recover by looking
 *   it up, never by creating again with a new key.
 *
 * HTTP 429 is UNCERTAIN, not a separate "retry later" kind: the SDK retries
 * 429s and network errors itself (lib/stripe.ts, maxNetworkRetries), so the
 * 429 a caller finally sees may follow an earlier attempt of the same call
 * that reached Stripe but whose response was lost. Callers handle it exactly
 * like a timeout: same idempotency key, lookup first, bounded attempts, and
 * no automatic retry loop.
 */
export type StripeFailureKind =
  | "REJECTED"
  | "AUTH"
  | "IDEMPOTENCY_CONFLICT"
  | "NOT_FOUND"
  | "UNCERTAIN";

export type StripeFailure = {
  kind: StripeFailureKind;
  httpStatus: number | null;
  code: string | null;
  /** Redacted, safe to print. */
  message: string;
};

type ErrorLike = {
  type?: unknown;
  statusCode?: unknown;
  code?: unknown;
  message?: unknown;
};

/** True for errors raised by the Stripe SDK (their `type` starts with "Stripe"). */
export function isStripeSdkError(error: unknown): boolean {
  const type = (error as ErrorLike | null)?.type;
  return typeof type === "string" && type.startsWith("Stripe");
}

/**
 * One safe line for any error: Stripe SDK errors with their classification,
 * everything else as a plain message. Always redacted.
 */
export function describeError(error: unknown): string {
  if (isStripeSdkError(error)) {
    const failure = classifyStripeError(error);
    const prefix = `Stripe ${failure.kind}${failure.httpStatus ? ` ${failure.httpStatus}` : ""}${failure.code ? ` ${failure.code}` : ""}`;
    const advice =
      failure.kind === "UNCERTAIN"
        ? " Outcome uncertain: re-run the same command; it looks objects up first and reuses the same idempotency keys."
        : "";
    return `${prefix}: ${failure.message}${advice}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return redactSecrets(message).slice(0, 500);
}

/** Classifies an error thrown by the Stripe SDK by its documented `type` name. */
export function classifyStripeError(error: unknown): StripeFailure {
  const e = (typeof error === "object" && error !== null ? error : {}) as ErrorLike;
  const type = typeof e.type === "string" ? e.type : "";
  const httpStatus = typeof e.statusCode === "number" ? e.statusCode : null;
  const code = typeof e.code === "string" ? e.code : null;
  const rawMessage =
    typeof e.message === "string"
      ? e.message
      : error instanceof Error
        ? error.message
        : String(error);
  const message = redactSecrets(rawMessage).slice(0, 500);

  let kind: StripeFailureKind;
  if (httpStatus === 429) {
    // Rate limited, whatever error class carries it. See StripeFailureKind.
    return { kind: "UNCERTAIN", httpStatus, code, message };
  }
  switch (type) {
    case "StripeInvalidRequestError":
      kind = httpStatus === 404 || code === "resource_missing" ? "NOT_FOUND" : "REJECTED";
      break;
    case "StripeCardError":
      kind = "REJECTED";
      break;
    case "StripeAuthenticationError":
    case "StripePermissionError":
      kind = "AUTH";
      break;
    case "StripeIdempotencyError":
      kind = "IDEMPOTENCY_CONFLICT";
      break;
    default:
      // StripeConnectionError, StripeAPIError (5xx), StripeRateLimitError
      // (429) and anything unknown.
      kind = "UNCERTAIN";
  }
  return { kind, httpStatus, code, message };
}
