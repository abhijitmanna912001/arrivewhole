// Tests for the root proxy.ts: matcher coverage, exact exemptions, and the
// end-to-end decision for pages and APIs. Synthetic credentials only.
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, isExemptRequest, proxy } from "../proxy";

// Synthetic test values. They are not real credentials for anything.
const USER = "aw-synthetic-user";
const PASSWORD = "synthetic-test-password-0001";
const APP = "https://arrivewhole.example.test";
const AUTH = `Basic ${Buffer.from(`${USER}:${PASSWORD}`, "utf8").toString("base64")}`;

function call(method: string, path: string, headers: Record<string, string> = {}) {
  return proxy(new NextRequest(`${APP}${path}`, { method, headers }));
}

/** NextResponse.next() marks the request as continuing to the route. */
const passesThrough = (response: Response) => response.headers.get("x-middleware-next") === "1";

function local(nodeEnv: "development" | "production") {
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("APP_DEPLOYED", "");
  vi.stubEnv("APP_PUBLIC", "");
  vi.stubEnv("NODE_ENV", nodeEnv);
}

function deployed(vercelEnv: "preview" | "production" = "production") {
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("VERCEL_ENV", vercelEnv);
  vi.stubEnv("APP_PUBLIC", "");
  vi.stubEnv("APP_BASIC_AUTH_USER", USER);
  vi.stubEnv("APP_BASIC_AUTH_PASSWORD", PASSWORD);
  vi.stubEnv("APP_BASE_URL", APP);
  for (const name of ["VERCEL_URL", "VERCEL_BRANCH_URL", "VERCEL_PROJECT_PRODUCTION_URL"]) vi.stubEnv(name, "");
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("matcher", () => {
  it.each([
    "/",
    "/shipments/123",
    "/api/contracts",
    "/api/shipments/123/evidence",
    "/api/health",
    "/api/webhooks/stripe",
    "/favicon.ico",
    "/next.svg",
    "/_next/image?url=%2Fnext.svg&w=64&q=75",
    "/_next/staticx",
    "/_next/static",
  ])("runs the proxy on %s", (url) => {
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
  });

  it("skips only Next.js build assets under /_next/static/", () => {
    expect(unstable_doesMiddlewareMatch({ config, url: "/_next/static/chunks/main.js" })).toBe(false);
    expect(unstable_doesMiddlewareMatch({ config, url: "/_next/static/css/app.css" })).toBe(false);
  });
});

describe("isExemptRequest", () => {
  it("exempts exactly the agreed method, path and query combinations", () => {
    expect(isExemptRequest("GET", "/")).toBe(true);
    expect(isExemptRequest("HEAD", "/")).toBe(true);
    expect(isExemptRequest("GET", "/api/health")).toBe(true);
    expect(isExemptRequest("POST", "/api/webhooks/stripe")).toBe(true);
    expect(isExemptRequest("GET", "/favicon.ico")).toBe(true);
    expect(isExemptRequest("HEAD", "/favicon.ico")).toBe(true);
  });

  it.each([
    ["POST", "/api/health"],
    ["DELETE", "/api/health"],
    ["HEAD", "/api/health"],
    ["GET", "/api/health/"],
    ["GET", "/api/healthz"],
    ["GET", "/api/health/db"],
    ["GET", "/API/health"],
    ["GET", "/api/webhooks/stripe"],
    ["PUT", "/api/webhooks/stripe"],
    ["POST", "/api/webhooks/stripe/"],
    ["POST", "/api/webhooks/stripe-test"],
    ["POST", "/api/webhooks/stripe/replay"],
    ["POST", "/api/webhooks"],
    ["POST", "/api/webhooks/Stripe"],
    ["POST", "/api/billing/checkout"],
    ["POST", "/favicon.ico"],
    ["GET", "/favicon.ico/x"],
    ["POST", "/"],
  ])("does not exempt %s %s", (method, path) => {
    expect(isExemptRequest(method, path)).toBe(false);
  });

  it("does not exempt the landing page when it has a query string", () => {
    expect(isExemptRequest("GET", "/", "?x=1")).toBe(false);
    expect(isExemptRequest("HEAD", "/", "?x=1")).toBe(false);
  });
});

describe("proxy in local runs", () => {
  it.each(["development", "production"] as const)("leaves next %s open, including mutations from any origin", (nodeEnv) => {
    local(nodeEnv);
    expect(passesThrough(call("GET", "/"))).toBe(true);
    expect(passesThrough(call("POST", "/api/contracts", { origin: "https://evil.example" }))).toBe(true);
  });
});

describe("APP_PUBLIC opt-out", () => {
  it("allows every request when APP_PUBLIC is exactly 1", () => {
    deployed();
    vi.stubEnv("APP_PUBLIC", "1");
    vi.stubEnv("APP_BASIC_AUTH_USER", "");
    vi.stubEnv("APP_BASIC_AUTH_PASSWORD", "");
    vi.stubEnv("APP_BASE_URL", "");

    for (const [method, path, headers] of [
      ["GET", "/upload", {}],
      ["GET", "/api/contracts/123", {}],
      ["POST", "/api/contracts", { origin: "https://evil.example" }],
      ["DELETE", "/api/contracts/123", { origin: "null" }],
    ] as const) {
      expect(passesThrough(call(method, path, headers)), `${method} ${path}`).toBe(true);
    }
  });

  it.each([
    ["unset", undefined],
    ["off", ""],
    ["true", "true"],
    ["zero", "0"],
  ])("keeps protection enabled when APP_PUBLIC is %s", (_name, APP_PUBLIC) => {
    deployed();
    vi.stubEnv("APP_PUBLIC", APP_PUBLIC);
    expect(call("GET", "/upload").status).toBe(401);
  });
});

describe("proxy in a deployment", () => {
  it.each(["preview", "production"] as const)("requires credentials for pages and APIs on %s", (vercelEnv) => {
    deployed(vercelEnv);
    for (const [method, path] of [
      ["GET", "/upload"],
      ["GET", "/shipments/123"],
      ["GET", "/api/contracts/123"],
      ["POST", "/api/contracts"],
      ["POST", "/api/shipments/123/evidence"],
      ["GET", "/api/shipments/123"],
      ["GET", "/next.svg"],
    ]) {
      const response = call(method, path);
      expect(response.status, `${method} ${path}`).toBe(401);
      expect(response.headers.get("www-authenticate")).toMatch(/^Basic realm=/);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("lets unauthenticated GET and HEAD requests to the landing page through", () => {
    deployed();
    expect(passesThrough(call("GET", "/"))).toBe(true);
    expect(passesThrough(call("HEAD", "/"))).toBe(true);
  });

  it("lets valid credentials through", () => {
    deployed();
    expect(passesThrough(call("GET", "/upload", { authorization: AUTH }))).toBe(true);
    expect(passesThrough(call("POST", "/api/contracts", { authorization: AUTH, origin: APP }))).toBe(true);
    expect(passesThrough(call("POST", "/api/contracts", { authorization: AUTH }))).toBe(true);
  });

  it("rejects foreign and null origins on mutations with 403", () => {
    deployed();
    expect(call("POST", "/api/contracts", { authorization: AUTH, origin: "https://evil.example" }).status).toBe(403);
    expect(call("DELETE", "/api/contracts/1", { authorization: AUTH, origin: "null" }).status).toBe(403);
    expect(passesThrough(call("GET", "/api/contracts/1", { authorization: AUTH, origin: "https://evil.example" }))).toBe(true);
  });

  it("lets the health check and the Stripe webhook through without credentials or Origin", () => {
    deployed();
    expect(passesThrough(call("GET", "/api/health"))).toBe(true);
    expect(passesThrough(call("POST", "/api/webhooks/stripe", { "stripe-signature": "t=1,v1=synthetic" }))).toBe(true);
    expect(passesThrough(call("GET", "/favicon.ico"))).toBe(true);
  });

  it("protects look-alike paths, queried landing requests and other methods on exempt paths", () => {
    deployed();
    for (const [method, path] of [
      ["POST", "/"],
      ["GET", "/?x=1"],
      ["HEAD", "/?x=1"],
      ["POST", "/api/health"],
      ["GET", "/api/health/"],
      ["GET", "/api/healthz"],
      ["GET", "/api/webhooks/stripe"],
      ["POST", "/api/webhooks/stripe-test"],
      ["POST", "/api/webhooks/stripe/x"],
      ["POST", "/api/webhooks"],
    ]) {
      expect(call(method, path).status, `${method} ${path}`).toBe(401);
    }
  });

  it("fails closed with 503 when the deployment is not configured, but keeps exemptions working", () => {
    deployed();
    vi.stubEnv("APP_BASIC_AUTH_PASSWORD", "");
    expect(call("GET", "/upload", { authorization: AUTH }).status).toBe(503);
    expect(call("POST", "/api/contracts", { authorization: AUTH }).status).toBe(503);
    expect(passesThrough(call("GET", "/api/health"))).toBe(true);
    expect(passesThrough(call("POST", "/api/webhooks/stripe"))).toBe(true);
  });

  it("cannot be switched off in a deployment", () => {
    deployed();
    vi.stubEnv("APP_DEPLOYED", "0");
    vi.stubEnv("NODE_ENV", "development");
    expect(call("GET", "/upload").status).toBe(401);
  });

  it("never puts credentials in the response", async () => {
    deployed();
    const response = call("GET", "/upload", { authorization: `Basic ${Buffer.from(`${USER}:not-the-password-xyz`).toString("base64")}` });
    const text = await response.text();
    expect(text).not.toContain(USER);
    expect(text).not.toContain("not-the-password-xyz");
    expect(text).not.toContain(PASSWORD);
  });
});
