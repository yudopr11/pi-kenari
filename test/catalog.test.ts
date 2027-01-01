import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  SUNSET_GRACE_SECONDS,
  availableThinkingLevels,
  canTurnOff,
  compatFor,
  costFor,
  isCatalogModelId,
  isValidModelId,
  parseCatalog,
  parsePreset,
  pickProtocol,
  reasonsOf,
  renderCatalog,
  renderModel,
  renderSpecs,
  sanitizeDisplayName,
  selectByPreset,
  thinkingLevelMap,
  thinkingSuffixWarning,
  usdFromMicroIdr,
} from "../src/catalog.ts";
import type { KenariModelSpec, PiModel } from "../src/types.ts";

function wire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "test-model",
    name: "Test Model",
    owned_by: "test",
    context_length: 200000,
    max_output_tokens: 32000,
    endpoints: ["chat"],
    tool_call: true,
    reasoning: true,
    reasoning_options: ["none", "low", "high", "xhigh", "max"],
    reasoning_toggle: false,
    protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    modalities: { input: ["text", "image"], output: ["text"] },
    pricing: {
      currency: "IDR",
      free: false,
      input: 1_000_000_000,
      output: 4_000_000_000,
      cache_read: 250_000_000,
      cache_write: 1_250_000_000,
      tiers: [],
      unit: "micro_idr_per_1m_tokens",
    },
    ...overrides,
  };
}

function body(...entries: unknown[]): Record<string, unknown> {
  return { object: "list", data: entries };
}

function spec(overrides: Partial<Record<string, unknown>> = {}): KenariModelSpec {
  const parsed = parseCatalog(body(wire(overrides)));
  const model = parsed.models[0];
  assert.ok(model, "expected a parsed model");
  return model;
}

describe("sanitizeDisplayName", () => {
  test("drops controls, invisibles, {}, $, backtick, backslash and leading !", () => {
    assert.equal(sanitizeDisplayName("  !Claude\u200b {Fable} $5 `x`\\y\n "), "Claude Fable 5 xy");
  });

  test("caps at 80 characters", () => {
    const long = "a".repeat(120);
    assert.equal(sanitizeDisplayName(long).length, 80);
  });

  test("empty when nothing printable remains", () => {
    assert.equal(sanitizeDisplayName("$${}`"), "");
  });
});

describe("isCatalogModelId / isValidModelId", () => {
  test("catalog ids allow 1-128 id characters", () => {
    assert.equal(isCatalogModelId("deepseek-v4-1-flash-1214"), true);
    assert.equal(isCatalogModelId("glm-4-6v-flash:free"), true);
    assert.equal(isCatalogModelId(""), false);
    assert.equal(isCatalogModelId("bad id"), false);
    assert.equal(isCatalogModelId("x".repeat(129)), false);
  });

  test("preset ids reject empty, slash or whitespace", () => {
    assert.equal(isValidModelId("claude-fable-5"), true);
    assert.equal(isValidModelId(""), false);
    assert.equal(isValidModelId("a/b"), false);
    assert.equal(isValidModelId("a b"), false);
  });
});

