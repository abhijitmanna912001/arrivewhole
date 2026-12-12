// Offline unit tests for the integration guard's rules. They import no Prisma
// client and open no connection. Every endpoint id, host, database name and
// credential below is SYNTHETIC: none belongs to a real Neon project.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  checkCandidateUrl,
  createRestrictedFetch,
  evaluateIntegrationGuard,
  readTrustedTarget,
  TRUST_FILE_NAME,
  type GuardDecision,
  type GuardInput,
} from "./guard-rules.ts";

const DOMAIN = "region-0.aws.neon.tech";
const DEV = "ep-synthetic-dev-00000001";
const OTHER = "ep-synthetic-other-00000002";
const DATABASE = "synthetic_db";
const SECRET = "synthetic-password-not-real";

const pooledHost = (endpoint: string) => `${endpoint}-pooler.${DOMAIN}`;
const directHost = (endpoint: string) => `${endpoint}.${DOMAIN}`;
const url = (host: string, database = DATABASE, query = "sslmode=require&channel_binding=require") =>
  `postgresql://synthetic_user:${SECRET}@${host}/${database}${query ? `?${query}` : ""}`;

const trust = (endpoint = DEV, overrides: Record<string, unknown> = {}) => ({
  branch: "garvit-dev",
  endpointId: endpoint,
  pooledHost: pooledHost(endpoint),
  directHost: directHost(endpoint),
  database: DATABASE,
  verifiedOn: "2026-12-11",
  ...overrides,
});

/** A fully consistent run against `endpoint`: both URLs and the run-time argument agree on it. */
function run(endpoint: string, changes: { env?: Record<string, string | undefined>; envFile?: Record<string, string> | null; trustFile?: GuardInput["trustFile"] } = {}): GuardDecision {
  return evaluateIntegrationGuard({
    env: { ARRIVEWHOLE_INTEGRATION: "garvit-dev", INTEGRATION_EXPECTED_ENDPOINT: endpoint, ...changes.env },
    envFile: changes.envFile === undefined ? { DATABASE_URL: url(pooledHost(endpoint)), DATABASE_URL_UNPOOLED: url(directHost(endpoint)) } : changes.envFile,
    trustFile: changes.trustFile ?? { state: "present", value: trust(DEV) },
  });
}

const reasonOf = (decision: GuardDecision) => (decision.ok ? "" : decision.reason);

describe("pinned garvit-dev identity", () => {
  it("accepts candidates that match the pinned identity exactly", () => {
    const decision = run(DEV);
    expect(decision).toMatchObject({ ok: true, databaseUrl: url(pooledHost(DEV)), allowedFetchHosts: [pooledHost(DEV), directHost(DEV)] });
  });

  it("MANDATORY: rejects another endpoint even when both database URLs and the run-time argument agree on it", () => {
    // Everything the operator supplies points at OTHER and is self-consistent. Only the pin says garvit-dev is DEV.
    const decision = run(OTHER);
    expect(decision.ok).toBe(false);
    expect(reasonOf(decision)).toMatch(/pinned garvit-dev/);
    // Control: the very same candidates pass when the pin names that endpoint, so the pin alone decided.
    expect(run(OTHER, { trustFile: { state: "present", value: trust(OTHER) } }).ok).toBe(true);
  });

  it("rejects database URLs on another endpoint even when the run-time argument repeats the pin", () => {
    const decision = run(DEV, { envFile: { DATABASE_URL: url(pooledHost(OTHER)), DATABASE_URL_UNPOOLED: url(directHost(OTHER)) } });
    expect(reasonOf(decision)).toBe("DATABASE_URL does not use the pinned garvit-dev host.");
  });

  it("rejects a run-time argument that differs from the pin even when the database URLs match it", () => {
    const decision = run(DEV, { env: { INTEGRATION_EXPECTED_ENDPOINT: OTHER } });
    expect(reasonOf(decision)).toContain("INTEGRATION_EXPECTED_ENDPOINT does not match the pinned");
  });

  it("rejects one matching and one foreign URL", () => {
    expect(reasonOf(run(DEV, { envFile: { DATABASE_URL: url(pooledHost(DEV)), DATABASE_URL_UNPOOLED: url(directHost(OTHER)) } }))).toBe(
      "DATABASE_URL_UNPOOLED does not use the pinned garvit-dev host.",
    );
  });
});

