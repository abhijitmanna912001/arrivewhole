// Unit tests for lib/access.ts. Synthetic credentials only; no network.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BASIC_REALM,
  accessDeniedResponse,
  checkAccess,
  isDeployedEnvironment,
  isPublicAccessEnabled,
  parseBasicAuthorization,
  readAccessConfig,
  requireAccess,
  type AccessEnv,
} from "./access";

// Synthetic test values. They are not real credentials for anything.
const USER = "aw-synthetic-user";
const PASSWORD = "synthetic-test-password-0001";
const APP = "https://arrivewhole.example.test";

const DEPLOYED: AccessEnv = {
  VERCEL: "1",
  VERCEL_ENV: "production",
  APP_BASIC_AUTH_USER: USER,
  APP_BASIC_AUTH_PASSWORD: PASSWORD,
  APP_BASE_URL: APP,
};

function basic(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

function request(
  method: string,
  path = "/api/contracts",
  headers: Record<string, string> = {},
): Request {
  return new Request(`${APP}${path}`, { method, headers });
}

const authed = (extra: Record<string, string> = {}) => ({ authorization: basic(USER, PASSWORD), ...extra });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isDeployedEnvironment", () => {
  it("treats local next dev and local next start as not deployed", () => {
    expect(isDeployedEnvironment({ NODE_ENV: "development" })).toBe(false);
    expect(isDeployedEnvironment({ NODE_ENV: "production" })).toBe(false);
    expect(isDeployedEnvironment({})).toBe(false);
    expect(isDeployedEnvironment({ VERCEL: "", APP_DEPLOYED: "" })).toBe(false);
  });

  it("treats Vercel Preview and Production as deployed", () => {
    expect(isDeployedEnvironment({ VERCEL: "1", VERCEL_ENV: "preview" })).toBe(true);
    expect(isDeployedEnvironment({ VERCEL: "1", VERCEL_ENV: "production" })).toBe(true);
  });

  it("honours the explicit APP_DEPLOYED flag, and no value turns protection off", () => {
    expect(isDeployedEnvironment({ APP_DEPLOYED: "1" })).toBe(true);
    expect(isDeployedEnvironment({ APP_DEPLOYED: "0" })).toBe(true);
    expect(isDeployedEnvironment({ APP_DEPLOYED: "false" })).toBe(true);
    expect(isDeployedEnvironment({ VERCEL: "1", APP_DEPLOYED: "0" })).toBe(true);
  });
});

describe("local runs stay open", () => {
  it.each([{ NODE_ENV: "development" }, { NODE_ENV: "production" }])("allows anything with %o", (env) => {
    const req = request("POST", "/api/contracts", { origin: "https://evil.example" });
    expect(checkAccess(req, env)).toEqual({ allowed: true, deployed: false });
    expect(requireAccess(req, env)).toBeNull();
  });
});