describe("parseCatalog", () => {
  test("parses a complete entry", () => {
    const parsed = parseCatalog(body(wire({ id: "claude-fable-5", name: "Claude Fable 5", owned_by: "anthropic" })));
    assert.equal(parsed.warnings.length, 0);
    const [model] = parsed.models;
    assert.ok(model);
    assert.equal(model.id, "claude-fable-5");
    assert.equal(model.name, "Claude Fable 5");
    assert.equal(model.ownedBy, "anthropic");
    assert.equal(model.contextWindow, 200000);
    assert.equal(model.maxTokens, 32000);
    assert.deepEqual(model.endpoints, ["chat"]);
    assert.equal(model.toolCall, true);
    assert.deepEqual(model.reasoning, { supported: true, efforts: ["none", "low", "high", "xhigh", "max"], toggle: false });
    assert.deepEqual(model.protocols, ["openai-chat", "openai-responses", "anthropic-messages"]);
    assert.equal(model.protocolsInferred, false);
    assert.equal(model.takesImages, true);
    assert.equal(model.price?.free, false);
    assert.equal(model.price?.input, 1_000_000_000);
    assert.equal(model.price?.output, 4_000_000_000);
    assert.equal(model.price?.cacheRead, 250_000_000);
    assert.equal(model.price?.cacheWrite, 1_250_000_000);
    assert.deepEqual(model.price?.tiers, []);
    assert.equal(model.sunsetAt, null);
    assert.equal(model.subscriberOnly, false);
  });

  test("throws only when the body is not a catalog", () => {
    assert.throws(() => parseCatalog({ object: "list" }), /no data/);
    assert.throws(() => parseCatalog(null), /no data/);
    assert.throws(() => parseCatalog([]), /no data/);
  });

  test("skips malformed and duplicate entries with warnings", () => {
    const parsed = parseCatalog(body({ id: "bad id", name: "Bad" }, "not-an-object", wire({ id: "ok" }), wire({ id: "ok" })));
    assert.deepEqual(parsed.models.map((model) => model.id), ["ok"]);
    assert.equal(parsed.warnings.length, 3);
    assert.match(parsed.warnings[0] ?? "", /model id is not/);
    assert.match(parsed.warnings[1] ?? "", /not an object/);
    assert.match(parsed.warnings[2] ?? "", /duplicate/);
  });

  test("cleans display names and warns", () => {
    const parsed = parseCatalog(body(wire({ name: "$Peek `x`" })));
    assert.equal(parsed.models[0]?.name, "Peek x");
    assert.match(parsed.warnings[0] ?? "", /display name/);
  });

  test("keeps an empty name as null", () => {
    const parsed = parseCatalog(body(wire({ name: "$$$" })));
    assert.equal(parsed.models[0]?.name, null);
  });

  test("drops malformed effort levels and warns", () => {
    const parsed = parseCatalog(body(wire({ reasoning_options: ["low", "HIGH!", "low", 7, "xhigh"] })));
    assert.deepEqual(parsed.models[0]?.reasoning.efforts, ["low", "xhigh"]);
    assert.match(parsed.warnings[0] ?? "", /1 reasoning level\(s\)/);
  });

  test("missing reasoning_options stays null, empty list stays empty", () => {
    assert.equal(parseCatalog(body(wire({ reasoning_options: undefined }))).models[0]?.reasoning.efforts, null);
    assert.deepEqual(parseCatalog(body(wire({ reasoning_options: [] }))).models[0]?.reasoning.efforts, []);
  });

  test("infers protocols when the catalog does not publish them", () => {
    const anthropic = parseCatalog(body(wire({ protocols: undefined, owned_by: "anthropic", endpoints: ["chat"] }))).models[0];
    assert.deepEqual(anthropic?.protocols, ["openai-chat", "openai-responses", "anthropic-messages"]);
    assert.equal(anthropic?.protocolsInferred, true);
    const other = parseCatalog(body(wire({ protocols: undefined, owned_by: "deepseek" }))).models[0];
    assert.deepEqual(other?.protocols, ["openai-chat", "openai-responses"]);
    const notChat = parseCatalog(body(wire({ protocols: undefined, endpoints: ["images"] }))).models[0];
    assert.deepEqual(notChat?.protocols, []);
  });

  test("published empty protocol list is trusted", () => {
    const model = parseCatalog(body(wire({ protocols: [] }))).models[0];
    assert.deepEqual(model?.protocols, []);
  });

  test("max output falls back across documented keys", () => {
    assert.equal(parseCatalog(body(wire({ max_output_tokens: undefined, output_limit: 12000 }))).models[0]?.maxTokens, 12000);
    assert.equal(
      parseCatalog(body(wire({ max_output_tokens: undefined, max_completion_tokens: 9000 }))).models[0]?.maxTokens,
      9000,
    );
    assert.equal(parseCatalog(body(wire({ max_output_tokens: undefined }))).models[0]?.maxTokens, null);
  });

  test("parses sunset timestamps", () => {
    assert.equal(parseCatalog(body(wire({ sunset_at: 1790000000 }))).models[0]?.sunsetAt, 1790000000);
    assert.equal(parseCatalog(body(wire({ sunset_at: "2027-06-01T00:00:00Z" }))).models[0]?.sunsetAt, 1811808000);
    assert.equal(parseCatalog(body(wire({ sunset_at: "2027-06-01" }))).models[0]?.sunsetAt, 1811808000);
    assert.equal(parseCatalog(body(wire({ sunset_at: "not a date" }))).models[0]?.sunsetAt, null);
    assert.equal(parseCatalog(body(wire({ sunset_at: "2027-02-30" }))).models[0]?.sunsetAt, null);
    assert.equal(parseCatalog(body(wire({ sunset_at: 1.5 }))).models[0]?.sunsetAt, null);
  });

  test("prices: free overrides amounts, unknown unit yields nulls, tiers keep thresholds", () => {
    const free = parseCatalog(body(wire({ pricing: { free: true, input: 999, output: 999 } }))).models[0];
    assert.deepEqual(free?.price, { free: true, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [] });

    const unknownUnit = parseCatalog(
      body(wire({ pricing: { free: false, unit: "usd_per_million", input: 3, output: 15, cache_read: 1, cache_write: 2 } })),
    ).models[0];
    assert.equal(unknownUnit?.price?.input, null);
    assert.equal(unknownUnit?.price?.output, null);

    const tiers = parseCatalog(
      body(
        wire({
          pricing: {
            free: false,
            unit: "micro_idr_per_1m_tokens",
            input: 100,
            output: 200,
            cache_read: 50,
            cache_write: 60,
            tiers: [
              { above_input_tokens: 0, input: 1, output: 2, cache_read: 3, cache_write: 4 },
              { above_input_tokens: 200000, input: 90, output: 180, cache_read: 45, cache_write: 55 },
            ],
          },
        }),
      ),
    ).models[0];
    assert.deepEqual(tiers?.price?.tiers, [
      { aboveInputTokens: 200000, input: 90, output: 180, cacheRead: 45, cacheWrite: 55 },
    ]);
  });

  test("subscriber_only and string endpoints", () => {
    const model = parseCatalog(body(wire({ subscriber_only: true, endpoints: ["chat", 3, "responses"] }))).models[0];
    assert.equal(model?.subscriberOnly, true);
    assert.deepEqual(model?.endpoints, ["chat", "responses"]);
  });
});

