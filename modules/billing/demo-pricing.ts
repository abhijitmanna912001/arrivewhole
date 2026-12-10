// Fixed sandbox demo pricing (FR7) and the checks that fail closed when an
// agreement or a live Stripe object does not match it. Pure: no SDK, no I/O.
//
// MVP decision (agreed with the agreements/evidence owner): one fixed USD
// price per billable category. FULL = 400 cents, REDUCED = 250 cents per
// carton. REVIEW cartons are never billed. An approved agreement with any
// other currency or rate is refused, not re-priced. Creating prices per
// contract is a possible later enhancement, not part of the MVP.

export type BillableKind = "FULL" | "REDUCED";

export type DemoPriceSpec = {
  kind: BillableKind;
  unitAmountCents: number;
  /** Stripe meter event_name. Meters are account-wide, so it is prefixed. */
  meterEventName: string;
  meterDisplayName: string;
  /** Custom product id, so setup can look the product up instead of re-creating it. */
  productId: string;
  productName: string;
  lookupKey: string;
  priceNickname: string;
};

/** Stripe currency codes are lowercase; agreements store ISO uppercase. */
export const STRIPE_CURRENCY = "usd";
export const AGREEMENT_CURRENCY = "USD";

/** Metadata on every Stripe object we create, so we only ever touch our own. */
export const ARRIVEWHOLE_METADATA = { app: "arrivewhole" } as const;

export const DEMO_PRICES: Readonly<Record<BillableKind, DemoPriceSpec>> = {
  FULL: {
    kind: "FULL",
    unitAmountCents: 400,
    meterEventName: "arrivewhole_full_carton",
    meterDisplayName: "arrivewhole-full-cartons",
    productId: "arrivewhole_carton_full",
    productName: "arrivewhole-carton-full",
    lookupKey: "arrivewhole_carton_full_usd_400_v1",
    priceNickname: "arrivewhole-full-carton-usd-4.00",
  },
  REDUCED: {
    kind: "REDUCED",
    unitAmountCents: 250,
    meterEventName: "arrivewhole_reduced_carton",
    meterDisplayName: "arrivewhole-reduced-cartons",
    productId: "arrivewhole_carton_reduced",
    productName: "arrivewhole-carton-reduced",
    lookupKey: "arrivewhole_carton_reduced_usd_250_v1",
    priceNickname: "arrivewhole-reduced-carton-usd-2.50",
  },
};

export const BILLABLE_KINDS: readonly BillableKind[] = ["FULL", "REDUCED"];

export type PricingCheck = { ok: true } | { ok: false; problems: string[] };

