// Pure decision rules for the PostgreSQL integration guard (integration/guard.ts,
// docs/integration-tests.md). No Prisma, no database, no file system, no
// network: every input is passed in, so the rules are unit-tested offline.
//
// Identity model. The garvit-dev identity comes from a local trust file
// (TRUST_FILE_NAME) that a person writes once from the Neon Dashboard. It is
// established separately from the two things an operator supplies at run time:
// the candidate database URLs (.env) and INTEGRATION_EXPECTED_ENDPOINT. Those
// must match the pinned identity; agreeing with each other is not enough.
//
// What this is not. The trust file is only as good as the manual Dashboard
// verification behind it. Nothing here asks Neon which branch an endpoint
// belongs to, so it is not live Neon authentication.
import { z } from "zod";

/** Local, git-ignored, never generated or rewritten by any code in this repository. */
export const TRUST_FILE_NAME = ".integration-trust.json";
export const INTEGRATION_BRANCH = "garvit-dev";

export type GuardEnv = Readonly<Record<string, string | undefined>>;

export type TrustFile =
  | { state: "missing" }
  | { state: "unreadable" }
  /** The parsed JSON, not yet validated. */
  | { state: "present"; value: unknown };

export type TrustedTarget = {
  branch: typeof INTEGRATION_BRANCH;
  endpointId: string;
  pooledHost: string;
  directHost: string;
  database: string;
  /** The day a person confirmed these values in the Neon Dashboard. */
  verifiedOn: string;
};

export type GuardInput = {
  env: GuardEnv;
  /** The parsed .env file, or null when it could not be read. */
  envFile: Readonly<Record<string, string>> | null;
  trustFile: TrustFile;
};

export type GuardDecision =
  | { ok: true; target: TrustedTarget; databaseUrl: string; allowedFetchHosts: readonly string[] }
  /** Reasons name variables and rules only: never a URL, host, endpoint id or credential. */
  | { ok: false; reason: string };

const ENDPOINT_ID = /^ep-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NEON_DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.neon\.tech$/;

const trustSchema = z.strictObject({
  branch: z.literal(INTEGRATION_BRANCH),
  endpointId: z.string().regex(ENDPOINT_ID),
  pooledHost: z.string().min(1).max(253),
  directHost: z.string().min(1).max(253),
  database: z.string().regex(/^[A-Za-z0-9_-]{1,63}$/),
  verifiedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const DEPLOYMENT_FLAGS = ["VERCEL", "VERCEL_ENV", "APP_DEPLOYED"] as const;

/**
 * libpq-style variables that pg-based clients read as defaults. An inherited
 * value could redirect or reconfigure the connection behind the validated URL.
 */
const INHERITED_CONNECTION_VARIABLES = [
  "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGOPTIONS", "PGSERVICE", "PGSERVICEFILE",
  "PGSSLMODE", "PGSSLROOTCERT", "PGCHANNELBINDING", "PGTARGETSESSIONATTRS",
] as const;

/** Connection parameters a candidate URL may carry, each with its allowed values. Anything else is refused. */
const ALLOWED_PARAMETERS: Readonly<Record<string, (value: string) => boolean>> = {
  sslmode: (value) => value === "require" || value === "verify-ca" || value === "verify-full",
  channel_binding: (value) => value === "require" || value === "prefer",
  connect_timeout: (value) => /^\d{1,3}$/.test(value),
  pool_timeout: (value) => /^\d{1,3}$/.test(value),
  connection_limit: (value) => /^\d{1,3}$/.test(value),
  pgbouncer: (value) => value === "true",
};

const refuse = (reason: string): GuardDecision => ({ ok: false, reason });
const isSet = (value: string | undefined) => value !== undefined && value !== "";

/** Validates the trust file's own content. It never reads a candidate URL or the run-time argument. */
export function readTrustedTarget(trustFile: TrustFile): { ok: true; target: TrustedTarget } | { ok: false; reason: string } {
  if (trustFile.state === "missing") {
    return { ok: false, reason: `the trust file ${TRUST_FILE_NAME} is missing. A person creates it from the Neon Dashboard; it is never generated.` };
  }
  if (trustFile.state === "unreadable") return { ok: false, reason: `the trust file ${TRUST_FILE_NAME} is not readable JSON.` };
  const parsed = trustSchema.safeParse(trustFile.value);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "(root)")))].join(", ");
    return { ok: false, reason: `the trust file ${TRUST_FILE_NAME} is invalid (${fields}).` };
  }
  const target = parsed.data;
  // The two hosts must be the pooled and direct forms of the pinned endpoint, in the same Neon domain.
  const pooledPrefix = `${target.endpointId}-pooler.`;
  const directPrefix = `${target.endpointId}.`;
  if (!target.pooledHost.startsWith(pooledPrefix) || !target.directHost.startsWith(directPrefix)) {
    return { ok: false, reason: `the trust file ${TRUST_FILE_NAME} is inconsistent: its hosts are not the pooled and direct hosts of its endpoint.` };
  }
  const pooledDomain = target.pooledHost.slice(pooledPrefix.length);
  const directDomain = target.directHost.slice(directPrefix.length);
  if (pooledDomain !== directDomain || !NEON_DOMAIN.test(pooledDomain)) {
    return { ok: false, reason: `the trust file ${TRUST_FILE_NAME} is inconsistent: its hosts are not in one Neon domain.` };
  }
  return { ok: true, target };
}

