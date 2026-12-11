// Safety guard for the PostgreSQL integration tests. Runs as a Vitest setup
// file, before any test module (and so before lib/db) is imported. It refuses
// to continue unless every check passes. It prints no credential, URL or host.
//
// 1. Explicit opt-in: ARRIVEWHOLE_INTEGRATION=garvit-dev.
// 2. Never a deployment or production: VERCEL, VERCEL_ENV and APP_DEPLOYED
//    unset, NODE_ENV not production.
// 3. Database URLs come from .env only. An inherited DATABASE_URL or
//    DATABASE_URL_UNPOOLED that differs from .env is refused. Both must use the
//    compute endpoint named in INTEGRATION_EXPECTED_ENDPOINT (supplied at run
//    time, never committed): DATABASE_URL through the pooler (the app client),
//    DATABASE_URL_UNPOOLED direct.
// 4. Stripe and OpenAI credentials are removed from this process, nothing else
//    from .env is loaded, and fetch to any host other than Neon throws. The
//    test file also replaces lib/stripe and lib/openai with modules that throw.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "dotenv";

function refuse(reason: string): never {
  throw new Error(`[integration guard] refused: ${reason}`);
}

if (process.env.ARRIVEWHOLE_INTEGRATION !== "garvit-dev") {
  refuse("set ARRIVEWHOLE_INTEGRATION=garvit-dev to run the PostgreSQL integration tests.");
}
for (const name of ["VERCEL", "VERCEL_ENV", "APP_DEPLOYED"]) {
  if (process.env[name]) refuse(`${name} is set; integration tests never run in a deployment.`);
}
if (process.env.NODE_ENV === "production") refuse("NODE_ENV is production.");

const expected = process.env.INTEGRATION_EXPECTED_ENDPOINT ?? "";
if (!/^ep-[a-z0-9-]+$/.test(expected)) refuse("INTEGRATION_EXPECTED_ENDPOINT must be the garvit-dev compute endpoint id.");

// No real Stripe or OpenAI credential may exist in this process.
for (const name of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "OPENAI_API_KEY"]) delete process.env[name];

const fileEnv = parse(readFileSync(resolve(process.cwd(), ".env")));
const urls: Record<"DATABASE_URL" | "DATABASE_URL_UNPOOLED", string> = { DATABASE_URL: "", DATABASE_URL_UNPOOLED: "" };
for (const name of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"] as const) {
  const fromFile = fileEnv[name];
  if (!fromFile) refuse(`${name} is missing from .env.`);
  const inherited = process.env[name];
  if (inherited !== undefined && inherited !== fromFile) refuse(`${name} is inherited from the shell and differs from .env.`);
  urls[name] = fromFile;
}

function endpoint(url: string): { id: string; pooler: boolean; database: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    refuse("a database URL is not a valid URL.");
  }
  const match = parsed.hostname.match(/^(ep-[a-z0-9-]+?)(-pooler)?\.[a-z0-9.-]+\.neon\.tech$/);
  if (!match) refuse("a database URL is not a Neon endpoint host.");
  return { id: match[1], pooler: Boolean(match[2]), database: parsed.pathname.slice(1) };
}

const pooled = endpoint(urls.DATABASE_URL);
const direct = endpoint(urls.DATABASE_URL_UNPOOLED);
if (pooled.id !== expected || direct.id !== expected) refuse("a database URL does not use the expected garvit-dev endpoint.");
if (!pooled.pooler) refuse("DATABASE_URL must be the pooled endpoint.");
if (direct.pooler) refuse("DATABASE_URL_UNPOOLED must be the direct endpoint.");
if (pooled.database !== direct.database) refuse("the two URLs name different databases.");

// lib/db reads only DATABASE_URL (pooled). Nothing else from .env is loaded.
process.env.DATABASE_URL = urls.DATABASE_URL;

// External HTTP is blocked: only the Neon endpoint may be reached.
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const host = new URL(href).hostname;
  if (!host.endsWith(".neon.tech")) throw new Error(`[integration guard] blocked fetch to a non-Neon host (${host}).`);
  return realFetch(input, init);
}) as typeof fetch;

console.info("[integration guard] passed: opt-in set, not a deployment, both URLs on the expected endpoint (pooled + direct), Stripe/OpenAI credentials removed, external fetch blocked.");
