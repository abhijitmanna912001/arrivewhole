// Unit tests for lib/fetch-api.ts. fetch is stubbed with real Response
// objects; no network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessDeniedResponse } from "./access";
import { fetchApi } from "./fetch-api";

function stubFetch(impl: () => Promise<Response>) {
  const mock = vi.fn(impl);
  vi.stubGlobal("fetch", mock);
  return mock;
}

function respond(response: Response) {
  return stubFetch(async () => response);
}

/** A response whose body stream fails while it is read. */
function brokenBody(status: number): Response {
  const stream = new ReadableStream({
    pull(controller) {
      controller.error(new TypeError("connection reset"));
    },
  });
  return new Response(stream, { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("successful responses", () => {
  it("returns ok with the parsed body for a 2xx", async () => {
    const body = { id: "a1", terms: {}, unclearFields: [], unverifiedClauses: [], canApprove: true };
    respond(Response.json(body, { status: 201 }));
    expect(await fetchApi("/api/contracts")).toEqual({ kind: "ok", status: 201, body });
  });

  it.each([
    ["an empty body", new Response(null, { status: 200 })],
    ["a non-JSON body", new Response("<html>ok</html>", { status: 200 })],
    ["a body that fails while it is read", brokenBody(201)],
  ])("returns ok with a null body for %s", async (_name, response) => {
    respond(response);
    expect(await fetchApi("/api/contracts")).toEqual({ kind: "ok", status: response.status, body: null });
  });
});

describe("error responses", () => {
  it("returns the API's error text and keeps the body", async () => {
    respond(Response.json({ error: "The file is empty." }, { status: 400 }));
    expect(await fetchApi("/api/contracts")).toEqual({
      kind: "error",
      status: 400,
      code: null,
      message: "The file is empty.",
      body: { error: "The file is empty." },
    });
  });

  it("keeps a body that has no error key, such as the approve 422 problems", async () => {
    const body = { problems: ["The reduced rate must be lower than the full rate."] };
    respond(Response.json(body, { status: 422 }));
    expect(await fetchApi("/api/contracts/x/approve")).toEqual({
      kind: "error",
      status: 422,
      code: null,
      message: null,
      body,
    });
  });

  it.each([
    ["a non-string error and code", { error: 42, code: {} }],
    ["an error object (platform style)", { error: { code: "413", message: "Too large" } }],
    ["a JSON array", ["error", "code"]],
    ["a JSON string", "Internal error."],
  ])("reads message and code only when they are strings: %s", async (_name, body) => {
    respond(Response.json(body, { status: 413 }));
    const result = await fetchApi("/api/contracts");
    expect(result).toMatchObject({ kind: "error", status: 413, code: null, message: null });
  });

  it.each([
    ["a non-JSON error page", new Response("<html>Bad gateway</html>", { status: 502 })],
    ["a body that fails while it is read", brokenBody(502)],
  ])("treats %s as an error with no message and a null body", async (_name, response) => {
    respond(response);
    expect(await fetchApi("/api/contracts")).toEqual({
      kind: "error",
      status: 502,
      code: null,
      message: null,
      body: null,
    });
  });
});

describe("access problems", () => {
  it.each([
    [401, "AUTH_REQUIRED", "Authentication required."],
    [403, "ORIGIN_REJECTED", "Request origin not allowed."],
    [503, "AUTH_NOT_CONFIGURED", "Access control is not configured."],
  ] as const)("classifies the real %i %s denial from lib/access.ts", async (status, code, message) => {
    const fetchMock = respond(accessDeniedResponse({ allowed: false, status, code }));
    expect(await fetchApi("/api/contracts", { method: "POST" })).toEqual({
      kind: "access",
      status,
      code,
      message,
    });
    // Never retried after an access problem.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["401 without a code", 401, { error: "Unauthorized" }],
    ["403 without a body", 403, null],
    ["503 STRIPE_UNCERTAIN from the billing APIs", 503, { error: "Stripe did not answer.", code: "STRIPE_UNCERTAIN" }],
  ])("treats %s as a normal error", async (_name, status, body) => {
    respond(body === null ? new Response(null, { status }) : Response.json(body, { status }));
    const result = await fetchApi("/api/contracts");
    expect(result.kind).toBe("error");
    expect(result).toMatchObject({ status });
  });

  it.each([
    [401, "ORIGIN_REJECTED"],
    [403, "AUTH_NOT_CONFIGURED"],
    [503, "AUTH_REQUIRED"],
    [400, "AUTH_REQUIRED"],
    [500, "AUTH_NOT_CONFIGURED"],
  ])("needs the exact status and code pair: %i with %s is a normal error", async (status, code) => {
    respond(Response.json({ error: "Denied.", code }, { status }));
    expect(await fetchApi("/api/contracts")).toEqual({
      kind: "error",
      status,
      code,
      message: "Denied.",
      body: { error: "Denied.", code },
    });
  });

  it("ignores codes that only exist on the object prototype", async () => {
    respond(Response.json({ error: "Denied.", code: "toString" }, { status: 401 }));
    expect((await fetchApi("/api/contracts")).kind).toBe("error");
  });
});

describe("network failures", () => {
  it.each([
    ["a network error", new TypeError("Failed to fetch")],
    ["an abort", new DOMException("The operation was aborted.", "AbortError")],
  ])("returns network when fetch throws %s, after one call", async (_name, error) => {
    const fetchMock = stubFetch(async () => {
      throw error;
    });
    expect(await fetchApi("/api/contracts", { method: "POST" })).toEqual({ kind: "network" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("the request", () => {
  it("is sent once, as given, and never from the HTTP cache", async () => {
    const fetchMock = respond(Response.json({ id: "a1" }, { status: 201 }));
    const body = new FormData();
    body.append("file", new File(["%PDF-1.7"], "contract.pdf", { type: "application/pdf" }));
    const signal = new AbortController().signal;

    await fetchApi("/api/contracts", { method: "POST", body, signal, cache: "force-cache" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/contracts", {
      method: "POST",
      body,
      signal,
      cache: "no-store",
    });
  });
});
