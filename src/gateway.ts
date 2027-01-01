// Kenari gateway client: catalog, account balance/quota and FX lookup.
//
// Mirrors kenari-cli's `crates/kenari-core/src/gateway.rs` behaviour: JSON only,
// no redirects, bearer key when present, short redacted error details and the two
// documented 403 codes that mean "key is fine but restricted".

import { parseCatalog } from "./catalog.ts";
import type { ParseCatalogResult } from "./catalog.ts";
import type { Balance, Quota, QuotaCoupon, QuotaPlan, QuotaWindow } from "./types.ts";
import { isRecord, parseWholeNumber } from "./catalog.ts";

export type GatewayErrorKind = "unauthorized" | "restricted" | "http" | "network" | "shape";

export class GatewayError extends Error {
  readonly kind: GatewayErrorKind;
  readonly status: number | undefined;

  constructor(kind: GatewayErrorKind, message: string, status?: number) {
    super(message);
    this.name = "GatewayError";
    this.kind = kind;
    this.status = status;
  }
}

export interface GatewayOptions {
  origin: string;
  key: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DETAIL_CAP = 200;
const KEYS_URL = "https://kenari.id/keys";

function causeOf(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return cause.message;
    return error.message;
  }
  return String(error);
}

/** Drop long token-like runs, then cap at 200 chars, like kenari-cli's `redact_capped`. */
export function redactCapped(text: string, cap: number = DETAIL_CAP): string {
  const redacted = text.replace(/[A-Za-z0-9_\-.]{24,}/g, "[redacted]");
  return redacted.length > cap ? `${redacted.slice(0, cap)}…` : redacted;
}

function checkResponse(status: number, bodyText: string, what: string): void {
  if (status >= 200 && status < 300) return;
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(bodyText);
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

export class Gateway {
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

  async getJson(path: string, what: string): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.key) headers.authorization = `Bearer ${this.key}`;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.origin}${path}`, {
        method: "GET",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new GatewayError("network", `cannot reach ${this.origin}: ${causeOf(error)}`);
    }
    let bodyText: string;
    try {
      bodyText = await response.text();
    } catch (error) {
      throw new GatewayError("network", `cannot read Kenari ${what} response: ${causeOf(error)}`);
    }
    checkResponse(response.status, bodyText, what);
    let parsed: unknown;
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

  async catalog(): Promise<ParseCatalogResult> {
    const body = await this.getJson("/v1/models", "catalog");
    try {
      return parseCatalog(body);
    } catch (error) {
      throw new GatewayError("shape", (error as Error).message);
    }
  }

  async balance(): Promise<Balance> {
    const body = await this.getJson("/v1/account/balance", "account");
    return parseBalance(body);
  }

  async quota(): Promise<Quota> {
    const body = await this.getJson("/v1/account/quota", "account");
    return parseQuota(body);
  }
}

export function parseBalance(body: Record<string, unknown>): Balance {
  const balance = parseWholeNumber(body.balance_micro_idr);
  const reserved = parseWholeNumber(body.reserved_micro_idr) ?? 0;
  const available = parseWholeNumber(body.available_micro_idr);
  if (balance === null && available === null) {
    throw new GatewayError("shape", "Kenari balance response did not include balance_micro_idr");
  }
  const currency = typeof body.currency === "string" ? body.currency : undefined;
  return {
    balance_micro_idr: balance ?? 0,
    reserved_micro_idr: reserved,
    available_micro_idr: available ?? Math.max(0, (balance ?? 0) - reserved),
    ...(currency ? { currency } : {}),
  };
}

function parseWindow(value: unknown): QuotaWindow | null {
  if (!isRecord(value)) return null;
  const used = parseWholeNumber(value.used_rp);
  const remaining = parseWholeNumber(value.remaining_rp);
  const resetsAt = typeof value.resets_at === "string" ? value.resets_at : "";
  if (used === null && remaining === null) return null;
  const budget = parseWholeNumber(value.budget_rp);
  const frac = typeof value.used_frac === "number" && Number.isFinite(value.used_frac) ? value.used_frac : undefined;
  return {
    used_rp: used ?? 0,
    remaining_rp: remaining ?? Math.max(0, (budget ?? 0) - (used ?? 0)),
    resets_at: resetsAt,
    ...(budget !== null ? { budget_rp: budget } : {}),
    ...(frac !== undefined ? { used_frac: frac } : {}),
  };
}

function parsePlan(value: unknown): QuotaPlan | null {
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

function parseCoupon(value: unknown): QuotaCoupon | null {
  if (!isRecord(value)) return null;
  const name = typeof value.name === "string" ? value.name : "";
  const used = parseWholeNumber(value.used_rp) ?? 0;
  const remaining = parseWholeNumber(value.remaining_rp);
  const expiresAt = typeof value.expires_at === "string" ? value.expires_at : "";
  const scope = Array.isArray(value.scope_models)
    ? value.scope_models.filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    name,
    used_rp: used,
    ...(remaining !== null ? { remaining_rp: remaining } : {}),
    expires_at: expiresAt,
    ...(scope && scope.length > 0 ? { scope_models: scope } : {}),
  };
}

export function parseQuota(body: Record<string, unknown>): Quota {
  const alertRaw = parseWholeNumber(body.alert_pct);
  const alertPct = alertRaw !== null && alertRaw <= 100 ? alertRaw : undefined;
  return {
    plan: parsePlan(body.plan),
    coupon: parseCoupon(body.coupon),
    ...(alertPct !== undefined ? { alert_pct: alertPct } : {}),
  };
}

export interface FxRate {
  idrPerUsd: number;
  source: string;
}

async function fetchJsonObject(url: string, fetchImpl: typeof fetch): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const value: unknown = await response.json();
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function plausibleRate(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1000 || value > 1_000_000) return null;
  return Math.round(value * 100) / 100;
}

/** Live USD→IDR rate from open.er-api.com, then frankfurter.dev. `null` when both fail. */
export async function fetchIdrPerUsd(fetchImpl: typeof fetch = fetch): Promise<FxRate | null> {
  const erApi = await fetchJsonObject("https://open.er-api.com/v6/latest/USD", fetchImpl);
  const erRates = erApi && isRecord(erApi.rates) ? erApi.rates : null;
  const er = plausibleRate(erRates?.IDR);
  if (er !== null) return { idrPerUsd: er, source: "open.er-api.com" };

  const frankfurter = await fetchJsonObject("https://api.frankfurter.dev/v1/latest?base=USD&symbols=IDR", fetchImpl);
  const frankRates = frankfurter && isRecord(frankfurter.rates) ? frankfurter.rates : null;
  const frank = plausibleRate(frankRates?.IDR);
  if (frank !== null) return { idrPerUsd: frank, source: "frankfurter.dev" };

  return null;
}