describe("thinking rule", () => {
  test("reasonsOf follows kenari-cli's tri-state rule", () => {
    assert.equal(reasonsOf(spec({ reasoning: false, reasoning_options: ["low"], reasoning_toggle: true })), false);
    assert.equal(reasonsOf(spec({ reasoning: true, reasoning_options: [] })), true);
    assert.equal(reasonsOf(spec({ reasoning: null, reasoning_toggle: true, reasoning_options: [] })), true);
    assert.equal(reasonsOf(spec({ reasoning: null, reasoning_toggle: null, reasoning_options: ["low"] })), true);
    assert.equal(reasonsOf(spec({ reasoning: null, reasoning_toggle: null, reasoning_options: [] })), false);
    assert.equal(reasonsOf(spec({ reasoning: null, reasoning_toggle: null, reasoning_options: null })), null);
  });

  test("canTurnOff", () => {
    assert.equal(canTurnOff(spec({ reasoning_options: ["none"], reasoning_toggle: false })), true);
    assert.equal(canTurnOff(spec({ reasoning_toggle: true, reasoning_options: ["low"] })), true);
    assert.equal(canTurnOff(spec({ reasoning_toggle: false, reasoning_options: ["low"] })), false);
    assert.equal(canTurnOff(spec({ reasoning_toggle: null, reasoning_options: ["low"] })), null);
    assert.equal(canTurnOff(spec({ reasoning_toggle: null, reasoning_options: [] })), null);
    assert.equal(canTurnOff(spec({ reasoning_toggle: null, reasoning_options: null })), null);
  });

  test("thinkingLevelMap maps only what the gateway published", () => {
    assert.deepEqual(thinkingLevelMap(spec({ reasoning_options: ["none", "low", "high"], reasoning_toggle: false })), {
      off: "none",
      minimal: null,
      medium: null,
    });
    assert.deepEqual(thinkingLevelMap(spec({ reasoning_options: ["low", "high"], reasoning_toggle: false })), {
      off: null,
      minimal: null,
      medium: null,
    });
    assert.deepEqual(thinkingLevelMap(spec({ reasoning_options: ["low", "high"], reasoning_toggle: true })), {
      minimal: null,
      medium: null,
    });
    assert.deepEqual(thinkingLevelMap(spec({ reasoning_options: ["none", "xhigh", "max"], reasoning_toggle: true })), {
      off: "none",
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: "xhigh",
      max: "max",
    });
    assert.equal(thinkingLevelMap(spec({ reasoning_options: [], reasoning_toggle: true })), null);
    assert.equal(thinkingLevelMap(spec({ reasoning_options: null })), null);
  });

  test("deepseek-shaped model (none, low, high, max) hides medium", () => {
    const model = spec({ reasoning_options: ["none", "low", "high", "max"], reasoning_toggle: false });
    const map = thinkingLevelMap(model);
    assert.deepEqual(map, { off: "none", minimal: null, medium: null, max: "max" });
    const rendered = renderModel(model, "openai-chat", { origin: "https://kenari.id", idrPerUsd: 18000 });
    assert.deepEqual(availableThinkingLevels(rendered.model), ["off", "low", "high", "max"]);
  });

  test("no levels published means no thinking map and plain levels", () => {
    const model = spec({ reasoning: true, reasoning_options: [], reasoning_toggle: true });
    const rendered = renderModel(model, "openai-chat", { origin: "https://kenari.id", idrPerUsd: 18000 });
    assert.equal(rendered.model.reasoning, true);
    assert.equal(rendered.model.thinkingLevelMap, undefined);
    assert.deepEqual(availableThinkingLevels(rendered.model), ["off", "minimal", "low", "medium", "high"]);
  });

  test("non-reasoning models support only off", () => {
    const rendered = renderModel(spec({ reasoning: false }), "openai-chat", { origin: "https://kenari.id", idrPerUsd: 18000 });
    assert.deepEqual(availableThinkingLevels(rendered.model), ["off"]);
  });

  test("thinkingSuffixWarning", () => {
    assert.match(thinkingSuffixWarning("foo:low") ?? "", /thinking suffix/);
    assert.match(thinkingSuffixWarning("foo:max") ?? "", /thinking suffix/);
    assert.equal(thinkingSuffixWarning("glm-4-6v-flash:free"), null);
    assert.equal(thinkingSuffixWarning("deepseek-v4-1-flash-1214"), null);
  });
});

