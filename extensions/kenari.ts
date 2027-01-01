// Pi extension entry: registers the native Kenari provider and the /kenari command.

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { PROVIDER_ID, isValidModelId, parsePreset } from "../src/catalog.ts";
import type { ModelRow, StatusInput } from "../src/format.ts";
import { formatModelTable, formatRp, formatStatus, maskKey, modelCostSummary, thinkingSummary } from "../src/format.ts";
import { GatewayError } from "../src/gateway.ts";
import { createKenariRuntime } from "../src/provider.ts";
import type { KenariRuntime } from "../src/provider.ts";
import { SERVER_TOOLS, SERVER_TOOL_NAMES, normalizeServerToolName } from "../src/server-tools.ts";
import type { ServerToolName } from "../src/server-tools.ts";
import type { Balance, JsonValue, Preset, Quota } from "../src/types.ts";

const USAGE = [
  "/kenari — status, balance and quota",
  "/kenari models [filter] — list the rendered Kenari models",
  "/kenari refresh — fetch the live catalog and IDR/USD rate now",
  "/kenari preset [agentic|all|free|id,id,…] — show or change the model preset",
  "/kenari tools [name,name|all|none] — show or choose Kenari server tools (default: none)",
  "/kenari balance — account balance only",
  "/kenari quota — plan and coupon quota only",
  "/kenari help — this text",
  "",
  "Config: ~/.pi/agent/kenari.json (preset, serverTools, idrPerUsd, origin)",
  "Env: KENARI_API_KEY, KENARI_IDR_PER_USD, KENARI_BASE_URL, KENARI_ALLOW_HTTP=1",
].join("\n");

const SUBCOMMANDS = ["status", "models", "refresh", "preset", "tools", "balance", "quota", "help"];
const PRESETS = ["agentic", "all", "free"];

function presetLabel(preset: Preset): string {
  return Array.isArray(preset) ? preset.join(",") : preset;
}

interface CommandKeyInfo {
  key: string;
  source: string;
}

function keySourceLabel(source: string | null): string | null {
  if (source === "credential") return "stored credential";
  if (source === "OAuth") return "browser login";
  return source;
}

/** Resolve the active key through Pi's registry (stored browser/API key first, then env/secrets). */
async function resolveCommandKey(runtime: KenariRuntime, ctx: ExtensionCommandContext): Promise<CommandKeyInfo | null> {
  try {
    const auth = await ctx.modelRegistry.getProviderAuth(PROVIDER_ID);
    const key = auth?.auth.apiKey?.trim();
    if (auth && key) return { key, source: auth.source ?? "credential" };
  } catch {
    // Fall back to the extension's own env/secrets lookup.
  }
  const fallback = runtime.keyInfo();
  return fallback ? { key: fallback.key, source: fallback.source } : null;
}

