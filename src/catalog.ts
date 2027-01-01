// Pure mapping from a Kenari `GET /v1/models` body to Pi chat models.
//
// Rules mirror kenari-cli (crates/kenari-core/src/{catalog,model}.rs and
// crates/kenari-harnesses/src/{pi,gwmodel}.rs), with deliberate improvements:
//   * pricing (`micro_idr_per_1m_tokens`) is converted to USD per 1M tokens with a
//     live IDR/USD rate, including tiers; free models are 0; only an unknown unit or
//     a missing rate leaves cost at 0 with a warning.
//   * a partly malformed catalog degrades entry by entry (warnings) instead of
//     failing the whole refresh.
//   * contextWindow/maxTokens always carry Pi's defaults instead of being omitted
//     (Pi fills the same values, native providers need explicit numbers).

import type {
  JsonObject,
  JsonValue,
  KenariModelSpec,
  ModelCost,
  ModelCostTier,
  PiApi,
  PiLevel,
  PiModel,
  Preset,
  Price,
  PriceTier,
  Protocol,
  ProviderCompat,
  ThinkingLevelMap,
} from "./types.ts";

export const PROVIDER_ID = "kenari";
export const DEFAULT_ORIGIN = "https://kenari.id";
export const DEFAULT_CONTEXT_WINDOW = 128000;
export const DEFAULT_MAX_TOKENS = 16384;
export const SUNSET_GRACE_SECONDS = 7 * 24 * 3600;
export const CATALOG_PROTOCOLS: readonly Protocol[] = ["openai-chat", "openai-responses", "anthropic-messages"];
export const PI_LEVELS: readonly PiLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const EFFORT_RE = /^[a-z0-9_-]{1,32}$/;
const CATALOG_ID_RE = /^[A-Za-z0-9._:+-]{1,128}$/;
const INVISIBLE_FORMAT_RE = /[\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/u;
const CONTROL_RE = /\p{Cc}/u;
const MAX_NAME_CHARS = 80;

const API_NAME = {
  "openai-chat": "openai-completions",
  "openai-responses": "openai-responses",
  "anthropic-messages": "anthropic-messages",
} satisfies Record<Protocol, PiApi>;

const WIRE_PROTOCOLS = new Map<string, Protocol>([
  ["openai-chat", "openai-chat"],
  ["openai-responses", "openai-responses"],
  ["anthropic-messages", "anthropic-messages"],
]);

export function isRecord<T>(value: T): value is T & JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isCatalogModelId(id: string): boolean {
  return CATALOG_ID_RE.test(id);
}

export function isValidModelId(id: string): boolean {
  return id.length > 0 && !/[\/\s]/.test(id);
}

export function isEffortLevel(level: string): boolean {
  return EFFORT_RE.test(level);
}

/** Display name made inert: printable text only, no `{}` `$` backtick backslash, no leading `!`, capped at 80 chars. */
export function sanitizeDisplayName(raw: string): string {
  let kept = "";
  for (const ch of raw) {
    if (CONTROL_RE.test(ch) || INVISIBLE_FORMAT_RE.test(ch)) continue;
    if ("{}`$\\".includes(ch)) continue;
    kept += ch;
  }
  const trimmed = kept.trim().replace(/^[! ]+/, "");
  const capped = Array.from(trimmed).slice(0, MAX_NAME_CHARS).join("");
  return capped.trimEnd();
}

/** Pi's own inert rule for model names (`inert_for("pi")`): controls become spaces, `$` dropped, leading `!` stripped. */
export function inertForPi(text: string): string {
  let out = "";
  for (const ch of text) {
    if (CONTROL_RE.test(ch)) {
      out += " ";
      continue;
    }
    if (ch === "$") continue;
    out += ch;
  }
  return out.trimStart().replace(/^!+/, "").trim();
}

function parseStringItems(value: JsonValue): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** Non-negative whole number; floats that are mathematically whole (1.0e6) count. */
export function parseWholeNumber(value: JsonValue): number | null {
  if (typeof value !== "number") return null;
  if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) return null;
  if (value > Number.MAX_SAFE_INTEGER) return null;
  return value;
}

function parseEfforts(value: JsonValue): string[] | null {
  if (!Array.isArray(value)) return null;
  const efforts: string[] = [];
  for (const item of parseStringItems(value)) {
    if (!efforts.includes(item)) efforts.push(item);
  }
  return efforts;
}