describe("trust file", () => {
  it("is required: a missing file refuses, and is never derived from the candidates", () => {
    const decision = run(DEV, { trustFile: { state: "missing" } });
    expect(reasonOf(decision)).toContain(`${TRUST_FILE_NAME} is missing`);
  });

  it("refuses unreadable JSON", () => {
    expect(reasonOf(run(DEV, { trustFile: { state: "unreadable" } }))).toContain("not readable JSON");
  });

  it.each([
    ["a missing field", { ...trust(), database: undefined }, "database"],
    ["an unknown field", trust(DEV, { extra: true }), "(root)"],
    ["another branch name", trust(DEV, { branch: "production" }), "branch"],
    ["a placeholder date", trust(DEV, { verifiedOn: "YYYY-MM-DD" }), "verifiedOn"],
    ["a placeholder endpoint", trust(DEV, { endpointId: "ep-REPLACE-ME" }), "endpointId"],
    ["a non-object", "ep-synthetic-dev-00000001", "(root)"],
  ])("refuses %s", (_label, value, field) => {
    const result = readTrustedTarget({ state: "present", value });
    expect(result).toMatchObject({ ok: false });
    expect(result.ok ? "" : result.reason).toContain(field);
  });

  it.each([
    ["hosts of another endpoint", trust(DEV, { pooledHost: pooledHost(OTHER), directHost: directHost(OTHER) })],
    ["the direct host given as the pooled host", trust(DEV, { pooledHost: directHost(DEV) })],
    ["the pooled host given as the direct host", trust(DEV, { directHost: pooledHost(DEV) })],
    ["hosts in two domains", trust(DEV, { directHost: `${DEV}.region-9.aws.neon.tech` })],
    ["hosts outside neon.tech", trust(DEV, { pooledHost: `${DEV}-pooler.db.example.test`, directHost: `${DEV}.db.example.test` })],
  ])("refuses an inconsistent pin: %s", (_label, value) => {
    const result = readTrustedTarget({ state: "present", value });
    expect(result.ok ? "" : result.reason).toContain("inconsistent");
  });
});

describe("opt-in and deployment refusal", () => {
  it("requires the explicit opt-in", () => {
    expect(reasonOf(run(DEV, { env: { ARRIVEWHOLE_INTEGRATION: undefined } }))).toContain("set ARRIVEWHOLE_INTEGRATION=garvit-dev");
    expect(reasonOf(run(DEV, { env: { ARRIVEWHOLE_INTEGRATION: "production" } }))).toContain("set ARRIVEWHOLE_INTEGRATION=garvit-dev");
  });

  it.each(["VERCEL", "VERCEL_ENV", "APP_DEPLOYED"])("refuses when %s is set", (flag) => {
    expect(reasonOf(run(DEV, { env: { [flag]: "1" } }))).toBe(`${flag} is set; integration tests never run in a deployment.`);
  });

  it("refuses NODE_ENV=production", () => {
    expect(reasonOf(run(DEV, { env: { NODE_ENV: "production" } }))).toBe("NODE_ENV is production.");
  });

  it("refuses a deployment before the trust file or any URL is considered", () => {
    const decision = run(OTHER, { env: { APP_DEPLOYED: "1" }, envFile: null, trustFile: { state: "missing" } });
    expect(reasonOf(decision)).toContain("APP_DEPLOYED is set");
  });
});

describe("pooled and direct pairing", () => {
  it("refuses a direct host in DATABASE_URL", () => {
    expect(reasonOf(run(DEV, { envFile: { DATABASE_URL: url(directHost(DEV)), DATABASE_URL_UNPOOLED: url(directHost(DEV)) } }))).toBe(
      "DATABASE_URL does not use the pinned garvit-dev host.",
    );
  });

  it("refuses a pooled host in DATABASE_URL_UNPOOLED", () => {
    expect(reasonOf(run(DEV, { envFile: { DATABASE_URL: url(pooledHost(DEV)), DATABASE_URL_UNPOOLED: url(pooledHost(DEV)) } }))).toBe(
      "DATABASE_URL_UNPOOLED does not use the pinned garvit-dev host.",
    );
  });

  it("refuses the two URLs swapped", () => {
    expect(run(DEV, { envFile: { DATABASE_URL: url(directHost(DEV)), DATABASE_URL_UNPOOLED: url(pooledHost(DEV)) } }).ok).toBe(false);
  });
});