async function collectStatus(runtime: KenariRuntime, network: boolean, keyInfo: CommandKeyInfo | null): Promise<StatusInput> {
  const state = runtime.state;
  const now = Date.now();
  const errors: string[] = [];
  let balance: Balance | null = null;
  let quota: Quota | null = null;

  if (network) {
    const gateway = keyInfo ? runtime.gateway(keyInfo.key) : null;
    if (!gateway) {
      errors.push("No API key: set KENARI_API_KEY, add it to ~/.pi/agent/secrets.json, or run /login kenari.");
    } else {
      try {
        balance = await gateway.balance();
      } catch (error) {
        errors.push(`balance: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        quota = await gateway.quota();
      } catch (error) {
        if (!(error instanceof GatewayError && error.kind === "restricted" && errors.some((line) => line.includes("cannot read account details")))) {
          errors.push(`quota: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
  if (state.lastError) errors.push(`last refresh: ${state.lastError}`);

  return {
    origin: state.config.origin,
    keyMasked: keyInfo ? maskKey(keyInfo.key) : null,
    keySource: keySourceLabel(keyInfo?.source ?? null),
    preset: presetLabel(state.config.preset),
    modelCount: state.models.length,
    snapshotAgeDays: state.snapshotFetchedAt > 0 ? Math.max(0, Math.floor((now / 1000 - state.snapshotFetchedAt) / 86400)) : null,
    snapshotSource: state.snapshotSource,
    idrPerUsd: state.idrPerUsd,
    fxSource: state.fxSource,
    balance,
    quota,
    warnings: state.warnings,
    errors,
  };
}

async function showStatus(runtime: KenariRuntime, ctx: ExtensionCommandContext): Promise<void> {
  const keyInfo = await resolveCommandKey(runtime, ctx);
  const input = await collectStatus(runtime, true, keyInfo);
  ctx.ui.notify(formatStatus(input).join("\n"), input.errors.length > 0 && input.balance === null ? "warning" : "info");
}

async function showModels(runtime: KenariRuntime, ctx: ExtensionCommandContext, filter: string): Promise<void> {
  const state = runtime.state;
  const needle = filter.trim().toLowerCase();
  const specs = new Map(state.specs.map((spec) => [spec.id, spec]));
  const rows: ModelRow[] = state.models
    .filter((model) => needle.length === 0 || model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle))
    .map((model) => ({ model, spec: specs.get(model.id) ?? null }));
  const header = `Kenari models: ${rows.length} of ${state.models.length} · preset "${presetLabel(state.config.preset)}" · ${state.snapshotSource} snapshot`;
  const lines = [header, ...formatModelTable(rows, Math.floor(Date.now() / 1000))];
  if (rows.length > 0 && rows.length <= 4) {
    lines.push("");
    for (const row of rows) lines.push(`  ${row.model.id}: ${thinkingSummary(row.model)} · ${modelCostSummary(row.model)}`);
  }
  ctx.ui.notify(lines.join("\n"), "info");
}

async function handlePreset(runtime: KenariRuntime, ctx: ExtensionCommandContext, raw: string): Promise<void> {
  const value = raw.trim();
  if (value.length === 0) {
    ctx.ui.notify(
      `Kenari preset: "${presetLabel(runtime.state.config.preset)}" (${runtime.state.models.length} models)\nPresets: agentic (tools + non-sunset), all (every chat model), free (free models), or a comma-separated id list.`,
      "info",
    );
    return;
  }
  const parts = value.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  const candidate: JsonValue = parts.length === 1 ? parts[0] : parts;
  const parsed = parsePreset(candidate);
  if (!parsed.ok) {
    ctx.ui.notify(`Kenari preset: ${parsed.error}`, "error");
    return;
  }
  if (Array.isArray(parsed.preset)) {
    const known = new Set(runtime.state.specs.map((spec) => spec.id));
    const missing = parsed.preset.filter((id) => !isValidModelId(id) || !known.has(id));
    if (missing.length > 0) {
      ctx.ui.notify(`Kenari preset: unknown model id(s): ${missing.join(", ")}. Run /kenari models to see ids.`, "error");
      return;
    }
  }
  const file = await runtime.setPreset(parsed.preset);
  const outcome = await runtime.refresh(ctx.modelRegistry, false, true);
  if (!outcome.ok) {
    ctx.ui.notify(`Kenari preset saved to ${file}, but applying it failed: ${outcome.error ?? "unknown error"}`, "warning");
    return;
  }
  ctx.ui.notify(`Kenari preset set to "${presetLabel(parsed.preset)}": ${runtime.state.models.length} model(s) in ${file}`, "info");
}

async function handleTools(runtime: KenariRuntime, ctx: ExtensionCommandContext, raw: string): Promise<void> {
  const value = raw.trim();
  if (value.length === 0) {
    const enabled = new Set(runtime.state.config.serverTools);
    const lines = [
      `Kenari server tools: ${enabled.size > 0 ? [...enabled].join(", ") : "none (default)"}`,
      "Available:",
      ...SERVER_TOOLS.map(
        (tool) => `  ${enabled.has(tool.name) ? "[on]" : "[off]"} kenari:${tool.name} (${tool.billing}) — ${tool.description}`,
      ),
      "Set with: /kenari tools <name,name|all|none>",
    ];
    ctx.ui.notify(lines.join("\n"), "info");
    return;
  }
  const parts = value.split(/[,\s]+/).filter((part) => part.length > 0);
  let names: ServerToolName[];
  if (parts.length === 1 && parts[0]?.toLowerCase() === "none") {
    names = [];
  } else if (parts.length === 1 && parts[0]?.toLowerCase() === "all") {
    names = [...SERVER_TOOL_NAMES];
  } else {
    const invalid: string[] = [];
    const selected: ServerToolName[] = [];
    for (const part of parts) {
      const name = normalizeServerToolName(part);
      if (name === null) invalid.push(part);
      else if (!selected.includes(name)) selected.push(name);
    }
    if (invalid.length > 0) {
      ctx.ui.notify(`Kenari server tools: unknown tool(s): ${invalid.join(", ")}. Run /kenari tools to see names.`, "error");
      return;
    }
    names = selected;
  }
  const file = await runtime.setServerTools(names);
  ctx.ui.notify(
    names.length > 0 ? `Kenari server tools enabled: ${names.join(", ")} (saved to ${file})` : `Kenari server tools disabled (saved to ${file})`,
    "info",
  );
}

async function handleBalance(runtime: KenariRuntime, ctx: ExtensionCommandContext): Promise<void> {
  const keyInfo = await resolveCommandKey(runtime, ctx);
  const gateway = keyInfo ? runtime.gateway(keyInfo.key) : null;
  if (!gateway) {
    ctx.ui.notify("No Kenari API key: set KENARI_API_KEY, add it to ~/.pi/agent/secrets.json, or run /login kenari.", "warning");
    return;
  }
  try {
    const balance = await gateway.balance();
    ctx.ui.notify(
      `Kenari balance: ${formatRp(balance.available_micro_idr)} available · ${formatRp(balance.balance_micro_idr)} balance · ${formatRp(balance.reserved_micro_idr)} reserved`,
      "info",
    );
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}

async function handleQuota(runtime: KenariRuntime, ctx: ExtensionCommandContext): Promise<void> {
  const keyInfo = await resolveCommandKey(runtime, ctx);
  const input = await collectStatus(runtime, false, keyInfo);
  const gateway = keyInfo ? runtime.gateway(keyInfo.key) : null;
  if (!gateway) {
    ctx.ui.notify("No Kenari API key: set KENARI_API_KEY, add it to ~/.pi/agent/secrets.json, or run /login kenari.", "warning");
    return;
  }
  try {
    const quota = await gateway.quota();
    ctx.ui.notify(formatStatus({ ...input, quota, balance: null, warnings: [] }).filter((line) => !line.includes("balance:")).join("\n"), "info");
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}

async function handleRefresh(runtime: KenariRuntime, ctx: ExtensionCommandContext): Promise<void> {
  ctx.ui.notify("Kenari: refreshing catalog…", "info");
  const outcome = await runtime.refresh(ctx.modelRegistry, true, true);
  if (!outcome.ok) {
    ctx.ui.notify(`Kenari refresh failed: ${outcome.error ?? "unknown error"}`, "error");
    return;
  }
  const state = runtime.state;
  const rate = state.idrPerUsd !== null ? ` · 1 USD = Rp ${state.idrPerUsd.toLocaleString("en-US")}` : "";
  ctx.ui.notify(`Kenari catalog refreshed: ${state.models.length} model(s) · preset "${presetLabel(state.config.preset)}"${rate}`, "info");
  for (const warning of state.warnings.slice(0, 5)) ctx.ui.notify(`Kenari warning: ${warning}`, "warning");
}

function completions(prefix: string, runtime: KenariRuntime) {
  const trimmed = prefix.trimStart();
  const space = trimmed.indexOf(" ");
  if (space === -1) {
    const matches = SUBCOMMANDS.filter((name) => name.startsWith(trimmed));
    return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
  }
  const head = trimmed.slice(0, space);
  const rest = trimmed.slice(space + 1);
  if (head === "preset" && !rest.includes(",")) {
    const ids = runtime.state.models.map((model) => model.id).filter((id) => id.startsWith(rest));
    const options = [...PRESETS.filter((preset) => preset.startsWith(rest)), ...ids.slice(0, 30)];
    return options.length > 0 ? options.map((value) => ({ value, label: value })) : null;
  }
  if (head === "tools" && !rest.includes(",")) {
    const options = ["all", "none", ...SERVER_TOOL_NAMES].filter((name) => name.startsWith(rest));
    return options.length > 0 ? options.map((value) => ({ value, label: value })) : null;
  }
  return null;
}

export default function kenariExtension(pi: ExtensionAPI): void {
  const runtime = createKenariRuntime();
  pi.registerProvider(runtime.provider);

  pi.on("session_start", (_event, ctx) => {
    if (runtime.state.lastError !== null) {
      ctx.ui.notify(`Kenari: ${runtime.state.lastError}`, "warning");
    }
  });

  pi.registerCommand("kenari", {
    description: "Kenari provider: status, models, refresh, preset",
    getArgumentCompletions: (prefix) => completions(prefix, runtime),
    handler: async (rawArgs, ctx) => {
      const args = rawArgs.trim();
      if (args.length === 0 || args === "status") {
        await showStatus(runtime, ctx);
        return;
      }
      const space = args.indexOf(" ");
      const head = (space === -1 ? args : args.slice(0, space)).toLowerCase();
      const rest = space === -1 ? "" : args.slice(space + 1);
      if (head === "models") {
        await showModels(runtime, ctx, rest);
      } else if (head === "refresh") {
        await handleRefresh(runtime, ctx);
      } else if (head === "preset") {
        await handlePreset(runtime, ctx, rest);
      } else if (head === "tools") {
        await handleTools(runtime, ctx, rest);
      } else if (head === "balance") {
        await handleBalance(runtime, ctx);
      } else if (head === "quota") {
        await handleQuota(runtime, ctx);
      } else if (head === "help") {
        ctx.ui.notify(USAGE, "info");
      } else {
        ctx.ui.notify(`Unknown /kenari subcommand "${head}".\n${USAGE}`, "warning");
      }
    },
  });
}

export { PROVIDER_ID, parsePreset };
export type { KenariRuntime };