/** Module-level helper: published effort levels that are well-formed, `null` when none were published. */
function effortsOf(spec: KenariModelSpec): string[] | null {
  if (spec.reasoning.efforts === null) return null;
  return spec.reasoning.efforts.filter(isEffortLevel);
}

function hasEffort(spec: KenariModelSpec, level: string): boolean {
  return effortsOf(spec)?.includes(level) ?? false;
}

export function takesImages(spec: KenariModelSpec): boolean {
  return spec.takesImages;
}

function parseModalities(m: JsonObject): string[] {
  const modalities = isRecord(m.modalities) ? m.modalities : {};
  return parseStringItems(modalities.input);
}

function parseTimestamp(value: JsonValue): number | null {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  if (typeof value !== "string") return null;
  const rfc3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
  if (rfc3339.test(value)) {
    const ms = Date.parse(value.replace(" ", "T"));
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/;
  const match = dateOnly.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return Math.floor(ms / 1000);
}

function parsePrice(pricing: JsonObject): Price {
  const free = pricing.free === true;
  const unit = pricing.unit;
  const knownUnit = unit === undefined || unit === null || unit === "micro_idr_per_1m_tokens";
  const amount = (key: string): number | null => {
    if (free) return 0;
    if (!knownUnit) return null;
    return parseWholeNumber(pricing[key]);
  };
  const tiers: PriceTier[] = (Array.isArray(pricing.tiers) ? pricing.tiers : [])
    .filter(isRecord)
    .map((tier) => ({
      aboveInputTokens: parseWholeNumber(tier.above_input_tokens) ?? 0,
      input: amountFrom(tier, "input", free, knownUnit),
      output: amountFrom(tier, "output", free, knownUnit),
      cacheRead: amountFrom(tier, "cache_read", free, knownUnit),
      cacheWrite: amountFrom(tier, "cache_write", free, knownUnit),
    }))
    .filter((tier) => tier.aboveInputTokens > 0);
  return {
    free,
    input: amount("input"),
    output: amount("output"),
    cacheRead: amount("cache_read"),
    cacheWrite: amount("cache_write"),
    tiers,
  };
}

function amountFrom(source: JsonObject, key: string, free: boolean, knownUnit: boolean): number | null {
  if (free) return 0;
  if (!knownUnit) return null;
  return parseWholeNumber(source[key]);
}

function inferProtocols(endpoints: string[], ownedBy: string | null): Protocol[] {
  if (!endpoints.includes("chat")) return [];
  const protocols: Protocol[] = ["openai-chat", "openai-responses"];
  if (ownedBy !== null && ownedBy.toLowerCase() === "anthropic") protocols.push("anthropic-messages");
  return protocols;
}

export interface ParseCatalogResult {
  models: KenariModelSpec[];
  warnings: string[];
}

/** Parse a `GET /v1/models` body. Throws only when the body is not a catalog at all. */
export function parseCatalog(body: JsonValue): ParseCatalogResult {
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw new Error("unexpected Kenari catalog response: no data[]");
  }
  const models: KenariModelSpec[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const entry of body.data) {
    if (!isRecord(entry)) {
      warnings.push("ignored a catalog entry that is not an object");
      continue;
    }
    const rawId = entry.id;
    if (typeof rawId !== "string" || !isCatalogModelId(rawId)) {
      warnings.push("ignored a catalog entry: model id is not 1 to 128 of A-Z a-z 0-9 . _ : + -");
      continue;
    }
    if (seen.has(rawId)) {
      warnings.push(`ignored duplicate catalog entry "${rawId}"`);
      continue;
    }
    seen.add(rawId);
    models.push(parseModelEntry(rawId, entry, warnings));
  }
  return { models, warnings };
}

