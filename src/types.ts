// Wire types for the Kenari gateway and the Pi provider schema.
// Kept dependency-free so the catalog renderer and tests run under plain Node.

export type JsonValue = string | number | boolean | null | undefined | JsonValue[] | JsonObject;

export interface JsonObject {
  [key: string]: JsonValue;
}

export interface ProviderCompat {
  supportsDeveloperRole?: boolean;
  supportsStore?: boolean;
  forceAdaptiveThinking?: boolean;
}

export type Protocol = "openai-chat" | "openai-responses" | "anthropic-messages";

export type PiApi = "openai-completions" | "openai-responses" | "anthropic-messages";

export type PiLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ThinkingLevelMap = Partial<Record<PiLevel, string | null>>;

export interface ModelCostTier {
  inputTokensAbove: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: ModelCostTier[];
}

export interface PiModel {
  id: string;
  name: string;
  api: PiApi;
  provider: string;
  baseUrl: string;
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  input: ("text" | "image")[];
  cost: ModelCost;
  contextWindow: number;
  maxTokens: number;
  compat?: ProviderCompat;
}

export type PresetName = "agentic" | "all" | "free";

export type Preset = PresetName | string[];

export interface PriceTier {
  aboveInputTokens: number;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
}

export interface Price {
  free: boolean;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  tiers: PriceTier[];
}

export interface KenariReasoning {
  supported: boolean | null;
  /** `null` = the gateway published nothing, a list (possibly empty) = published. */
  efforts: string[] | null;
  toggle: boolean | null;
}

export interface KenariModelSpec {
  id: string;
  name: string | null;
  ownedBy: string | null;
  contextWindow: number | null;
  maxTokens: number | null;
  endpoints: string[];
  toolCall: boolean | null;
  reasoning: KenariReasoning;
  protocols: Protocol[];
  protocolsInferred: boolean;
  price: Price | null;
  sunsetAt: number | null;
  subscriberOnly: boolean;
  takesImages: boolean;
}

// Account endpoints (`GET /v1/account/balance`, `/v1/account/quota`).
export interface Balance {
  balance_micro_idr: number;
  reserved_micro_idr: number;
  available_micro_idr: number;
  currency?: string;
}

export interface QuotaWindow {
  used_rp: number;
  remaining_rp: number;
  resets_at: string;
  budget_rp?: number;
  used_frac?: number;
}

export interface QuotaPlan {
  name: string;
  windows: {
    five_hour?: QuotaWindow;
    week?: QuotaWindow;
    month?: QuotaWindow;
  };
}

export interface QuotaCoupon {
  name: string;
  used_rp: number;
  remaining_rp?: number;
  expires_at: string;
  scope_models?: string[];
}

export interface Quota {
  plan: QuotaPlan | null;
  coupon: QuotaCoupon | null;
  alert_pct?: number;
}
