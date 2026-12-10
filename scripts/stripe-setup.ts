// Sandbox setup for the ArriveWhole billing gate: two SUM meters, two
// products and two fixed metered USD prices (FULL 400, REDUCED 250 cents).
//
//   node --env-file=.env scripts/stripe-setup.ts           check only (read-only API calls)
//   node --env-file=.env scripts/stripe-setup.ts --apply   create what is missing
//
// Idempotent and conservative, because the Stripe account is shared:
// - Looks every object up first: meters by event_name, products by their
//   fixed id, prices by lookup_key. Existing objects are reused.
// - Creates only what is missing, with a stable idempotency key each.
// - Never updates, deactivates, archives or deletes anything. If an existing
//   object with our name differs from the spec, it stops and reports.
// - Prints object ids only. Never prints keys or secrets.
import { resolve } from "node:path";
import * as stripe from "../lib/stripe.ts";
import { describeError } from "../lib/stripe-safety.ts";
import {
  ARRIVEWHOLE_METADATA,
  BILLABLE_KINDS,
  DEMO_PRICES,
  STRIPE_CURRENCY,
  checkMeter,
  checkPrice,
  checkProduct,
  type DemoPriceSpec,
} from "../modules/billing/demo-pricing.ts";
import { createGateStore } from "./gate/state.ts";

const STORE_DIR = resolve(import.meta.dirname, "..", ".stripe-gate");
const SETUP_METADATA = { ...ARRIVEWHOLE_METADATA, purpose: "sandbox-demo-pricing" };

type ItemStatus = "ok" | "missing" | "created" | "problem";
type Row = { kind: string; object: string; id: string | null; status: ItemStatus; detail?: string };

async function setupKind(
  spec: DemoPriceSpec,
  allMeters: stripe.StripeMeter[],
  apply: boolean,
  rows: Row[],
): Promise<boolean> {
  let healthy = true;

  // Meter: account-wide, found by event_name.
  const meters = allMeters.filter((meter) => meter.event_name === spec.meterEventName);
  let meterId: string | null = null;
  if (meters.length > 1) {
    rows.push({ kind: spec.kind, object: "meter", id: null, status: "problem", detail: `${meters.length} meters share event_name ${spec.meterEventName}` });
    return false;
  } else if (meters.length === 1) {
    const problems = checkMeter(spec, meters[0]);
    meterId = meters[0].id;
    rows.push({ kind: spec.kind, object: "meter", id: meterId, status: problems.length ? "problem" : "ok", detail: problems.join(" ") || undefined });
    if (problems.length) healthy = false;
  } else if (apply) {
    const meter = await stripe.createSumMeter(
      { displayName: spec.meterDisplayName, eventName: spec.meterEventName },
      { idempotencyKey: `arrivewhole-setup-meter-${spec.meterEventName}-v1` },
    );
    meterId = meter.id;
    rows.push({ kind: spec.kind, object: "meter", id: meterId, status: "created" });
  } else {
    rows.push({ kind: spec.kind, object: "meter", id: null, status: "missing" });
  }

  // Product: fixed custom id.
  const product = await stripe.retrieveProductOrNull(spec.productId);
  let productId: string | null = null;
  if (product) {
    const problems = checkProduct(spec, product);
    productId = product.id;
    rows.push({ kind: spec.kind, object: "product", id: productId, status: problems.length ? "problem" : "ok", detail: problems.join(" ") || undefined });
    if (problems.length) healthy = false;
  } else if (apply) {
    const created = await stripe.createProduct(
      { id: spec.productId, name: spec.productName, metadata: SETUP_METADATA },
      { idempotencyKey: `arrivewhole-setup-product-${spec.productId}-v1` },
    );
    productId = created.id;
    rows.push({ kind: spec.kind, object: "product", id: productId, status: "created" });
  } else {
    rows.push({ kind: spec.kind, object: "product", id: null, status: "missing" });
  }

  // Price: found by lookup_key.
  const prices = await stripe.listPricesByLookupKey(spec.lookupKey);
  if (prices.length > 1) {
    rows.push({ kind: spec.kind, object: "price", id: null, status: "problem", detail: `${prices.length} prices listed for ${spec.lookupKey}` });
    return false;
  } else if (prices.length === 1) {
    if (!meterId || !productId) {
      rows.push({ kind: spec.kind, object: "price", id: prices[0].id, status: "problem", detail: "price exists but its meter or product is missing" });
      return false;
    }
    const problems = checkPrice(spec, prices[0], { meterId, productId });
    rows.push({ kind: spec.kind, object: "price", id: prices[0].id, status: problems.length ? "problem" : "ok", detail: problems.join(" ") || undefined });
    if (problems.length) healthy = false;
  } else if (apply && healthy && meterId && productId) {
    const created = await stripe.createMeteredMonthlyPrice(
      {
        productId,
        meterId,
        unitAmountCents: spec.unitAmountCents,
        currency: STRIPE_CURRENCY,
        lookupKey: spec.lookupKey,
        nickname: spec.priceNickname,
        metadata: SETUP_METADATA,
      },
      { idempotencyKey: `arrivewhole-setup-price-${spec.lookupKey}` },
    );
    rows.push({ kind: spec.kind, object: "price", id: created.id, status: "created" });
  } else {
    rows.push({ kind: spec.kind, object: "price", id: null, status: apply ? "problem" : "missing", detail: apply ? "not created because an earlier object has a problem" : undefined });
    if (apply) healthy = false;
  }
  return healthy;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--apply");
  if (unknown.length > 0) throw new Error(`Unknown argument(s): ${unknown.join(" ")}. Use no arguments (check) or --apply.`);
  const apply = args.includes("--apply");

  const store = createGateStore(STORE_DIR);
  await store.withLock("setup", apply ? "stripe-setup --apply" : "stripe-setup check", async () => {
    console.log(`Stripe API version (pinned by the SDK): ${stripe.STRIPE_API_VERSION}`);
    console.log(apply ? "Mode: APPLY (creates only missing objects)" : "Mode: CHECK (read-only)");
    const allMeters = await stripe.listAllMeters();
    const rows: Row[] = [];
    let healthy = true;
    for (const kind of BILLABLE_KINDS) {
      healthy = (await setupKind(DEMO_PRICES[kind], allMeters, apply, rows)) && healthy;
    }
    for (const row of rows) {
      console.log(`${row.kind.padEnd(8)} ${row.object.padEnd(8)} ${row.status.padEnd(8)} ${row.id ?? "-"}${row.detail ? `  ${row.detail}` : ""}`);
    }
    const missing = rows.some((row) => row.status === "missing");
    if (!healthy) {
      console.log("Result: PROBLEM. Nothing existing was changed. Review the lines above.");
      process.exitCode = 1;
    } else if (missing) {
      console.log("Result: MISSING objects. Run again with --apply after approval to create them.");
      process.exitCode = 2;
    } else {
      console.log("Result: setup objects present and match the spec.");
    }
  });
}

main().catch((error: unknown) => {
  console.error(`stripe-setup failed: ${describeError(error)}`);
  process.exitCode = 1;
});