function parseModelEntry(id: string, entry: JsonObject, warnings: string[]): KenariModelSpec {
  const nameRaw = typeof entry.name === "string" ? entry.name : null;
  let name: string | null = null;
  if (nameRaw !== null) {
    const clean = sanitizeDisplayName(nameRaw);
    if (clean !== nameRaw.trim()) {
      warnings.push(`model "${id}": its display name had characters Kenari does not pass on, so it was cleaned`);
    }
    name = clean.length > 0 ? clean : null;
  }

  const rawEfforts = parseEfforts(entry.reasoning_options);
  let efforts: string[] | null = null;
  if (rawEfforts !== null) {
    efforts = rawEfforts;
    const kept = rawEfforts.filter(isEffortLevel);
    const dropped = rawEfforts.length - kept.length;
    if (dropped > 0) {
      warnings.push(`model "${id}": ${dropped} reasoning level(s) outside a-z 0-9 _ - were dropped`);
    }
    efforts = kept;
  }

  const endpoints = parseStringItems(entry.endpoints);
  const ownedBy = typeof entry.owned_by === "string" ? entry.owned_by : null;
  const chat = endpoints.includes("chat");
  let protocols: Protocol[];
  let protocolsInferred = false;
  const wireProtocols = Array.isArray(entry.protocols) ? entry.protocols : null;
  if (wireProtocols !== null) {
    protocols = [];
    for (const item of parseStringItems(wireProtocols)) {
      const mapped = WIRE_PROTOCOLS.get(item);
      if (mapped && !protocols.includes(mapped)) protocols.push(mapped);
    }
  } else if (chat) {
    protocols = inferProtocols(endpoints, ownedBy);
    protocolsInferred = true;
  } else {
    protocols = [];
  }

  return {
    id,
    name,
    ownedBy,
    contextWindow: parseWholeNumber(entry.context_length),
    maxTokens: firstPublished(entry, ["max_output_tokens", "output_limit", "max_completion_tokens"]),
    endpoints,
    toolCall: typeof entry.tool_call === "boolean" ? entry.tool_call : null,
    reasoning: {
      supported: typeof entry.reasoning === "boolean" ? entry.reasoning : null,
      efforts,
      toggle: typeof entry.reasoning_toggle === "boolean" ? entry.reasoning_toggle : null,
    },
    protocols,
    protocolsInferred,
    price: isRecord(entry.pricing) ? parsePrice(entry.pricing) : null,
    sunsetAt: parseTimestamp(entry.sunset_at),
    subscriberOnly: entry.subscriber_only === true,
    takesImages: parseModalities(entry).includes("image"),
  };
}

function firstPublished(entry: JsonObject, keys: string[]): number | null {
  for (const key of keys) {
    const value = entry[key];
    if (value !== undefined && value !== null) return parseWholeNumber(value);
  }
  return null;
}

export function isChat(spec: KenariModelSpec): boolean {
  return spec.endpoints.includes("chat");
}

export function isFree(spec: KenariModelSpec): boolean {
  return spec.price?.free === true;
}

export function isAnthropicOwned(spec: KenariModelSpec): boolean {
  return spec.ownedBy !== null && spec.ownedBy.toLowerCase() === "anthropic";
}

/** The protocol Pi uses for this model: Messages for Anthropic-owned models, otherwise the first available. */
export function pickProtocol(spec: KenariModelSpec, order: readonly Protocol[] = CATALOG_PROTOCOLS): Protocol | null {
  if (!isChat(spec)) return null;
  const available = new Set(spec.protocols);
  if (
    order.includes("anthropic-messages") &&
    available.has("anthropic-messages") &&
    isAnthropicOwned(spec)
  ) {
    return "anthropic-messages";
  }
  for (const protocol of order) {
    if (available.has(protocol)) return protocol;
  }
  return null;
}

/** Tri-state: `false` when the catalog says no, `true` when it reasons (supported, toggle or levels), `null` when silent. */
export function reasonsOf(spec: KenariModelSpec): boolean | null {
  const list = effortsOf(spec);
  const hasLevels = list !== null && list.length > 0;
  if (spec.reasoning.supported === false) return false;
  if (spec.reasoning.supported === true || spec.reasoning.toggle === true || hasLevels) return true;
  if (list !== null) return false;
  return null;
}

export function canTurnOff(spec: KenariModelSpec): boolean | null {
  if (hasEffort(spec, "none") || spec.reasoning.toggle === true) return true;
  const list = effortsOf(spec);
  const hasLevels = list !== null && list.length > 0;
  return hasLevels && spec.reasoning.toggle === false ? false : null;
}

export function thinkingLevelMap(spec: KenariModelSpec): ThinkingLevelMap | null {
  const list = effortsOf(spec);
  if (!list || list.length === 0) return null;
  const map: ThinkingLevelMap = {};
  if (hasEffort(spec, "none")) map.off = "none";
  else if (canTurnOff(spec) === false) map.off = null;
  for (const level of ["minimal", "low", "medium", "high"] as const) {
    if (!hasEffort(spec, level)) map[level] = null;
  }
  for (const level of ["xhigh", "max"] as const) {
    if (list.includes(level)) map[level] = level;
  }
  return Object.keys(map).length > 0 ? map : null;
}

