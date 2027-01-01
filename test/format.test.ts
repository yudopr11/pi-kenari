import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { renderModel } from "../src/catalog.ts";
import {
  couponPercentLeft,
  formatModelTable,
  formatPercent,
  formatRp,
  formatRpWhole,
  formatStatus,
  formatUsdPerMillion,
  maskKey,
  microIdrToRp,
  modelCostSummary,
  thinkingSummary,
  windowPercentLeft,
} from "../src/format.ts";
import type { StatusInput } from "../src/format.ts";
import type { Balance, KenariModelSpec, PiModel, Quota } from "../src/types.ts";

function model(overrides: Partial<PiModel> = {}): PiModel {
  return {
    id: "deepseek-v4-1-flash-1214",
    name: "DeepSeek V4.1 Flash",
    api: "openai-completions",
    provider: "kenari",
    baseUrl: "https://kenari.id/v1",
    reasoning: true,
    thinkingLevelMap: { off: "none", minimal: null, medium: null, xhigh: "xhigh", max: "max" },
    input: ["text", "image"],
    cost: { input: 0.5, output: 2, cacheRead: 0.1, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 32768,
    ...overrides,
  };
}

describe("money formatting", () => {
  test("microIdrToRp truncates toward zero", () => {
    assert.equal(microIdrToRp(1_999_999), 1);
    assert.equal(microIdrToRp(-1_500_000), -1);
    assert.equal(microIdrToRp(0), 0);
  });

  test("formatRpWhole groups thousands with dots", () => {
    assert.equal(formatRpWhole(1250000), "Rp 1.250.000");
    assert.equal(formatRpWhole(-500), "-Rp 500");
    assert.equal(formatRp(2_500_000_000), "Rp 2.500");
  });

  test("formatUsdPerMillion trims zeros", () => {
    assert.equal(formatUsdPerMillion(0), "free");
    assert.equal(formatUsdPerMillion(0.5), "$0.5");
    assert.equal(formatUsdPerMillion(1.25), "$1.25");
    assert.equal(formatUsdPerMillion(2), "$2.00".replace(/\.?0+$/, ""));
    assert.equal(formatUsdPerMillion(12.5), "$12.50".replace(/\.?0+$/, ""));
  });
});

describe("model summaries", () => {
  test("modelCostSummary handles free, paid and tiers", () => {
    assert.equal(modelCostSummary(model({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })), "free");
    assert.equal(
      modelCostSummary(model()),
      "in $0.5 / out $2 / cache $0.1 per 1M",
    );
    assert.equal(
      modelCostSummary(model({ cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, tiers: [{ inputTokensAbove: 200000, input: 2, output: 4, cacheRead: 0, cacheWrite: 0 }] } })),
      "in $1 / out $2 / 1 tier(s) per 1M",
    );
  });

  test("maskKey hides short keys and shows 6+4 for long ones", () => {
    assert.equal(maskKey("short"), "…");
    assert.equal(maskKey("123456789012"), "…");
    assert.equal(maskKey("kenari_abcdefghijklmnop"), "kenari…mnop");
  });

  test("thinkingSummary lists available levels", () => {
    assert.equal(thinkingSummary(model()), "thinking: off, low, high, xhigh, max");
    assert.equal(thinkingSummary(model({ reasoning: false })), "no reasoning");
    assert.equal(
      thinkingSummary(model({ reasoning: true, thinkingLevelMap: undefined })),
      "thinking: off, minimal, low, medium, high",
    );
  });
});

