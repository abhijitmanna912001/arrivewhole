import { describe, expect, it } from "vitest";
import {
  DEMO_PRICES,
  checkAgreementMatchesDemoPricing,
  checkMeter,
  checkPrice,
  checkProduct,
  type MeterSnapshot,
  type PriceSnapshot,
  type ProductSnapshot,
} from "@/modules/billing/demo-pricing";

describe("DEMO_PRICES", () => {
  it("uses the agreed fixed sandbox rates", () => {
    expect(DEMO_PRICES.FULL.unitAmountCents).toBe(400);
    expect(DEMO_PRICES.REDUCED.unitAmountCents).toBe(250);
  });

  it("prefixes every Stripe name with arrivewhole", () => {
    for (const spec of Object.values(DEMO_PRICES)) {
      expect(spec.meterEventName.startsWith("arrivewhole_")).toBe(true);
      expect(spec.meterDisplayName.startsWith("arrivewhole-")).toBe(true);
      expect(spec.productName.startsWith("arrivewhole-")).toBe(true);
      expect(spec.priceNickname.startsWith("arrivewhole-")).toBe(true);
      expect(spec.lookupKey.startsWith("arrivewhole_")).toBe(true);
    }
  });

  it("has no billable entry for REVIEW", () => {
    expect(Object.keys(DEMO_PRICES).sort()).toEqual(["FULL", "REDUCED"]);
  });
});

describe("checkAgreementMatchesDemoPricing", () => {
  it("accepts USD at 400 and 250 cents", () => {
    expect(
      checkAgreementMatchesDemoPricing({ currency: "USD", fullRateCents: 400, reducedRateCents: 250 }),
    ).toEqual({ ok: true });
  });

  it("fails closed on a different full rate", () => {
    const check = checkAgreementMatchesDemoPricing({ currency: "USD", fullRateCents: 450, reducedRateCents: 250 });
    expect(check.ok).toBe(false);
  });

  it("fails closed on a different reduced rate", () => {
    const check = checkAgreementMatchesDemoPricing({ currency: "USD", fullRateCents: 400, reducedRateCents: 200 });
    expect(check.ok).toBe(false);
  });

  it("fails closed on another currency, including lowercase usd", () => {
    expect(checkAgreementMatchesDemoPricing({ currency: "INR", fullRateCents: 400, reducedRateCents: 250 }).ok).toBe(false);
    expect(checkAgreementMatchesDemoPricing({ currency: "usd", fullRateCents: 400, reducedRateCents: 250 }).ok).toBe(false);
  });

  it("fails closed on null draft terms and lists every problem", () => {
    const check = checkAgreementMatchesDemoPricing({ currency: null, fullRateCents: null, reducedRateCents: null });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.problems).toHaveLength(3);
  });
});

const goodMeter: MeterSnapshot = {
  id: "mtr_1",
  status: "active",
  event_name: "arrivewhole_full_carton",
  display_name: "arrivewhole-full-cartons",
  default_aggregation: { formula: "sum" },
  customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" },
  value_settings: { event_payload_key: "value" },
};

describe("checkMeter", () => {
  it("accepts our active sum meter", () => {
    expect(checkMeter(DEMO_PRICES.FULL, goodMeter)).toEqual([]);
  });

  it("rejects an inactive meter, a count meter and a foreign display name", () => {
    expect(checkMeter(DEMO_PRICES.FULL, { ...goodMeter, status: "inactive" })).toHaveLength(1);
    expect(checkMeter(DEMO_PRICES.FULL, { ...goodMeter, default_aggregation: { formula: "count" } })).toHaveLength(1);
    expect(checkMeter(DEMO_PRICES.FULL, { ...goodMeter, display_name: "someone-else" })).toHaveLength(1);
  });
});

const goodProduct: ProductSnapshot = {
  id: "arrivewhole_carton_full",
  name: "arrivewhole-carton-full",
  active: true,
  metadata: { app: "arrivewhole" },
};

describe("checkProduct", () => {
  it("accepts our product", () => {
    expect(checkProduct(DEMO_PRICES.FULL, goodProduct)).toEqual([]);
  });

  it("refuses a product without our metadata", () => {
    expect(checkProduct(DEMO_PRICES.FULL, { ...goodProduct, metadata: {} })).toHaveLength(1);
  });
});

const goodPrice: PriceSnapshot = {
  id: "price_1",
  active: true,
  currency: "usd",
  unit_amount: 400,
  type: "recurring",
  billing_scheme: "per_unit",
  lookup_key: "arrivewhole_carton_full_usd_400_v1",
  metadata: { app: "arrivewhole" },
  product: "arrivewhole_carton_full",
  recurring: { interval: "month", interval_count: 1, usage_type: "metered", meter: "mtr_1" },
};
const expected = { meterId: "mtr_1", productId: "arrivewhole_carton_full" };

describe("checkPrice", () => {
  it("accepts the matching metered price", () => {
    expect(checkPrice(DEMO_PRICES.FULL, goodPrice, expected)).toEqual([]);
  });

  it("accepts an expanded product object", () => {
    expect(checkPrice(DEMO_PRICES.FULL, { ...goodPrice, product: { id: "arrivewhole_carton_full" } }, expected)).toEqual([]);
  });

  it("fails closed when the live amount differs", () => {
    expect(checkPrice(DEMO_PRICES.FULL, { ...goodPrice, unit_amount: 450 }, expected).length).toBeGreaterThan(0);
  });

  it("fails closed on wrong currency, licensed usage or another meter", () => {
    expect(checkPrice(DEMO_PRICES.FULL, { ...goodPrice, currency: "eur" }, expected)).toHaveLength(1);
    expect(
      checkPrice(DEMO_PRICES.FULL, { ...goodPrice, recurring: { ...goodPrice.recurring!, usage_type: "licensed" } }, expected),
    ).toHaveLength(1);
    expect(
      checkPrice(DEMO_PRICES.FULL, { ...goodPrice, recurring: { ...goodPrice.recurring!, meter: "mtr_other" } }, expected),
    ).toHaveLength(1);
  });

  it("refuses a price that is not ours or is inactive", () => {
    expect(checkPrice(DEMO_PRICES.FULL, { ...goodPrice, metadata: {} }, expected)).toHaveLength(1);
    expect(checkPrice(DEMO_PRICES.FULL, { ...goodPrice, active: false }, expected)).toHaveLength(1);
  });
});
