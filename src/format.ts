// Shared text formatting for the /kenari commands and the `kenari_status` tool.
// Model names are inert plain text; no user or gateway string reaches the terminal raw.

import { availableThinkingLevels } from "./catalog.ts";
import type { Balance, KenariModelSpec, PiModel, Quota, QuotaCoupon, QuotaWindow } from "./types.ts";

/** Whole Rupiah, rounded toward zero like kenari-cli's `micro_idr_to_rp`. */
export function microIdrToRp(micro: number): number {
  return Math.trunc(micro / 1_000_000);
}

function groupThousands(value: number): string {
  return Math.abs(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

export function formatRpWhole(rp: number): string {
  return `${rp < 0 ? "-" : ""}Rp ${groupThousands(rp)}`;
}

export function formatRp(micro: number): string {
  return formatRpWhole(microIdrToRp(micro));
}

export function formatUsdPerMillion(value: number): string {
  if (value === 0) return "free";
  const fixed = value >= 1 ? value.toFixed(2) : value.toFixed(3);
  return `$${fixed.replace(/\.?0+$/, "")}`;
}

export function modelCostSummary(model: PiModel): string {
  const cost = model.cost;
  const hasTiers = cost.tiers !== undefined && cost.tiers.length > 0;
  if (cost.input === 0 && cost.output === 0 && cost.cacheRead === 0 && cost.cacheWrite === 0 && !hasTiers) {
    return "free";
  }
  const parts = [`in ${formatUsdPerMillion(cost.input)}`, `out ${formatUsdPerMillion(cost.output)}`];
  if (cost.cacheRead > 0) parts.push(`cache ${formatUsdPerMillion(cost.cacheRead)}`);
  if (hasTiers) parts.push(`${cost.tiers?.length ?? 0} tier(s)`);
  return `${parts.join(" / ")} per 1M`;
}

/** Mask a key the way kenari-cli shows it: first 6 and last 4 characters. */
export function maskKey(key: string): string {
  if (key.length <= 12) return "…";
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

export function thinkingSummary(model: PiModel): string {
  if (!model.reasoning) return "no reasoning";
  const levels = availableThinkingLevels(model);
  return levels.length > 0 ? `thinking: ${levels.join(", ")}` : "reasoning";
}

export interface StatusInput {
  origin: string;
  keyMasked: string | null;
  keySource: string | null;
  preset: string;
  modelCount: number;
  snapshotAgeDays: number | null;
  snapshotSource: string;
  idrPerUsd: number | null;
  fxSource: string | null;
  balance: Balance | null;
  quota: Quota | null;
  warnings: string[];
  errors: string[];
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** Format a percentage with up to one decimal place, dropping a trailing `.0`. */
export function formatPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toString() : rounded.toFixed(1)}%`;
}

/** Percentage of a quota window still remaining, when enough data is present. */
export function windowPercentLeft(window: QuotaWindow): number | null {
  if (window.used_frac !== undefined && Number.isFinite(window.used_frac)) {
    return clampPercent((1 - window.used_frac) * 100);
  }
  if (window.budget_rp !== undefined && window.budget_rp > 0) {
    return clampPercent((window.remaining_rp / window.budget_rp) * 100);
  }
  const total = window.remaining_rp + window.used_rp;
  return total > 0 ? clampPercent((window.remaining_rp / total) * 100) : null;
}

/** Percentage of a coupon still remaining, when enough data is present. */
export function couponPercentLeft(coupon: QuotaCoupon): number | null {
  if (coupon.remaining_rp === undefined) return null;
  const total = coupon.remaining_rp + coupon.used_rp;
  return total > 0 ? clampPercent((coupon.remaining_rp / total) * 100) : null;
}

function percentSuffix(percent: number | null): string {
  return percent === null ? "" : ` (${formatPercent(percent)} left)`;
}

function windowLine(label: string, window: QuotaWindow): string {
  const budget = window.budget_rp !== undefined ? ` / ${formatRpWhole(window.budget_rp)}` : "";
  const resets = window.resets_at ? ` · resets ${window.resets_at}` : "";
  const percent = percentSuffix(windowPercentLeft(window));
  return `  ${label}: ${formatRpWhole(window.remaining_rp)} left${budget}${percent} · ${formatRpWhole(window.used_rp)} used${resets}`;
}

function couponLine(coupon: QuotaCoupon): string {
  const percent = percentSuffix(couponPercentLeft(coupon));
  const left = coupon.remaining_rp !== undefined ? `${formatRpWhole(coupon.remaining_rp)} left${percent} · ` : "";
  const scope = coupon.scope_models && coupon.scope_models.length > 0 ? ` · ${coupon.scope_models.join(", ")}` : "";
  return `  coupon ${coupon.name || "unnamed"}: ${left}${formatRpWhole(coupon.used_rp)} used${scope}${coupon.expires_at ? ` · expires ${coupon.expires_at}` : ""}`;
}

export function formatStatus(input: StatusInput): string[] {
  const lines: string[] = ["Kenari"];
  lines.push(`  gateway: ${input.origin}`);
  lines.push(`  key: ${input.keyMasked ?? "not set"}${input.keySource ? ` (${input.keySource})` : ""}`);
  if (input.idrPerUsd !== null) {
    lines.push(`  fx: 1 USD = Rp ${input.idrPerUsd.toLocaleString("en-US")}${input.fxSource ? ` (${input.fxSource})` : ""}`);
  }
  const age = input.snapshotAgeDays === null ? "" : `, ${input.snapshotAgeDays} day(s) old`;
  lines.push(`  models: ${input.modelCount} rendered · preset "${input.preset}" · snapshot ${input.snapshotSource}${age}`);
  if (input.balance) {
    lines.push(
      `  balance: ${formatRp(input.balance.available_micro_idr)} available · ${formatRp(input.balance.balance_micro_idr)} balance · ${formatRp(input.balance.reserved_micro_idr)} reserved`,
    );
  }
  if (input.quota) {
    if (input.quota.plan) {
      lines.push(`  plan: ${input.quota.plan.name || "unnamed"}`);
      const { five_hour: fiveHour, week, month } = input.quota.plan.windows;
      if (fiveHour) lines.push(windowLine("5h", fiveHour));
      if (week) lines.push(windowLine("week", week));
      if (month) lines.push(windowLine("month", month));
    }
    if (input.quota.coupon) lines.push(couponLine(input.quota.coupon));
  }
  for (const error of input.errors) lines.push(`  ! ${error}`);
  for (const warning of input.warnings) lines.push(`  warning: ${warning}`);
  return lines;
}

function apiTag(api: PiModel["api"]): string {
  if (api === "openai-completions") return "chat";
  if (api === "openai-responses") return "resp";
  return "msg";
}

export interface ModelRow {
  model: PiModel;
  spec: KenariModelSpec | null;
}

/** Column layout for the model table; long names are truncated, ids are never split. */
export function formatModelTable(rows: ModelRow[], now: number): string[] {
  if (rows.length === 0) return ["No Kenari models match the current preset."];
  const idWidth = Math.min(42, Math.max(...rows.map((row) => row.model.id.length)));
  const lines: string[] = [];
  for (const row of rows) {
    const model = row.model;
    const id = model.id.length > idWidth ? `${model.id.slice(0, idWidth - 1)}…` : model.id.padEnd(idWidth);
    const tags: string[] = [];
    const api = apiTag(model.api);
    tags.push(api);
    if (model.reasoning) tags.push("think");
    if (model.input.includes("image")) tags.push("vision");
    if (row.spec?.subscriberOnly) tags.push("subscriber");
    if (row.spec?.sunsetAt !== null && row.spec?.sunsetAt !== undefined) {
      const when = new Date(row.spec.sunsetAt * 1000).toISOString().slice(0, 10);
      tags.push(row.spec.sunsetAt <= now ? `sunset ${when}` : `sunset soon ${when}`);
    }
    lines.push(`  ${id}  ${tags.join(" ").padEnd(22)}  ${model.contextWindow.toLocaleString("en-US")} ctx · ${modelCostSummary(model)}`);
  }
  return lines;
}
