import { describe, expect, it } from "vitest";
import {
  checkTestModeSecretKey,
  checkWebhookSecret,
  classifyStripeError,
  describeError,
  isStripeSdkError,
  redactSecrets,
} from "@/lib/stripe-safety";

// Obviously fake values; never real keys.
const FAKE_TEST = "sk_test_FAKEFAKEFAKE";
const FAKE_RESTRICTED = "rk_test_FAKEFAKEFAKE";
const FAKE_LIVE = "sk_live_FAKEFAKEFAKE";

describe("checkTestModeSecretKey", () => {
  it("accepts sandbox secret and restricted keys", () => {
    expect(checkTestModeSecretKey(FAKE_TEST)).toEqual({ ok: true });
    expect(checkTestModeSecretKey(FAKE_RESTRICTED)).toEqual({ ok: true });
    expect(checkTestModeSecretKey(`  ${FAKE_TEST}\n`)).toEqual({ ok: true });
  });

  it("refuses missing, live, restricted-live and publishable keys", () => {
    for (const key of [undefined, "", "   ", FAKE_LIVE, "rk_live_FAKE", "pk_test_FAKE", "whatever"]) {
      expect(checkTestModeSecretKey(key).ok).toBe(false);
    }
  });

  it("never echoes the key in the reason", () => {
    const check = checkTestModeSecretKey(FAKE_LIVE);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).not.toContain("FAKEFAKEFAKE");
  });
});

describe("checkWebhookSecret", () => {
  it("accepts whsec_ values and refuses others without echoing them", () => {
    expect(checkWebhookSecret("whsec_FAKE")).toEqual({ ok: true });
    const bad = checkWebhookSecret("not-a-secret-FAKE");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).not.toContain("not-a-secret-FAKE");
    expect(checkWebhookSecret(undefined).ok).toBe(false);
  });
});

describe("redactSecrets", () => {
  it("removes key-shaped and secret-shaped tokens", () => {
    const text = `Invalid API Key provided: ${FAKE_TEST} and ${FAKE_LIVE}, whsec_FAKE123, sk_test_****abcd`;
    const redacted = redactSecrets(text);
    expect(redacted).not.toMatch(/sk_test_|sk_live_|whsec_/);
    expect(redacted).toContain("[redacted]");
  });
});

describe("classifyStripeError", () => {
  it("treats validation errors as REJECTED (nothing created)", () => {
    expect(classifyStripeError({ type: "StripeInvalidRequestError", statusCode: 400, code: "parameter_invalid_integer" }).kind).toBe("REJECTED");
  });

  it("treats missing objects as NOT_FOUND", () => {
    expect(classifyStripeError({ type: "StripeInvalidRequestError", statusCode: 404, code: "resource_missing" }).kind).toBe("NOT_FOUND");
  });

  it("treats connection failures, 5xx and unknown errors as UNCERTAIN", () => {
    expect(classifyStripeError({ type: "StripeConnectionError" }).kind).toBe("UNCERTAIN");
    expect(classifyStripeError({ type: "StripeAPIError", statusCode: 500 }).kind).toBe("UNCERTAIN");
    expect(classifyStripeError(new Error("socket hang up")).kind).toBe("UNCERTAIN");
    expect(classifyStripeError("weird").kind).toBe("UNCERTAIN");
  });

  it("treats HTTP 429 as UNCERTAIN, whatever error class carries it", () => {
    // The SDK retries 429s itself, so an earlier attempt of the same call may
    // have reached Stripe: the outcome is unknown, never "not processed".
    expect(classifyStripeError({ type: "StripeRateLimitError", statusCode: 429, code: "rate_limit" }).kind).toBe("UNCERTAIN");
    expect(classifyStripeError({ type: "StripeRateLimitError" }).kind).toBe("UNCERTAIN");
    expect(classifyStripeError({ type: "StripeInvalidRequestError", statusCode: 429, code: "lock_timeout" }).kind).toBe("UNCERTAIN");
    const failure = classifyStripeError({ type: "StripeRateLimitError", statusCode: 429, code: "rate_limit", message: "Too many requests" });
    expect(failure).toMatchObject({ httpStatus: 429, code: "rate_limit" });
    expect(describeError({ type: "StripeRateLimitError", statusCode: 429, message: "Too many requests" })).toMatch(/^Stripe UNCERTAIN 429.*re-run/);
  });

  it("separates auth and idempotency conflicts", () => {
    expect(classifyStripeError({ type: "StripeAuthenticationError", statusCode: 401 }).kind).toBe("AUTH");
    expect(classifyStripeError({ type: "StripePermissionError", statusCode: 403 }).kind).toBe("AUTH");
    expect(classifyStripeError({ type: "StripeIdempotencyError", statusCode: 400 }).kind).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("describes non-Stripe errors plainly, without calling them uncertain", () => {
    expect(isStripeSdkError(new Error("Unknown argument"))).toBe(false);
    expect(describeError(new Error("Unknown argument"))).toBe("Unknown argument");
    expect(isStripeSdkError({ type: "StripeConnectionError" })).toBe(true);
    expect(describeError({ type: "StripeConnectionError", message: "timeout" })).toMatch(/UNCERTAIN.*re-run/);
  });

  it("redacts secrets from the message", () => {
    const failure = classifyStripeError({ type: "StripeAuthenticationError", message: `Invalid API Key provided: ${FAKE_TEST}` });
    expect(failure.message).not.toContain("FAKEFAKEFAKE");
  });
});
