// Safety guard for the PostgreSQL integration tests. Runs as a Vitest setup
// file, before any test module (and so before lib/db) is imported. It refuses
// to continue unless every rule in integration/guard-rules.ts passes. It prints
// no credential, URL, host or endpoint id.
//
// This file only gathers inputs and applies the decision; the rules are pure
// and unit-tested offline (integration/guard-rules.unit.test.ts).
//
// 1. Explicit opt-in: ARRIVEWHOLE_INTEGRATION=garvit-dev.
// 2. Never a deployment or production: VERCEL, VERCEL_ENV and APP_DEPLOYED
//    unset, NODE_ENV not production.
// 3. The garvit-dev identity is pinned in the local trust file
//    (.integration-trust.json, git-ignored), which a person writes from the
//    Neon Dashboard. This file only ever reads it.
// 4. INTEGRATION_EXPECTED_ENDPOINT (run time) and both database URLs (.env)
//    must match the pin exactly: pooled host for DATABASE_URL, direct host for
//    DATABASE_URL_UNPOOLED, the pinned database, allowed parameters only.
// 5. Stripe and OpenAI credentials are removed from this process, nothing else
//    from .env is loaded, and fetch to any host other than the two pinned
//    hosts throws. The test file also replaces lib/stripe and lib/openai with
//    modules that throw.
//
// Limits: the pin rests on manual Dashboard verification, not on a live check
// with Neon, and the fetch filter is not a network firewall.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "dotenv";
import { createRestrictedFetch, evaluateIntegrationGuard, TRUST_FILE_NAME, type TrustFile } from "./guard-rules.ts";

function readEnvFile(): Record<string, string> | null {
  try {
    return parse(readFileSync(resolve(process.cwd(), ".env")));
  } catch {
    return null;
  }
}

function readTrustFile(): TrustFile {
  let text: string;
  try {
    text = readFileSync(resolve(process.cwd(), TRUST_FILE_NAME), "utf8");
  } catch {
    return { state: "missing" };
  }
  try {
    return { state: "present", value: JSON.parse(text) };
  } catch {
    return { state: "unreadable" };
  }
}

const decision = evaluateIntegrationGuard({ env: process.env, envFile: readEnvFile(), trustFile: readTrustFile() });
if (!decision.ok) throw new Error(`[integration guard] refused: ${decision.reason}`);

// No real Stripe or OpenAI credential may exist in this process.
for (const name of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "OPENAI_API_KEY"]) delete process.env[name];

// lib/db reads only DATABASE_URL (pooled). Nothing else from .env is loaded.
process.env.DATABASE_URL = decision.databaseUrl;

globalThis.fetch = createRestrictedFetch(decision.allowedFetchHosts, globalThis.fetch);

console.info(
  `[integration guard] passed: opt-in set, not a deployment, both URLs match the pinned garvit-dev identity (verified in the Neon Dashboard on ${decision.target.verifiedOn}), Stripe/OpenAI credentials removed, fetch limited to the pinned hosts.`,
);