describe("APP_PUBLIC opt-out", () => {
  it("allows every deployed request only when APP_PUBLIC is exactly 1", () => {
    const env = { VERCEL: "1", APP_PUBLIC: "1" };
    const req = request("POST", "/api/contracts", { origin: "https://evil.example" });

    expect(isPublicAccessEnabled(env)).toBe(true);
    expect(checkAccess(req, env)).toEqual({ allowed: true, deployed: true });
    expect(requireAccess(req, env)).toBeNull();
  });

  it.each([
    ["unset", undefined],
    ["off", ""],
    ["true", "true"],
    ["zero", "0"],
  ])("does not opt out when APP_PUBLIC is %s", (_name, APP_PUBLIC) => {
    const env = { VERCEL: "1", APP_PUBLIC };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(isPublicAccessEnabled(env)).toBe(false);
    expect(checkAccess(request("GET", "/upload"), env)).toEqual({
      allowed: false,
      status: 503,
      code: "AUTH_NOT_CONFIGURED",
    });
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe("deployed configuration fails closed with 503", () => {
  const cases: [string, AccessEnv][] = [
    ["no credentials or base URL", { VERCEL: "1" }],
    ["missing user", { ...DEPLOYED, APP_BASIC_AUTH_USER: undefined }],
    ["missing password", { ...DEPLOYED, APP_BASIC_AUTH_PASSWORD: "" }],
    ["missing base URL", { ...DEPLOYED, APP_BASE_URL: undefined }],
    ["short password", { ...DEPLOYED, APP_BASIC_AUTH_PASSWORD: "short-password" }],
    ["user with a colon", { ...DEPLOYED, APP_BASIC_AUTH_USER: "a:b" }],
    ["user with surrounding spaces", { ...DEPLOYED, APP_BASIC_AUTH_USER: ` ${USER}` }],
    ["password with a control character", { ...DEPLOYED, APP_BASIC_AUTH_PASSWORD: `${PASSWORD}\n` }],
    ["http base URL", { ...DEPLOYED, APP_BASE_URL: "http://arrivewhole.example.test" }],
    ["base URL with a path", { ...DEPLOYED, APP_BASE_URL: `${APP}/app` }],
    ["base URL with credentials", { ...DEPLOYED, APP_BASE_URL: "https://u:p@arrivewhole.example.test" }],
    ["unparseable base URL", { ...DEPLOYED, APP_BASE_URL: "not a url" }],
    ["APP_DEPLOYED without configuration", { APP_DEPLOYED: "1" }],
  ];

  it.each(cases)("%s", (_name, env) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // Even valid-looking credentials must not get through a broken configuration.
    const decision = checkAccess(request("GET", "/", authed()), env);
    expect(decision).toEqual({ allowed: false, status: 503, code: "AUTH_NOT_CONFIGURED" });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("logs variable names and rules, never their values", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const secretLooking = "synthetic-short-pw";
    checkAccess(request("GET"), { ...DEPLOYED, APP_BASIC_AUTH_PASSWORD: secretLooking, APP_BASIC_AUTH_USER: "u:x" });
    const logged = log.mock.calls.flat().join(" ");
    expect(logged).toContain("APP_BASIC_AUTH_PASSWORD");
    expect(logged).toContain("APP_BASIC_AUTH_USER");
    expect(logged).not.toContain(secretLooking);
    expect(logged).not.toContain("u:x");
  });

  it("reports every problem with the configuration at once", () => {
    const result = readAccessConfig({ VERCEL: "1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems).toHaveLength(3);
  });
});

describe("authentication in a deployment", () => {
  it("returns 401 when credentials are missing", () => {
    expect(checkAccess(request("GET", "/"), DEPLOYED)).toEqual({ allowed: false, status: 401, code: "AUTH_REQUIRED" });
  });

  it("returns 401 for a wrong user or a wrong password", () => {
    expect(checkAccess(request("GET", "/", { authorization: basic("someone-else", PASSWORD) }), DEPLOYED)).toMatchObject({ status: 401 });
    expect(checkAccess(request("GET", "/", { authorization: basic(USER, `${PASSWORD}x`) }), DEPLOYED)).toMatchObject({ status: 401 });
    expect(checkAccess(request("GET", "/", { authorization: basic(USER, "") }), DEPLOYED)).toMatchObject({ status: 401 });
  });

  it("allows valid credentials on Preview and Production, pages and APIs", () => {
    for (const VERCEL_ENV of ["preview", "production"]) {
      const env = { ...DEPLOYED, VERCEL_ENV };
      expect(checkAccess(request("GET", "/", authed()), env)).toEqual({ allowed: true, deployed: true });
      expect(checkAccess(request("GET", "/api/shipments/x", authed()), env)).toEqual({ allowed: true, deployed: true });
    }
  });

  it("accepts the scheme in any case and a password that contains colons", () => {
    const lower = basic(USER, PASSWORD).replace("Basic", "basic");
    expect(checkAccess(request("GET", "/", { authorization: lower }), DEPLOYED)).toMatchObject({ allowed: true });
    const env = { ...DEPLOYED, APP_BASIC_AUTH_PASSWORD: "synthetic:password:with:colons" };
    const header = basic(USER, "synthetic:password:with:colons");
    expect(checkAccess(request("GET", "/", { authorization: header }), env)).toMatchObject({ allowed: true });
  });

  it.each([
    ["empty", ""],
    ["scheme only", "Basic"],
    ["scheme and space", "Basic "],
    ["other scheme", `Bearer ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`],
    ["not base64", "Basic !!!!"],
    ["bad base64 length", "Basic YWJj="],
    ["no colon", `Basic ${Buffer.from(`${USER}${PASSWORD}`).toString("base64")}`],
    ["invalid UTF-8", `Basic ${Buffer.from([0xff, 0xfe, 0x3a, 0xff]).toString("base64")}`],
    ["oversized", `Basic ${"A".repeat(2000)}`],
    ["two tokens", `${basic(USER, PASSWORD)} extra`],
  ])("treats a malformed header (%s) as missing: 401, no throw", (_name, header) => {
    expect(() => checkAccess(request("GET", "/", { authorization: header }), DEPLOYED)).not.toThrow();
    expect(checkAccess(request("GET", "/", { authorization: header }), DEPLOYED)).toMatchObject({ status: 401 });
  });

  it("parses only well-formed Basic credentials", () => {
    expect(parseBasicAuthorization(null)).toBeNull();
    expect(parseBasicAuthorization(basic("a", "b:c"))).toEqual({ user: "a", password: "b:c" });
  });

  it("never logs anything about a failed authentication", () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    checkAccess(request("GET", "/", { authorization: basic(USER, "wrong-password-value-xyz") }), DEPLOYED);
    checkAccess(request("GET", "/", { authorization: "Basic !!!!" }), DEPLOYED);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("origin checks on mutations in a deployment", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("allows %s from the configured origin", (method) => {
    expect(checkAccess(request(method, "/api/contracts", authed({ origin: APP })), DEPLOYED)).toMatchObject({ allowed: true });
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("rejects %s from a foreign origin with 403", (method) => {
    expect(checkAccess(request(method, "/api/contracts", authed({ origin: "https://evil.example" })), DEPLOYED)).toEqual({
      allowed: false,
      status: 403,
      code: "ORIGIN_REJECTED",
    });
  });

  it("rejects the literal null origin and malformed origins", () => {
    for (const origin of ["null", "not a url", `${APP}/path`, "http://arrivewhole.example.test", `${APP}:443`, "HTTPS://ARRIVEWHOLE.EXAMPLE.TEST"]) {
      expect(checkAccess(request("POST", "/api/contracts", authed({ origin })), DEPLOYED)).toMatchObject({ status: 403 });
    }
  });

  it("allows an authenticated mutation with no Origin header (curl, server clients)", () => {
    expect(checkAccess(request("POST", "/api/contracts", authed()), DEPLOYED)).toEqual({ allowed: true, deployed: true });
  });

  it("does not apply origin rules to read-only methods", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(checkAccess(request(method, "/api/contracts", authed({ origin: "https://evil.example" })), DEPLOYED)).toMatchObject({
        allowed: true,
      });
    }
  });

  it("checks credentials before the origin", () => {
    expect(checkAccess(request("POST", "/api/contracts", { origin: "https://evil.example" }), DEPLOYED)).toMatchObject({ status: 401 });
  });

  it("never derives the trusted origin from Host or X-Forwarded-Host", () => {
    const spoofed = authed({
      origin: "https://evil.example",
      host: "evil.example",
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
    });
    expect(checkAccess(request("POST", "/api/contracts", spoofed), DEPLOYED)).toMatchObject({ status: 403 });
  });

  it("trusts Vercel's own deployment URLs from the environment", () => {
    const env = {
      ...DEPLOYED,
      VERCEL_URL: "arrivewhole-abc123.vercel.app",
      VERCEL_BRANCH_URL: "arrivewhole-git-feature.vercel.app",
      VERCEL_PROJECT_PRODUCTION_URL: "arrivewhole.vercel.app",
    };
    for (const host of [env.VERCEL_URL, env.VERCEL_BRANCH_URL, env.VERCEL_PROJECT_PRODUCTION_URL]) {
      expect(checkAccess(request("POST", "/api/contracts", authed({ origin: `https://${host}` })), env)).toMatchObject({ allowed: true });
    }
    // A malformed platform value adds no trust.
    const bad = { ...DEPLOYED, VERCEL_URL: "evil.example/path" };
    expect(checkAccess(request("POST", "/api/contracts", authed({ origin: "https://evil.example" })), bad)).toMatchObject({ status: 403 });
  });
});

describe("denial responses", () => {
  it("401 carries a Basic challenge and is not cached", async () => {
    const response = requireAccess(request("GET", "/"), DEPLOYED) as Response;
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(BASIC_REALM);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Authentication required.", code: "AUTH_REQUIRED" });
  });

  it("403 and 503 are not cached and carry no challenge", () => {
    for (const denial of [
      { allowed: false, status: 403, code: "ORIGIN_REJECTED" },
      { allowed: false, status: 503, code: "AUTH_NOT_CONFIGURED" },
    ] as const) {
      const response = accessDeniedResponse(denial);
      expect(response.status).toBe(denial.status);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("www-authenticate")).toBeNull();
    }
  });

  it("never echoes credentials, headers or configuration in the body", async () => {
    const attempts = [
      request("GET", "/", { authorization: basic(USER, "wrong-password-value-xyz") }),
      request("POST", "/", authed({ origin: "https://evil.example" })),
    ];
    for (const attempt of attempts) {
      const response = requireAccess(attempt, DEPLOYED) as Response;
      const text = await response.text();
      for (const sensitive of [USER, PASSWORD, "wrong-password-value-xyz", "evil.example", APP]) {
        expect(text).not.toContain(sensitive);
      }
      expect(text).not.toContain(basic(USER, PASSWORD).slice(6));
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    const misconfigured = requireAccess(request("GET", "/", authed()), { ...DEPLOYED, APP_BASIC_AUTH_PASSWORD: "short-but-secret" }) as Response;
    expect(await misconfigured.text()).not.toContain("short-but-secret");
  });
});