describe("protocols, compat and rendering", () => {
  test("pickProtocol prefers anthropic-messages for Anthropic-owned models only", () => {
    assert.equal(pickProtocol(spec({ owned_by: "anthropic" })), "anthropic-messages");
    assert.equal(pickProtocol(spec({ owned_by: "Anthropic" })), "anthropic-messages");
    assert.equal(pickProtocol(spec({ owned_by: "deepseek" })), "openai-chat");
    assert.equal(pickProtocol(spec({ owned_by: "anthropic", protocols: ["openai-chat"] })), "openai-chat");
    assert.equal(pickProtocol(spec({ endpoints: ["images"] })), null);
  });

  test("compat matches kenari-cli", () => {
    assert.deepEqual(compatFor(spec(), "openai-chat"), { supportsDeveloperRole: false, supportsStore: false });
    assert.deepEqual(compatFor(spec(), "openai-responses"), { supportsDeveloperRole: false });
    assert.deepEqual(compatFor(spec({ reasoning_options: ["none", "xhigh"] }), "anthropic-messages"), { forceAdaptiveThinking: true });
    assert.deepEqual(compatFor(spec({ reasoning_options: ["none", "max"] }), "anthropic-messages"), { forceAdaptiveThinking: true });
    assert.equal(compatFor(spec({ reasoning_options: ["none", "high"] }), "anthropic-messages"), null);
  });

  test("base URLs: anthropic root, otherwise /v1", () => {
    const anthropic = renderModel(spec({ owned_by: "anthropic" }), "anthropic-messages", {
      origin: "https://kenari.id",
      idrPerUsd: 18000,
    });
    assert.equal(anthropic.model.baseUrl, "https://kenari.id");
    assert.equal(anthropic.model.api, "anthropic-messages");
    const chat = renderModel(spec({ owned_by: "deepseek" }), "openai-chat", { origin: "https://proxy.example/prefix", idrPerUsd: 18000 });
    assert.equal(chat.model.baseUrl, "https://proxy.example/prefix/v1");
    assert.equal(chat.model.api, "openai-completions");
  });

  test("defaults for missing context/max tokens and name fallback", () => {
    const model = spec({ name: "$$$", context_length: undefined, max_output_tokens: undefined });
    const rendered = renderModel(model, "openai-chat", { origin: "https://kenari.id", idrPerUsd: 18000 });
    assert.equal(rendered.model.name, "test-model");
    assert.equal(rendered.model.contextWindow, DEFAULT_CONTEXT_WINDOW);
    assert.equal(rendered.model.maxTokens, DEFAULT_MAX_TOKENS);
    assert.equal(rendered.model.provider, "kenari");
    assert.deepEqual(rendered.model.input, ["text", "image"]);
  });

  test("text-only model input", () => {
    const rendered = renderModel(spec({ modalities: { input: ["text"] } }), "openai-chat", { origin: "https://kenari.id", idrPerUsd: 18000 });
    assert.deepEqual(rendered.model.input, ["text"]);
  });

  test("cost conversion to USD captures cache read/write and tiers", () => {
    const model = spec({
      pricing: {
        free: false,
        unit: "micro_idr_per_1m_tokens",
        input: 1_000_000_000_000,
        output: 4_000_000_000_000,
        cache_read: 250_000_000_000,
        cache_write: 1_250_000_000_000,
        tiers: [
          {
            above_input_tokens: 200000,
            input: 2_000_000_000_000,
            output: 8_000_000_000_000,
            cache_read: 500_000_000_000,
            cache_write: 2_000_000_000_000,
          },
        ],
      },
    });
    const rendered = renderModel(model, "openai-chat", { origin: "https://kenari.id", idrPerUsd: 20000 });
    assert.equal(rendered.costKnown, true);
    assert.equal(rendered.model.cost.input, 50);
    assert.equal(rendered.model.cost.output, 200);
    assert.equal(rendered.model.cost.cacheRead, 12.5);
    assert.equal(rendered.model.cost.cacheWrite, 62.5);
    assert.deepEqual(rendered.model.cost.tiers, [
      { inputTokensAbove: 200000, input: 100, output: 400, cacheRead: 25, cacheWrite: 100 },
    ]);
  });

  test("free model is zero cost regardless of rate", () => {
    const free = spec({ pricing: { free: true, input: 12345, output: 67890 } });
    assert.deepEqual(costFor(free.price, null), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  test("unknown cost reports costKnown false and zero model cost", () => {
    const model = spec({ pricing: { free: false, unit: "usd_per_million", input: 3 } });
    const rendered = renderModel(model, "openai-chat", { origin: "https://kenari.id", idrPerUsd: 18000 });
    assert.equal(rendered.costKnown, false);
    assert.equal(rendered.model.cost.input, 0);
  });

  test("usdFromMicroIdr keeps 6 decimals", () => {
    assert.equal(usdFromMicroIdr(1_000_000_000, 20_000), 0.05);
    assert.equal(usdFromMicroIdr(210_000_000_000, 18496.74), 11.353352);
    assert.equal(usdFromMicroIdr(0, 18000), 0);
  });
});

describe("presets", () => {
  const now = 1_800_000_000;
  const models = parseCatalog(
    body(
      wire({ id: "agentic-ok" }),
      wire({ id: "no-tools", tool_call: false }),
      wire({ id: "sunset-soon", sunset_at: now + 100 }),
      wire({ id: "sunset-later", sunset_at: now + SUNSET_GRACE_SECONDS + 100 }),
      wire({ id: "free-model", pricing: { free: true } }),
      wire({ id: "non-chat", endpoints: ["images"] }),
    ),
  ).models;

  test("agentic keeps chat models with tools and no imminent sunset", () => {
    assert.deepEqual(
      selectByPreset(models, "agentic", now).map((model) => model.id),
      ["agentic-ok", "sunset-later", "free-model"],
    );
  });

  test("all keeps every chat model", () => {
    assert.deepEqual(
      selectByPreset(models, "all", now).map((model) => model.id),
      ["agentic-ok", "no-tools", "sunset-soon", "sunset-later", "free-model"],
    );
  });

  test("free keeps only free chat models", () => {
    assert.deepEqual(
      selectByPreset(models, "free", now).map((model) => model.id),
      ["free-model"],
    );
  });

  test("id list keeps catalog order and unknown ids are ignored", () => {
    assert.deepEqual(
      selectByPreset(models, ["free-model", "missing", "agentic-ok"], now).map((model) => model.id),
      ["agentic-ok", "free-model"],
    );
  });

  test("parsePreset validates values", () => {
    assert.deepEqual(parsePreset("agentic"), { ok: true, preset: "agentic" });
    assert.deepEqual(parsePreset("all"), { ok: true, preset: "all" });
    assert.deepEqual(parsePreset("free"), { ok: true, preset: "free" });
    assert.deepEqual(parsePreset(["a", "b"]), { ok: true, preset: ["a", "b"] });
    assert.equal(parsePreset("bogus").ok, false);
    assert.equal(parsePreset([]).ok, false);
    assert.equal(parsePreset(["a/b"]).ok, false);
    assert.equal(parsePreset([3]).ok, false);
  });
});

describe("renderCatalog", () => {
  test("renders chat models, reports stats and skips a model with no supported protocol", () => {
    const result = renderCatalog(
      body(
        wire({ id: "anthropic-model", owned_by: "anthropic", reasoning_options: ["none", "low", "high"] }),
        wire({ id: "no-protocol", protocols: [] }),
        wire({ id: "image-only", endpoints: ["images"] }),
      ),
      { origin: "https://kenari.id", idrPerUsd: 20000, preset: "all", now: 1_800_000_000 },
    );
    assert.deepEqual(result.models.map((model) => model.id), ["anthropic-model"]);
    assert.deepEqual(result.stats.skipped, ["no-protocol"]);
    assert.equal(result.stats.entries, 3);
    assert.equal(result.stats.chat, 2);
    assert.equal(result.stats.rendered, 1);
    assert.deepEqual(result.stats.protocols, { "anthropic-messages": 1 });
    assert.equal(result.stats.withThinkingMap, 1);
    assert.equal(result.stats.priced, 1);
    assert.equal(result.stats.costUnknown, 0);
  });

  test("cost unknown adds a warning", () => {
    const result = renderCatalog(body(wire({ id: "a" })), {
      origin: "https://kenari.id",
      idrPerUsd: null,
      preset: "all",
      now: 1_800_000_000,
    });
    assert.equal(result.stats.costUnknown, 1);
    assert.match(result.warnings.join("\n"), /cost is 0 for 1 model/);
  });

  test("renderSpecs works on parsed specs without a body", () => {
    const parsed = parseCatalog(body(wire({ id: "a" }), wire({ id: "b" })));
    const result = renderSpecs(parsed.models, { origin: "https://kenari.id", idrPerUsd: 18000, preset: "all", now: 1_800_000_000 });
    assert.equal(result.models.length, 2);
    assert.equal(result.stats.entries, 2);
  });

  test("empty preset renders no models without error", () => {
    const result = renderSpecs(parseCatalog(body(wire({ id: "a" }))).models, {
      origin: "https://kenari.id",
      idrPerUsd: 18000,
      preset: ["missing"],
      now: 1_800_000_000,
    });
    assert.equal(result.models.length, 0);
    assert.equal(result.warnings.length, 0);
  });
});

describe("Pi model shape sanity", () => {
  test("rendered model matches what a native provider expects", () => {
    const model: PiModel = renderModel(spec(), "openai-chat", { origin: "https://kenari.id", idrPerUsd: 18000 }).model;
    assert.equal(typeof model.id, "string");
    assert.equal(typeof model.name, "string");
    assert.equal(model.reasoning, true);
    assert.equal(model.contextWindow, 200000);
    assert.equal(model.maxTokens, 32000);
    assert.deepEqual(model.compat, { supportsDeveloperRole: false, supportsStore: false });
    assert.deepEqual(model.thinkingLevelMap, { off: "none", minimal: null, medium: null, xhigh: "xhigh", max: "max" });
  });
});