describe("candidate URLs", () => {
  const expected = { host: pooledHost(DEV), database: DATABASE };
  const check = (raw: string) => checkCandidateUrl("DATABASE_URL", raw, expected);

  it("accepts the pinned host, database and the usual parameters", () => {
    expect(check(url(pooledHost(DEV)))).toBeNull();
    expect(check(url(pooledHost(DEV), DATABASE, "sslmode=verify-full"))).toBeNull();
    expect(check(`postgres://u:p@${pooledHost(DEV)}:5432/${DATABASE}?sslmode=require`)).toBeNull();
  });

  it.each([
    ["not a URL", "not a url", "is not a valid URL"],
    ["an empty string", "", "is not a valid URL"],
    ["another scheme", `https://${pooledHost(DEV)}/${DATABASE}?sslmode=require`, "is not a postgresql:// URL"],
    ["an unexpected port", `postgresql://u:p@${pooledHost(DEV)}:6543/${DATABASE}?sslmode=require`, "unexpected port"],
    ["a fragment", `${url(pooledHost(DEV))}#x`, "has a fragment"],
    ["a malformed database name", `postgresql://u:p@${pooledHost(DEV)}/%E0%A4%A?sslmode=require`, "malformed database name"],
  ])("refuses %s", (_label, raw, problem) => {
    expect(check(raw)).toContain(problem);
  });

  it.each([
    ["a Neon host of another endpoint", pooledHost(OTHER)],
    ["the pinned host as a prefix of another domain", `${pooledHost(DEV)}.example.test`],
    ["the pinned host as a suffix", `x-${pooledHost(DEV)}`],
    ["a different letter case", pooledHost(DEV).toUpperCase()],
    ["the pinned endpoint in another Neon domain", `${DEV}-pooler.region-9.aws.neon.tech`],
  ])("requires the exact pinned host, not a Neon suffix: %s", (_label, host) => {
    expect(check(url(host))).toBe("DATABASE_URL does not use the pinned garvit-dev host.");
  });

  it("refuses another database name on either URL", () => {
    expect(check(url(pooledHost(DEV), "other_db"))).toBe("DATABASE_URL does not name the pinned garvit-dev database.");
    expect(check(url(pooledHost(DEV), ""))).toBe("DATABASE_URL does not name the pinned garvit-dev database.");
    expect(reasonOf(run(DEV, { envFile: { DATABASE_URL: url(pooledHost(DEV)), DATABASE_URL_UNPOOLED: url(directHost(DEV), "other_db") } }))).toBe(
      "DATABASE_URL_UNPOOLED does not name the pinned garvit-dev database.",
    );
  });

  it.each([
    ["options (can name another endpoint)", `sslmode=require&options=endpoint%3D${OTHER}`, 'not allowed: "options"'],
    ["host", `sslmode=require&host=${pooledHost(OTHER)}`, 'not allowed: "host"'],
    ["dbname", "sslmode=require&dbname=other_db", 'not allowed: "dbname"'],
    ["schema", "sslmode=require&schema=other", 'not allowed: "schema"'],
    ["an odd parameter name", "sslmode=require&X-Y%20Z=1", "not allowed: an unrecognised parameter"],
    ["sslmode=disable", "sslmode=disable", 'value that is not allowed for the connection parameter "sslmode"'],
    ["channel_binding=disable", "sslmode=require&channel_binding=disable", 'connection parameter "channel_binding"'],
    ["a repeated parameter", "sslmode=require&sslmode=require", 'repeats the connection parameter "sslmode"'],
    ["no sslmode", "", "must set sslmode"],
  ])("refuses inappropriate connection parameters: %s", (_label, query, problem) => {
    expect(check(url(pooledHost(DEV), DATABASE, query))).toContain(problem);
  });
});

describe(".env and inherited values", () => {
  it("refuses when .env cannot be read or a URL is missing from it", () => {
    expect(reasonOf(run(DEV, { envFile: null }))).toBe(".env could not be read.");
    expect(reasonOf(run(DEV, { envFile: { DATABASE_URL: url(pooledHost(DEV)) } }))).toBe("DATABASE_URL_UNPOOLED is missing from .env.");
    expect(reasonOf(run(DEV, { envFile: { DATABASE_URL: "", DATABASE_URL_UNPOOLED: url(directHost(DEV)) } }))).toBe("DATABASE_URL is missing from .env.");
  });

  it("refuses an inherited database URL that differs from .env, and accepts an identical one", () => {
    expect(reasonOf(run(DEV, { env: { DATABASE_URL: url(pooledHost(OTHER)) } }))).toBe("DATABASE_URL is inherited from the shell and differs from .env.");
    expect(reasonOf(run(DEV, { env: { DATABASE_URL_UNPOOLED: url(directHost(OTHER)) } }))).toBe(
      "DATABASE_URL_UNPOOLED is inherited from the shell and differs from .env.",
    );
    expect(run(DEV, { env: { DATABASE_URL: url(pooledHost(DEV)), DATABASE_URL_UNPOOLED: url(directHost(DEV)) } }).ok).toBe(true);
  });

  it.each(["PGHOST", "PGOPTIONS", "PGDATABASE", "PGSERVICE"])("refuses an inherited %s", (name) => {
    expect(reasonOf(run(DEV, { env: { [name]: "anything" } }))).toBe(`${name} is inherited from the shell; unset it.`);
  });
});

