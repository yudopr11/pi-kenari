// Kenari gateway client: catalog, account balance/quota and FX lookup.
//
// Mirrors kenari-cli's `crates/kenari-core/src/gateway.rs` behaviour: JSON only,
// no redirects, bearer key when present, short redacted error details and the two
// documented 403 codes that mean "key is fine but restricted".

import { parseCatalog } from "./catalog.ts";
import type { ParseCatalogResult } from "./catalog.ts";
import type { Balance, JsonObject, JsonValue, Quota, QuotaCoupon, QuotaPlan, QuotaWindow } from "./types.ts";
import { isRecord, parseWholeNumber } from "./catalog.ts";

export type GatewayErrorKind = "unauthorized" | "restricted" | "http" | "network" | "shape";

export interface GatewayError extends Error {
  readonly kind: GatewayErrorKind;
  readonly status: number | undefined;
}

export const GatewayError = class GatewayError extends Error {
  readonly kind: GatewayErrorKind;
  readonly status: number | undefined;

  constructor(kind: GatewayErrorKind, message: string, status?: number) {
    super(message);
    this.name = "GatewayError";
    this.kind = kind;
    this.status = status;
  }
};

export interface GatewayOptions {
  origin: string;
  key: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface CliLoginGrant {
  key: string;
  prefix?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DETAIL_CAP = 200;
const KEYS_URL = "https://kenari.id/keys";
const ER_API_URL = "https://open.er-api.com/v6/latest/USD";
const FRANKFURTER_URL = "https://api.frankfurter.dev/v1/latest?base=USD&symbols=IDR";

function causeOf(cause: unknown): string {
  if (cause instanceof Error) {
    const nested = (cause as Error & { cause?: unknown }).cause;
    if (nested instanceof Error && nested.message) return nested.message;
    return cause.message;
  }
  return String(cause);
}

/** Drop long token-like runs, then cap at 200 chars, like kenari-cli's `redact_capped`. */
export function redactCapped(text: string, cap: number = DETAIL_CAP): string {
  const redacted = text.replace(/[A-Za-z0-9_\-.]{24,}/g, "[redacted]");
  return redacted.length > cap ? `${redacted.slice(0, cap)}…` : redacted;
}

const CLI_KEY_RE = /^kn-[A-Za-z0-9_-]{8,}$/;

/** Same shape check as kenari-cli's `ApiKey::parse`: `kn-` plus 8+ [A-Za-z0-9_-]. */
export function isKenariKey(value: JsonValue): value is string {
  return typeof value === "string" && CLI_KEY_RE.test(value);
}

/** Redacted `: detail` suffix for a failed login exchange (same rules as kenari-cli). */
function parseExchangeErrorDetail(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return "";
  let raw = trimmed;
  try {
    const parsed: JsonValue = JSON.parse(bodyText);
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string") {
      const message = parsed.error.message.trim();
      if (message) raw = message;
    }
  } catch {
    // Plain-text error body; use it as-is.
  }
  return `: ${redactCapped(raw)}`;
}

function parseCliLoginGrant(parsed: JsonValue, status: number): CliLoginGrant {
  if (!isRecord(parsed)) {
    throw new GatewayError("shape", "Kenari login response is not a JSON object", status);
  }
  const key = typeof parsed.key === "string" ? parsed.key.trim() : "";
  if (!isKenariKey(key)) {
    throw new GatewayError("shape", `Kenari returned a key that does not look right. Create one at ${KEYS_URL}`, status);
  }
  const grant: CliLoginGrant = { key };
  if (typeof parsed.prefix === "string" && parsed.prefix.trim().length > 0) grant.prefix = parsed.prefix.trim();
  return grant;
}

function validateResponse(status: number, bodyText: string, what: string): void {
  if (status >= 200 && status < 300) return;
  let parsed: JsonObject | null = null;
  try {
    const value: JsonValue = JSON.parse(bodyText);
    if (isRecord(value)) parsed = value;
  } catch {
    parsed = null;
  }
  const errorField = parsed && isRecord(parsed.error) ? parsed.error : null;
  const errorCode = errorField && typeof errorField.code === "string" ? errorField.code : null;
  if (status === 403 && what === "account" && (errorCode === "restricted_key_not_allowed" || errorCode === "shared_key_not_allowed")) {
    const kind = errorCode.startsWith("shared") ? "shared" : "restricted";
    throw new GatewayError(
      "restricted",
      `this is a ${kind} key, which cannot read account details. Use an unrestricted key from your own account: ${KEYS_URL}`,
      status,
    );
  }
  if (status === 401 || status === 403) {
    throw new GatewayError("unauthorized", `Kenari rejected the API key (HTTP ${status}). Check KENARI_API_KEY or run /login kenari.`, status);
  }
  const rawDetail = errorField && typeof errorField.message === "string" ? errorField.message.trim() : "";
  const detail = rawDetail.length > 0 ? `: ${redactCapped(rawDetail)}` : "";
  const hint =
    status === 429 || status >= 500
      ? "Try again in a minute, or run /kenari status."
      : "Check the gateway and your key with: /kenari status.";
  throw new GatewayError("http", `Kenari ${what} error (HTTP ${status})${detail}. ${hint}`, status);
}

export interface Gateway {
  readonly origin: string;
  getJson(path: string, what: string, signal?: AbortSignal): Promise<JsonObject>;
  exchangeCliCode(code: string, verifier: string, signal?: AbortSignal): Promise<CliLoginGrant>;
  catalog(signal?: AbortSignal): Promise<ParseCatalogResult>;
  balance(signal?: AbortSignal): Promise<Balance>;
  quota(signal?: AbortSignal): Promise<Quota>;
}

export const Gateway = class Gateway {
  readonly origin: string;
  private readonly key: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GatewayOptions) {
    this.origin = options.origin.replace(/\/+$/, "");
    this.key = options.key;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getJson(path: string, what: string, signal?: AbortSignal): Promise<JsonObject> {
    if (signal?.aborted) throw new GatewayError("network", "Kenari request cancelled");
    const headers = this.key
      ? { accept: "application/json", authorization: `Bearer ${this.key}` }
      : { accept: "application/json" };
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.origin}${path}`, {
        method: "GET",
        headers,
        redirect: "error",
        signal: requestSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw new GatewayError("network", "Kenari request cancelled");
      if (timeout.aborted) throw new GatewayError("network", `Kenari ${what} timed out after ${this.timeoutMs / 1000}s.`);
      throw new GatewayError("network", `cannot reach ${this.origin}: ${causeOf(error)}`);
    }
    let bodyText: string;
    try {
      bodyText = await response.text();
    } catch (error) {
      if (signal?.aborted) throw new GatewayError("network", "Kenari request cancelled");
      if (timeout.aborted) throw new GatewayError("network", `Kenari ${what} timed out after ${this.timeoutMs / 1000}s.`);
      throw new GatewayError("network", `cannot read Kenari ${what} response: ${causeOf(error)}`);
    }
    validateResponse(response.status, bodyText, what);
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw new GatewayError("shape", `Kenari ${what} response is not valid JSON`, response.status);
    }
    if (!isRecord(parsed)) {
      throw new GatewayError("shape", `Kenari ${what} response is not a JSON object`, response.status);
    }
    return parsed;
  }

  /** Exchange a browser-login code + PKCE verifier for a Kenari API key. */
  async exchangeCliCode(code: string, verifier: string, signal?: AbortSignal): Promise<CliLoginGrant> {
    if (signal?.aborted) throw new Error("Login cancelled");
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let status: number;
    let bodyText: string;
    try {
      const response = await this.fetchImpl(`${this.origin}/api/cli-auth/token`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ code, verifier }),
        redirect: "error",
        signal: requestSignal,
      });
      status = response.status;
      bodyText = await response.text();
    } catch (error) {
      if (signal?.aborted) throw new Error("Login cancelled");
      if (timeout.aborted) {
        throw new GatewayError(
          "network",
          `Kenari login timed out after ${this.timeoutMs / 1000}s. Run /login kenari again.`,
        );
      }
      throw new GatewayError("network", `cannot reach ${this.origin}: ${causeOf(error)}`);
    }
    if (signal?.aborted) throw new Error("Login cancelled");
    if (status < 200 || status >= 300) {
      const detail = parseExchangeErrorDetail(bodyText);
      throw new GatewayError("http", `login failed (HTTP ${status})${detail}. Run /login kenari again.`, status);
    }
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw new GatewayError("shape", "Kenari login response is not valid JSON", status);
    }
    return parseCliLoginGrant(parsed, status);
  }

  async catalog(signal?: AbortSignal): Promise<ParseCatalogResult> {
    const body = await this.getJson("/v1/models", "catalog", signal);
    try {
      return parseCatalog(body);
    } catch (error) {
      throw new GatewayError("shape", (error as Error).message);
    }
  }

  async balance(signal?: AbortSignal): Promise<Balance> {
    const body = await this.getJson("/v1/account/balance", "account", signal);
    return parseBalance(body);
  }

  async quota(signal?: AbortSignal): Promise<Quota> {
    const body = await this.getJson("/v1/account/quota", "account", signal);
    return parseQuota(body);
  }
};

export function parseBalance(body: JsonObject): Balance {
  const balance = parseWholeNumber(body.balance_micro_idr);
  const reserved = parseWholeNumber(body.reserved_micro_idr) ?? 0;
  const available = parseWholeNumber(body.available_micro_idr);
  if (balance === null && available === null) {
    throw new GatewayError("shape", "Kenari balance response did not include balance_micro_idr");
  }
  const currency = typeof body.currency === "string" ? body.currency : undefined;
  const result: Balance = {
    balance_micro_idr: balance ?? 0,
    reserved_micro_idr: reserved,
    available_micro_idr: available ?? Math.max(0, (balance ?? 0) - reserved),
  };
  if (currency) result.currency = currency;
  return result;
}

function parseWindow(value: JsonValue): QuotaWindow | null {
  if (!isRecord(value)) return null;
  const used = parseWholeNumber(value.used_rp);
  const remaining = parseWholeNumber(value.remaining_rp);
  const resetsAt = typeof value.resets_at === "string" ? value.resets_at : "";
  if (used === null && remaining === null) return null;
  const budget = parseWholeNumber(value.budget_rp);
  const frac = typeof value.used_frac === "number" && Number.isFinite(value.used_frac) ? value.used_frac : undefined;
  const result: QuotaWindow = {
    used_rp: used ?? 0,
    remaining_rp: remaining ?? Math.max(0, (budget ?? 0) - (used ?? 0)),
    resets_at: resetsAt,
  };
  if (budget !== null) result.budget_rp = budget;
  if (frac !== undefined) result.used_frac = frac;
  return result;
}

function parsePlan(value: JsonValue): QuotaPlan | null {
  if (!isRecord(value)) return null;
  const name = typeof value.name === "string" ? value.name : "";
  const windowsRaw = isRecord(value.windows) ? value.windows : {};
  const windows: QuotaPlan["windows"] = {};
  for (const key of ["five_hour", "week", "month"] as const) {
    const window = parseWindow(windowsRaw[key]);
    if (window) windows[key] = window;
  }
  return { name, windows };
}

function parseCoupon(value: JsonValue): QuotaCoupon | null {
  if (!isRecord(value)) return null;
  const name = typeof value.name === "string" ? value.name : "";
  const used = parseWholeNumber(value.used_rp) ?? 0;
  const remaining = parseWholeNumber(value.remaining_rp);
  const expiresAt = typeof value.expires_at === "string" ? value.expires_at : "";
  const scope = Array.isArray(value.scope_models)
    ? value.scope_models.filter((item): item is string => typeof item === "string")
    : undefined;
  const result: QuotaCoupon = {
    name,
    used_rp: used,
    expires_at: expiresAt,
  };
  if (remaining !== null) result.remaining_rp = remaining;
  if (scope && scope.length > 0) result.scope_models = scope;
  return result;
}

export function parseQuota(body: JsonObject): Quota {
  const alertRaw = parseWholeNumber(body.alert_pct);
  const alertPct = alertRaw !== null && alertRaw <= 100 ? alertRaw : undefined;
  const result: Quota = {
    plan: parsePlan(body.plan),
    coupon: parseCoupon(body.coupon),
  };
  if (alertPct !== undefined) result.alert_pct = alertPct;
  return result;
}

export interface FxRate {
  idrPerUsd: number;
  source: string;
}

async function fetchJsonObject(url: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<JsonObject | null> {
  if (signal?.aborted) return null;
  const timeout = AbortSignal.timeout(8_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: requestSignal,
    });
    if (!response.ok) {
      const body = response.body;
      if (body !== null) {
        try {
          await body.cancel();
        } catch {
          // Nothing else to do with a failed response body.
        }
      }
      return null;
    }
    const value = (await response.json()) as JsonValue;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function parsePlausibleRate(value: JsonValue): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1000 || value > 1_000_000) return null;
  return Math.round(value * 100) / 100;
}

/** Live USD→IDR rate from open.er-api.com, then frankfurter.dev. `null` when both fail. */
export async function fetchIdrPerUsd(fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<FxRate | null> {
  if (signal?.aborted) return null;
  const erApi = await fetchJsonObject(ER_API_URL, fetchImpl, signal);
  const erRates = erApi && isRecord(erApi.rates) ? erApi.rates : null;
  const er = parsePlausibleRate(erRates?.IDR);
  if (er !== null) return { idrPerUsd: er, source: "open.er-api.com" };
  if (signal?.aborted) return null;

  const frankfurter = await fetchJsonObject(FRANKFURTER_URL, fetchImpl, signal);
  const frankRates = frankfurter && isRecord(frankfurter.rates) ? frankfurter.rates : null;
  const frank = parsePlausibleRate(frankRates?.IDR);
  if (frank !== null) return { idrPerUsd: frank, source: "frankfurter.dev" };

  return null;
}