/** Checks one candidate URL against the pinned host and database. Returns a problem, or null. */
export function checkCandidateUrl(name: string, raw: string, expected: { host: string; database: string }): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `${name} is not a valid URL.`;
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") return `${name} is not a postgresql:// URL.`;
  // Exact match with the pinned host. A Neon-looking suffix is not enough.
  if (url.hostname !== expected.host) return `${name} does not use the pinned ${INTEGRATION_BRANCH} host.`;
  if (url.port !== "" && url.port !== "5432") return `${name} uses an unexpected port.`;
  if (url.hash !== "") return `${name} has a fragment.`;
  let database: string;
  try {
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return `${name} has a malformed database name.`;
  }
  if (database !== expected.database) return `${name} does not name the pinned ${INTEGRATION_BRANCH} database.`;

  const seen = new Set<string>();
  for (const [key, value] of url.searchParams) {
    const label = /^[a-z_]{1,32}$/.test(key) ? `"${key}"` : "an unrecognised parameter";
    if (seen.has(key)) return `${name} repeats the connection parameter ${label}.`;
    seen.add(key);
    const allowed = Object.hasOwn(ALLOWED_PARAMETERS, key) ? ALLOWED_PARAMETERS[key] : undefined;
    if (!allowed) return `${name} carries a connection parameter that is not allowed: ${label}.`;
    if (!allowed(value)) return `${name} has a value that is not allowed for the connection parameter ${label}.`;
  }
  if (!seen.has("sslmode")) return `${name} must set sslmode.`;
  return null;
}

/**
 * The whole guard decision. Order matters: nothing about a candidate URL is
 * looked at until the opt-in, the deployment check and the trust file pass.
 */
export function evaluateIntegrationGuard(input: GuardInput): GuardDecision {
  const { env } = input;

  // 1. Explicit opt-in.
  if (env.ARRIVEWHOLE_INTEGRATION !== INTEGRATION_BRANCH) {
    return refuse(`set ARRIVEWHOLE_INTEGRATION=${INTEGRATION_BRANCH} to run the PostgreSQL integration tests.`);
  }
  // 2. Never a deployment or production.
  for (const name of DEPLOYMENT_FLAGS) {
    if (isSet(env[name])) return refuse(`${name} is set; integration tests never run in a deployment.`);
  }
  if (env.NODE_ENV === "production") return refuse("NODE_ENV is production.");

  // 3. The pinned identity, from the trust file alone.
  const trusted = readTrustedTarget(input.trustFile);
  if (!trusted.ok) return refuse(trusted.reason);
  const { target } = trusted;

  // 4. The run-time argument confirms the pin. It cannot replace it.
  const runtime = env.INTEGRATION_EXPECTED_ENDPOINT ?? "";
  if (!ENDPOINT_ID.test(runtime)) return refuse("INTEGRATION_EXPECTED_ENDPOINT must be a compute endpoint id.");
  if (runtime !== target.endpointId) {
    return refuse(`INTEGRATION_EXPECTED_ENDPOINT does not match the pinned ${INTEGRATION_BRANCH} identity in ${TRUST_FILE_NAME}.`);
  }

  // 5. Nothing inherited may steer the connection.
  for (const name of INHERITED_CONNECTION_VARIABLES) {
    if (isSet(env[name])) return refuse(`${name} is inherited from the shell; unset it.`);
  }

  // 6. Candidate URLs come from .env only, and must be exactly the pinned pooled and direct targets.
  if (input.envFile === null) return refuse(".env could not be read.");
  const candidates = [
    { name: "DATABASE_URL", host: target.pooledHost },
    { name: "DATABASE_URL_UNPOOLED", host: target.directHost },
  ] as const;
  for (const { name, host } of candidates) {
    const fromFile = input.envFile[name];
    if (!fromFile) return refuse(`${name} is missing from .env.`);
    const inherited = env[name];
    if (inherited !== undefined && inherited !== fromFile) return refuse(`${name} is inherited from the shell and differs from .env.`);
    const problem = checkCandidateUrl(name, fromFile, { host, database: target.database });
    if (problem) return refuse(problem);
  }

  return {
    ok: true,
    target,
    databaseUrl: input.envFile.DATABASE_URL,
    // The adapter (PrismaNeon with a connection string) talks to the pooled host. Only the two pinned hosts are allowed.
    allowedFetchHosts: [target.pooledHost, target.directHost],
  };
}

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

/**
 * A fetch that only reaches the given hosts over https, and throws for
 * everything else. It filters `fetch` in this process and nothing more: other
 * transports (the adapter's WebSocket, raw sockets, child processes) do not
 * pass through it, so it is not a network firewall.
 */
export function createRestrictedFetch(allowedHosts: readonly string[], realFetch: typeof fetch): typeof fetch {
  const allowed = new Set(allowedHosts);
  return ((input: FetchInput, init?: FetchInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      throw new Error("[integration guard] blocked fetch to a malformed URL.");
    }
    if (url.protocol !== "https:" || !allowed.has(url.hostname)) {
      throw new Error(`[integration guard] blocked fetch to a host that is not a pinned ${INTEGRATION_BRANCH} host (${url.hostname}).`);
    }
    return realFetch(input, init);
  }) as typeof fetch;
}