describe("refusal reasons", () => {
  it("never contain an endpoint id, a host, a database name or a credential", () => {
    const refusals = [
      run(OTHER),
      run(DEV, { env: { INTEGRATION_EXPECTED_ENDPOINT: OTHER } }),
      run(DEV, { envFile: { DATABASE_URL: url(pooledHost(OTHER)), DATABASE_URL_UNPOOLED: url(directHost(OTHER)) } }),
      run(DEV, { envFile: { DATABASE_URL: url(pooledHost(DEV), "other_db"), DATABASE_URL_UNPOOLED: url(directHost(DEV)) } }),
      run(DEV, { envFile: { DATABASE_URL: url(pooledHost(DEV), DATABASE, `sslmode=require&options=endpoint%3D${OTHER}`), DATABASE_URL_UNPOOLED: url(directHost(DEV)) } }),
      run(DEV, { env: { DATABASE_URL: url(pooledHost(OTHER)) } }),
      run(DEV, { trustFile: { state: "present", value: trust(DEV, { pooledHost: pooledHost(OTHER) }) } }),
    ];
    for (const decision of refusals) {
      expect(decision.ok).toBe(false);
      const reason = reasonOf(decision);
      for (const secret of [DEV, OTHER, DOMAIN, DATABASE, "other_db", SECRET, "synthetic_user"]) expect(reason).not.toContain(secret);
    }
  });
});

describe("restricted fetch", () => {
  const allowed = [pooledHost(DEV), directHost(DEV)];
  const setup = () => {
    const real = vi.fn(async () => new Response("ok"));
    return { real, restricted: createRestrictedFetch(allowed, real as unknown as typeof fetch) };
  };

  it("passes https requests to the pinned hosts through, for string, URL and Request inputs", async () => {
    const { real, restricted } = setup();
    await restricted(`https://${pooledHost(DEV)}/sql`);
    await restricted(new URL(`https://${directHost(DEV)}/sql`));
    await restricted(new Request(`https://${pooledHost(DEV)}/sql`, { method: "POST" }));
    expect(real).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["another Neon endpoint", `https://${pooledHost(OTHER)}/sql`],
    ["the regional Neon API host", `https://api.${DOMAIN}/sql`],
    ["the Neon console API", "https://console.neon.tech/api/v2/projects"],
    ["Stripe", "https://api.stripe.com/v1/customers"],
    ["OpenAI", "https://api.openai.com/v1/responses"],
    ["the pinned host over plain http", `http://${pooledHost(DEV)}/sql`],
    ["a look-alike host", `https://${pooledHost(DEV)}.example.test/sql`],
  ])("blocks %s without calling the real fetch", (_label, target) => {
    const { real, restricted } = setup();
    expect(() => restricted(target)).toThrow("[integration guard] blocked fetch");
    expect(real).not.toHaveBeenCalled();
  });

  it("blocks a malformed URL", () => {
    const { real, restricted } = setup();
    expect(() => restricted("not a url")).toThrow("malformed URL");
    expect(real).not.toHaveBeenCalled();
  });
});

describe("repository hygiene", () => {
  const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

  it("the trust file is git-ignored", () => {
    expect(read(".gitignore").split(/\r?\n/)).toContain(`/${TRUST_FILE_NAME}`);
  });

  it("the rules import nothing but zod, so they stay offline", () => {
    const imports = [...read("integration/guard-rules.ts").matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
    expect(imports).toEqual(["zod"]);
  });

  it("the default Vitest config still excludes the PostgreSQL integration tests", () => {
    const config = read("vitest.config.mts");
    expect(config).not.toContain(".int.test");
    expect(config).not.toContain("integration/guard.ts");
    expect(config).toContain("integration/**/*.unit.test.ts");
  });
});