export function compatFor(spec: KenariModelSpec, protocol: Protocol): ProviderCompat | null {
  if (protocol === "openai-chat") return { supportsDeveloperRole: false, supportsStore: false };
  if (protocol === "openai-responses") return { supportsDeveloperRole: false };
  return hasEffort(spec, "xhigh") || hasEffort(spec, "max") ? { forceAdaptiveThinking: true } : null;
}

export function apiName(protocol: Protocol): PiApi {
  return API_NAME[protocol];
}

export function baseUrlFor(protocol: Protocol, origin: string): string {
  const root = origin.replace(/\/+$/, "");
  return protocol === "anthropic-messages" ? root : `${root}/v1`;
}

/** Pi's `getSupportedThinkingLevels`, used to validate settings.json assignments. */
export function availableThinkingLevels(model: PiModel): PiLevel[] {
  if (!model.reasoning) return ["off"];
  return PI_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

export function thinkingSuffixWarning(id: string): string | null {
  const at = id.lastIndexOf(":");
  if (at === -1) return null;
  const suffix = id.slice(at + 1);
  return (PI_LEVELS as readonly string[]).includes(suffix)
    ? `id "${id}" ends in ":${suffix}", which Pi parses as a thinking suffix`
    : null;
}

export function usdFromMicroIdr(micro: number, idrPerUsd: number): number {
  return Math.round((micro / 1e6 / idrPerUsd) * 1e6) / 1e6;
}

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Convert the gateway's micro-IDR per 1M token price to USD per 1M tokens. `null` when it cannot be known. */
export function costFor(price: Price | null, idrPerUsd: number | null): ModelCost | null {
  if (!price) return null;
  if (price.free) return { ...ZERO_COST };
  if (price.input === null && price.output === null && price.cacheRead === null && price.cacheWrite === null) {
    return null;
  }
  if (idrPerUsd === null || !Number.isFinite(idrPerUsd) || idrPerUsd <= 0) return null;
  const usd = (micro: number | null) => (micro === null ? 0 : usdFromMicroIdr(micro, idrPerUsd));
  const cost: ModelCost = {
    input: usd(price.input),
    output: usd(price.output),
    cacheRead: usd(price.cacheRead),
    cacheWrite: usd(price.cacheWrite),
  };
  const tiers: ModelCostTier[] = price.tiers.map((tier) => ({
    inputTokensAbove: tier.aboveInputTokens,
    input: usd(tier.input),
    output: usd(tier.output),
    cacheRead: usd(tier.cacheRead),
    cacheWrite: usd(tier.cacheWrite),
  }));
  if (tiers.length > 0) cost.tiers = tiers;
  return cost;
}

export interface RenderOptions {
  origin: string;
  idrPerUsd: number | null;
  providerId?: string;
}

export interface RenderModelResult {
  model: PiModel;
  costKnown: boolean;
}

/** Render one parsed model into Pi's provider-model shape. */
export function renderModel(spec: KenariModelSpec, protocol: Protocol, options: RenderOptions): RenderModelResult {
  const providerId = options.providerId ?? PROVIDER_ID;
  const cleanName = inertForPi(spec.name ?? spec.id) || inertForPi(spec.id) || spec.id;
  const reasoning = reasonsOf(spec) === true;
  const thinkingMap = reasoning ? thinkingLevelMap(spec) : null;
  const cost = costFor(spec.price, options.idrPerUsd);
  const model: PiModel = {
    id: spec.id,
    name: cleanName,
    api: apiName(protocol),
    provider: providerId,
    baseUrl: baseUrlFor(protocol, options.origin),
    reasoning,
    input: takesImages(spec) ? ["text", "image"] : ["text"],
    cost: cost ?? { ...ZERO_COST },
    contextWindow: spec.contextWindow !== null && spec.contextWindow > 0 ? spec.contextWindow : DEFAULT_CONTEXT_WINDOW,
    maxTokens: spec.maxTokens !== null && spec.maxTokens > 0 ? spec.maxTokens : DEFAULT_MAX_TOKENS,
  };
  if (thinkingMap) model.thinkingLevelMap = thinkingMap;
  const compat = compatFor(spec, protocol);
  if (compat) model.compat = compat;
  return { model, costKnown: cost !== null };
}

/** Apply a preset. `now` is epoch seconds. Keeps catalog order. */
export function selectByPreset(models: KenariModelSpec[], preset: Preset, now: number): KenariModelSpec[] {
  if (Array.isArray(preset)) {
    const wanted = new Set(preset);
    return models.filter((model) => wanted.has(model.id));
  }
  if (preset === "all") return models.filter(isChat);
  if (preset === "free") return models.filter((model) => isChat(model) && isFree(model));
  return models.filter(
    (model) =>
      isChat(model) &&
      model.toolCall !== false &&
      !(model.sunsetAt !== null && model.sunsetAt <= now + SUNSET_GRACE_SECONDS),
  );
}

export interface RenderCatalogOptions {
  origin: string;
  idrPerUsd: number | null;
  preset: Preset;
  now: number;
  providerId?: string;
}

export interface RenderCatalogResult {
  models: PiModel[];
  warnings: string[];
  stats: {
    entries: number;
    chat: number;
    rendered: number;
    skipped: string[];
    protocols: Record<string, number>;
    reasoning: Record<string, number>;
    withThinkingMap: number;
    priced: number;
    tiers: number;
    costUnknown: number;
  };
}

/** Parse, preset-select and render a catalog body into Pi models. */
export function renderCatalog(body: JsonValue, options: RenderCatalogOptions): RenderCatalogResult {
  const parsed = parseCatalog(body);
  const result = renderSpecs(parsed.models, options);
  result.warnings.unshift(...parsed.warnings);
  result.stats.entries = isRecord(body) && Array.isArray(body.data) ? body.data.length : 0;
  return result;
}

/** Preset-select and render already-parsed catalog specs into Pi models. */
export function renderSpecs(specs: KenariModelSpec[], options: RenderCatalogOptions): RenderCatalogResult {
  const warnings: string[] = [];
  const skipped: string[] = [];
  const selected = selectByPreset(specs, options.preset, options.now);
  const seen = new Set<string>();
  const models: PiModel[] = [];
  const protocols = new Map<string, number>();
  const reasoning = new Map<string, number>([["true", 0], ["false", 0], ["omitted", 0]]);
  let withThinkingMap = 0;
  let priced = 0;
  let tiers = 0;
  let costUnknown = 0;

  for (const spec of selected) {
    if (seen.has(spec.id)) {
      warnings.push(`ignored duplicate model "${spec.id}"`);
      continue;
    }
    const protocol = pickProtocol(spec);
    if (!protocol) {
      skipped.push(spec.id);
      continue;
    }
    const suffixWarning = thinkingSuffixWarning(spec.id);
    if (suffixWarning) warnings.push(suffixWarning);
    seen.add(spec.id);
    const rendered = renderModel(spec, protocol, options);
    const model = rendered.model;
    models.push(model);
    protocols.set(protocol, (protocols.get(protocol) ?? 0) + 1);
    const reason = reasonsOf(spec);
    const key = reason === null ? "omitted" : String(reason);
    reasoning.set(key, (reasoning.get(key) ?? 0) + 1);
    if (model.thinkingLevelMap) withThinkingMap += 1;
    if (rendered.costKnown) {
      priced += 1;
      if (model.cost.tiers && model.cost.tiers.length > 0) tiers += 1;
    } else {
      costUnknown += 1;
    }
  }

  if (costUnknown > 0) {
    warnings.push(
      `cost is 0 for ${costUnknown} model(s) because pricing or the IDR/USD rate was unavailable; set KENARI_IDR_PER_USD or check the catalog`,
    );
  }

  return {
    models,
    warnings,
    stats: {
      entries: specs.length,
      chat: specs.filter(isChat).length,
      rendered: models.length,
      skipped,
      protocols: Object.fromEntries(protocols),
      reasoning: Object.fromEntries(reasoning),
      withThinkingMap,
      priced,
      tiers,
      costUnknown,
    },
  };
}

export type ParsedPreset = { ok: true; preset: Preset } | { ok: false; error: string };

/** Validate a preset value: "agentic", "all", "free", or a non-empty list of model ids. */
export function parsePreset(value: JsonValue): ParsedPreset {
  if (value === "agentic" || value === "all" || value === "free") return { ok: true, preset: value };
  if (Array.isArray(value)) {
    if (value.length === 0) return { ok: false, error: "a preset list must name at least one model id" };
    const ids: string[] = [];
    for (const item of value) {
      if (typeof item !== "string" || !isValidModelId(item)) {
        return { ok: false, error: `"${String(item)}" is not a model id (no empty strings, "/" or spaces)` };
      }
      ids.push(item);
    }
    return { ok: true, preset: ids };
  }
  return {
    ok: false,
    error: `unknown preset ${JSON.stringify(value)}, expected "agentic", "all", "free" or a list of model ids`,
  };
}
