import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { digestAggregatedUsageV1, estimateUsageWithTariffV1 } from "../dist/usage-pricing.js";

const uuid = (tail) => "00000000-0000-4000-8000-" + String(tail).padStart(12, "0");
const routeDigest = "b".repeat(64);
const measuredAtUtc = "2026-06-01T00:00:00.000Z";
const sourceRate = uuid(10);
const sourceRules = uuid(11);

function createPricingFixture({ usage = [{ canonicalCategory: "input_tokens", unit: "token", scope: "request_input", amount: "3" }],
  canonicalCategory = "input_tokens", unit = "token", scope = "request_input", usageUnit = "input_token", sku = "input.standard",
  rateOverrides = {}, chargeRuleOverrides = {}, tariffOverrides = {} } = {}) {
  const usageDigest = digestAggregatedUsageV1(usage);
  const chargeRulesBody = {
    schemaVersion: 1,
    tariffId: uuid(3),
    rules: [{
      canonicalCategory,
      scope,
      unit,
      treatment: {
        kind: "independently_charged",
        usageUnit,
        sku,
        roundingBoundary: "per_dispatch_line",
      },
      evidenceObservationIds: [sourceRules],
      ...chargeRuleOverrides,
    }],
  };
  const chargeRules = { ...chargeRulesBody, digest: digestJson(chargeRulesBody) };
  const tariffBody = {
    schemaVersion: 1,
    id: uuid(3),
    deploymentRevisionId: uuid(4),
    billingRouteDigest: routeDigest,
    regionScope: "region.us.east",
    sku: "model.standard",
    accountCohort: null,
    state: "active",
    certainty: "bounded",
    rates: [{
      sku,
      usageUnit,
      currency: "USD",
      lowerMicrosNumerator: "3",
      upperMicrosNumerator: "4",
      unitDenominator: "2",
      evidenceObservationId: sourceRate,
      ...rateOverrides,
    }],
    effectiveTime: { precision: "instant", fromUtc: "2026-05-01T00:00:00.000Z", toUtc: "2026-07-01T00:00:00.000Z" },
    observedAtUtc: "2026-05-01T00:00:00.000Z",
    validUntilUtc: "2026-07-01T00:00:00.000Z",
    sourceObservationIds: [sourceRate, sourceRules].sort(),
    chargeRulesDigest: chargeRules.digest,
    ...tariffOverrides,
  };
  const tariff = { ...tariffBody, digest: digestJson(tariffBody) };
  return {
    tariff,
    chargeRules,
    expectedTariffId: tariff.id,
    expectedDeploymentRevisionId: tariff.deploymentRevisionId,
    expectedBillingRouteDigest: routeDigest,
    measuredAtUtc,
    maxTariffAgeMs: 62 * 24 * 60 * 60 * 1000,
    expectedUsageDigest: usageDigest,
    usage,
  };
}

test("prices fractional USD-micros with conservative per-line floor and ceiling bounds", () => {
  const result = estimateUsageWithTariffV1(createPricingFixture());
  assert.deepEqual({ ok: result.ok, lowerMicros: result.lowerMicros, upperMicros: result.upperMicros }, {
    ok: true,
    lowerMicros: "4",
    upperMicros: "6",
  });
  assert.equal(result.components[0].quantity, "3");
  assert.equal(result.components[0].lowerMicros, "4");
  assert.equal(result.components[0].upperMicros, "6");
  assert.equal(result.status, "bounded_estimate");
});

test("converts metered milliseconds to tariff seconds using conservative integer bounds", () => {
  const usage = [{ canonicalCategory: "audio_milliseconds", unit: "audio_millisecond", scope: "request_audio", amount: "1001" }];
  const fixture = createPricingFixture({
    usage,
    canonicalCategory: "audio_milliseconds",
    unit: "audio_millisecond",
    scope: "request_audio",
    usageUnit: "audio_second",
    sku: "audio.second",
    rateOverrides: { lowerMicrosNumerator: "3", upperMicrosNumerator: "4", unitDenominator: "1" },
  });
  const result = estimateUsageWithTariffV1(fixture);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.components[0].usageUnit, "audio_second");
  assert.equal(result.lowerMicros, "3");
  assert.equal(result.upperMicros, "5");
});