function result(problems: string[]): PricingCheck {
  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

/**
 * The approved agreement must match the fixed sandbox prices exactly.
 * Null terms (a draft agreement) also fail closed.
 */
export function checkAgreementMatchesDemoPricing(agreement: {
  currency: string | null;
  fullRateCents: number | null;
  reducedRateCents: number | null;
}): PricingCheck {
  const problems: string[] = [];
  if (agreement.currency !== AGREEMENT_CURRENCY) {
    problems.push(
      `Agreement currency is ${agreement.currency ?? "not set"}; billing supports ${AGREEMENT_CURRENCY} only.`,
    );
  }
  if (agreement.fullRateCents !== DEMO_PRICES.FULL.unitAmountCents) {
    problems.push(
      `Agreement full rate is ${agreement.fullRateCents ?? "not set"} cents; the sandbox price is ${DEMO_PRICES.FULL.unitAmountCents} cents.`,
    );
  }
  if (agreement.reducedRateCents !== DEMO_PRICES.REDUCED.unitAmountCents) {
    problems.push(
      `Agreement reduced rate is ${agreement.reducedRateCents ?? "not set"} cents; the sandbox price is ${DEMO_PRICES.REDUCED.unitAmountCents} cents.`,
    );
  }
  return result(problems);
}

// Structural snapshots of the Stripe objects, so this file needs no SDK types.

export type MeterSnapshot = {
  id: string;
  status: string;
  event_name: string;
  display_name: string;
  default_aggregation: { formula: string };
  customer_mapping: { type: string; event_payload_key: string };
  value_settings: { event_payload_key: string };
};

export function checkMeter(spec: DemoPriceSpec, meter: MeterSnapshot): string[] {
  const problems: string[] = [];
  const label = `Meter ${meter.id} (${spec.meterEventName})`;
  if (meter.event_name !== spec.meterEventName) problems.push(`${label}: event_name is ${meter.event_name}.`);
  if (meter.display_name !== spec.meterDisplayName) {
    problems.push(`${label}: display_name is "${meter.display_name}", expected "${spec.meterDisplayName}". It may not be ours.`);
  }
  if (meter.status !== "active") problems.push(`${label}: status is ${meter.status}, expected active.`);
  if (meter.default_aggregation.formula !== "sum") {
    problems.push(`${label}: aggregation is ${meter.default_aggregation.formula}, expected sum.`);
  }
  if (meter.customer_mapping.type !== "by_id" || meter.customer_mapping.event_payload_key !== "stripe_customer_id") {
    problems.push(`${label}: customer mapping is not by_id on stripe_customer_id.`);
  }
  if (meter.value_settings.event_payload_key !== "value") {
    problems.push(`${label}: value key is ${meter.value_settings.event_payload_key}, expected value.`);
  }
  return problems;
}

export type ProductSnapshot = {
  id: string;
  name: string;
  active: boolean;
  metadata: Record<string, string>;
};

export function checkProduct(spec: DemoPriceSpec, product: ProductSnapshot): string[] {
  const problems: string[] = [];
  const label = `Product ${product.id}`;
  if (product.metadata.app !== ARRIVEWHOLE_METADATA.app) {
    problems.push(`${label}: metadata.app is not "${ARRIVEWHOLE_METADATA.app}". Not ours; not touching it.`);
  }
  if (product.name !== spec.productName) problems.push(`${label}: name is "${product.name}", expected "${spec.productName}".`);
  if (!product.active) problems.push(`${label}: product is inactive.`);
  return problems;
}

export type PriceSnapshot = {
  id: string;
  active: boolean;
  currency: string;
  unit_amount: number | null;
  type: string;
  billing_scheme: string;
  lookup_key: string | null;
  metadata: Record<string, string>;
  product: string | { id: string };
  recurring: {
    interval: string;
    interval_count: number;
    usage_type: string;
    meter: string | null;
  } | null;
};

export function checkPrice(
  spec: DemoPriceSpec,
  price: PriceSnapshot,
  expected: { meterId: string; productId: string },
): string[] {
  const problems: string[] = [];
  const label = `Price ${price.id} (${spec.lookupKey})`;
  const productId = typeof price.product === "string" ? price.product : price.product.id;
  if (price.metadata.app !== ARRIVEWHOLE_METADATA.app) {
    problems.push(`${label}: metadata.app is not "${ARRIVEWHOLE_METADATA.app}". Not ours; not using it.`);
  }
  if (price.lookup_key !== spec.lookupKey) problems.push(`${label}: lookup_key is ${price.lookup_key}.`);
  if (!price.active) problems.push(`${label}: price is inactive.`);
  if (price.currency !== STRIPE_CURRENCY) problems.push(`${label}: currency is ${price.currency}, expected ${STRIPE_CURRENCY}.`);
  if (price.unit_amount !== spec.unitAmountCents) {
    problems.push(`${label}: unit_amount is ${price.unit_amount}, expected ${spec.unitAmountCents}.`);
  }
  if (price.type !== "recurring" || price.billing_scheme !== "per_unit") {
    problems.push(`${label}: expected a recurring per_unit price.`);
  }
  if (productId !== expected.productId) problems.push(`${label}: product is ${productId}, expected ${expected.productId}.`);
  if (!price.recurring) {
    problems.push(`${label}: no recurring settings.`);
  } else {
    if (price.recurring.usage_type !== "metered") problems.push(`${label}: usage_type is ${price.recurring.usage_type}.`);
    if (price.recurring.meter !== expected.meterId) {
      problems.push(`${label}: meter is ${price.recurring.meter}, expected ${expected.meterId}.`);
    }
    if (price.recurring.interval !== "month" || price.recurring.interval_count !== 1) {
      problems.push(`${label}: billing interval is not one month.`);
    }
  }
  return problems;
}