describe("formatStatus", () => {
  const base: StatusInput = {
    origin: "https://kenari.id",
    keyMasked: "kenari…mnop",
    keySource: "secrets.json",
    preset: "all",
    modelCount: 78,
    snapshotAgeDays: 2,
    snapshotSource: "live",
    idrPerUsd: 18500,
    fxSource: "open.er-api.com",
    balance: null,
    quota: null,
    warnings: [],
    errors: [],
  };

  test("renders gateway, key, fx and models lines", () => {
    const lines = formatStatus(base);
    assert.deepEqual(lines, [
      "Kenari",
      "  gateway: https://kenari.id",
      "  key: kenari…mnop (secrets.json)",
      "  fx: 1 USD = Rp 18,500 (open.er-api.com)",
      '  models: 78 rendered · preset "all" · snapshot live, 2 day(s) old',
    ]);
  });

  test("renders balance, plan windows, coupon, errors and warnings", () => {
    const balance: Balance = { balance_micro_idr: 25_000_000, reserved_micro_idr: 5_000_000, available_micro_idr: 20_000_000 };
    const quota: Quota = {
      plan: {
        name: "Pro",
        windows: {
          five_hour: { used_rp: 10000, remaining_rp: 40000, resets_at: "2027-01-02T00:00:00Z", budget_rp: 50000 },
          week: { used_rp: 500, remaining_rp: 500, resets_at: "" },
        },
      },
      coupon: { name: "Promo", used_rp: 1000, remaining_rp: 9000, expires_at: "2027-02-01", scope_models: ["a", "b"] },
    };
    const lines = formatStatus({ ...base, balance, quota, errors: ["balance: boom"], warnings: ["stale snapshot"] });
    assert.ok(lines.includes("  balance: Rp 20 available · Rp 25 balance · Rp 5 reserved"));
    assert.ok(lines.includes("  plan: Pro"));
    assert.ok(lines.includes("  5h: Rp 40.000 left / Rp 50.000 (80% left) · Rp 10.000 used · resets 2027-01-02T00:00:00Z"));
    assert.ok(lines.includes("  week: Rp 500 left (50% left) · Rp 500 used"));
    assert.ok(lines.includes("  coupon Promo: Rp 9.000 left (90% left) · Rp 1.000 used · a, b · expires 2027-02-01"));
    assert.ok(lines.includes("  ! balance: boom"));
    assert.ok(lines.includes("  warning: stale snapshot"));
  });

  test("quota percentages left prefer used_frac, then budget, then used+remaining", () => {
    assert.equal(windowPercentLeft({ used_rp: 10_000, remaining_rp: 40_000, resets_at: "", budget_rp: 50_000, used_frac: 0.2 }), 80);
    assert.equal(windowPercentLeft({ used_rp: 5, remaining_rp: 95, resets_at: "", budget_rp: 100 }), 95);
    assert.equal(windowPercentLeft({ used_rp: 1, remaining_rp: 3, resets_at: "" }), 75);
    assert.equal(windowPercentLeft({ used_rp: 0, remaining_rp: 0, resets_at: "" }), null);
    assert.equal(windowPercentLeft({ used_rp: 0, remaining_rp: 10, resets_at: "", used_frac: 1 }), 0);
    assert.equal(couponPercentLeft({ name: "c", used_rp: 1000, remaining_rp: 9000, expires_at: "" }), 90);
    assert.equal(couponPercentLeft({ name: "c", used_rp: 0, remaining_rp: 0, expires_at: "" }), null);
    assert.equal(couponPercentLeft({ name: "c", used_rp: 100, expires_at: "" }), null);
  });

  test("formatPercent trims whole values and rounds to one decimal", () => {
    assert.equal(formatPercent(80), "80%");
    assert.equal(formatPercent(66.666), "66.7%");
    assert.equal(formatPercent(0.04), "0%");
  });

  test("no key, no fx, unknown snapshot age", () => {
    const lines = formatStatus({
      ...base,
      keyMasked: null,
      keySource: null,
      idrPerUsd: null,
      fxSource: null,
      snapshotAgeDays: null,
      snapshotSource: "empty",
      modelCount: 0,
    });
    assert.ok(lines.includes("  key: not set"));
    assert.ok(lines.includes('  models: 0 rendered · preset "all" · snapshot empty'));
    assert.equal(lines.some((line) => line.includes("fx:")), false);
  });
});

describe("formatModelTable", () => {
  test("empty state", () => {
    assert.deepEqual(formatModelTable([], 1_800_000_000), ["No Kenari models match the current preset."]);
  });

  test("tags protocol, thinking, vision and sunset", () => {
    const spec = {
      subscriberOnly: true,
      sunsetAt: 1_700_000_000,
    } as KenariModelSpec;
    const rows = [
      { model: model({ id: "a", api: "openai-completions" }), spec },
      { model: model({ id: "b", api: "openai-responses", reasoning: false, input: ["text"], thinkingLevelMap: undefined }), spec: null },
      { model: model({ id: "c", api: "anthropic-messages", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, input: ["text"], thinkingLevelMap: undefined }), spec: null },
    ];
    const lines = formatModelTable(rows, 1_800_000_000);
    assert.equal(lines.length, 3);
    assert.match(lines[0] ?? "", /^  a +chat think vision subscriber sunset 2023-11-14 +131,072 ctx · in \$0\.5/);
    assert.match(lines[1] ?? "", /^  b +resp +131,072 ctx/);
    assert.match(lines[2] ?? "", /^  c +msg +131,072 ctx · free/);
  });

  test("long ids are truncated to 42 columns", () => {
    const longId = "x".repeat(60);
    const lines = formatModelTable([{ model: model({ id: longId }), spec: null }], 1_800_000_000);
    assert.ok(lines[0]?.startsWith(`  ${"x".repeat(41)}…  `));
  });
});

describe("rendered model formatting", () => {
  test("uses the rendered thinking map", () => {
    const spec: KenariModelSpec = {
      id: "m",
      name: "M",
      ownedBy: null,
      contextWindow: 128000,
      maxTokens: 16384,
      endpoints: ["chat"],
      toolCall: true,
      reasoning: { supported: true, efforts: ["none", "low", "high", "max"], toggle: false },
      protocols: ["openai-chat"],
      protocolsInferred: false,
      price: null,
      sunsetAt: null,
      subscriberOnly: false,
      takesImages: false,
    };
    const rendered = renderModel(spec, "openai-chat", { origin: "https://kenari.id", idrPerUsd: 18000 }).model;
    assert.equal(thinkingSummary(rendered), "thinking: off, low, high, max");
  });
});