test("deduplicates categories only by exact key, canonicalizes usage ordering, and rejects duplicate keys", () => {
  const usage = [
    { canonicalCategory: "output_tokens", unit: "token", scope: "request_output", amount: "4" },
    { canonicalCategory: "input_tokens", unit: "token", scope: "request_input", amount: "7" },
  ];
  assert.equal(digestAggregatedUsageV1(usage), digestAggregatedUsageV1([...usage].reverse()));
  assert.equal(digestAggregatedUsageV1([usage[0], usage[0]]), null);
  const staleDigest = createPricingFixture();
  staleDigest.expectedUsageDigest = "f".repeat(64);
  assert.deepEqual(estimateUsageWithTariffV1(staleDigest), { ok: false, reason: "USAGE_INVALID" });
});

test("prices included categories once and reports their explicit parent", () => {
  const fixture = createPricingFixture({
    usage: [
      { canonicalCategory: "input_tokens", unit: "token", scope: "request_input", amount: "10" },
      { canonicalCategory: "reasoning_tokens", unit: "token", scope: "request_input", amount: "4" },
    ],
  });
  const parent = fixture.chargeRules.rules[0];
  const child = {
    canonicalCategory: "reasoning_tokens",
    scope: "request_input",
    unit: "token",
    treatment: { kind: "included_in", category: "input_tokens", unit: "token", scope: "request_input" },
    evidenceObservationIds: [sourceRules],
  };
  fixture.chargeRules.rules = [parent, child];
  const { digest: _oldRulesDigest, ...rulesBody } = fixture.chargeRules;
  fixture.chargeRules.digest = digestJson(rulesBody);
  fixture.tariff.chargeRulesDigest = fixture.chargeRules.digest;
  const { digest: _oldTariffDigest, ...tariffBody } = fixture.tariff;
  fixture.tariff.digest = digestJson(tariffBody);
  const result = estimateUsageWithTariffV1(fixture);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.lowerMicros, "15");
  assert.equal(result.upperMicros, "20");
  assert.deepEqual(result.components.map((component) => [component.treatment, component.includedInCategory, component.lowerMicros, component.upperMicros]), [
    ["independently_charged", null, "15", "20"],
    ["included_in", "input_tokens", "0", "0"],
  ]);
});

test("fails closed on stale, unknown-time, wrong-currency, and unpinned tariff inputs", () => {
  const stale = createPricingFixture();
  stale.maxTariffAgeMs = 1;
  assert.deepEqual(estimateUsageWithTariffV1(stale), { ok: false, reason: "TARIFF_NOT_CURRENT" });

  const unknownTime = createPricingFixture();
  unknownTime.tariff.effectiveTime = { precision: "unknown", sourceText: "unknown" };
  const { digest: _digest, ...unknownBody } = unknownTime.tariff;
  unknownTime.tariff.digest = digestJson(unknownBody);
  assert.deepEqual(estimateUsageWithTariffV1(unknownTime), { ok: false, reason: "TARIFF_TIME_UNKNOWN" });

  const wrongCurrency = createPricingFixture({ rateOverrides: { currency: "EUR" } });
  assert.deepEqual(estimateUsageWithTariffV1(wrongCurrency), { ok: false, reason: "CURRENCY_UNSUPPORTED" });

  const wrongRoute = createPricingFixture();
  wrongRoute.expectedBillingRouteDigest = "c".repeat(64);
  assert.deepEqual(estimateUsageWithTariffV1(wrongRoute), { ok: false, reason: "TARIFF_PIN_MISMATCH" });
});
