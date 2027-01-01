// Kenari server tools: tools Kenari's gateway runs inside a chat request.
// The user opts in per tool via `kenari.json` → `"serverTools"` or `/kenari tools`.
// Disabled by default; paid tools are billed per call by Kenari.

import { isRecord } from "./catalog.ts";
import type { JsonObject, JsonValue } from "./types.ts";

export const SERVER_TOOL_PREFIX = "kenari:";

export const SERVER_TOOL_NAMES = [
  "web_search",
  "web_fetch",
  "x_search",
  "datetime",
  "hitung-ppn",
  "rupiah-terbilang",
  "hari-libur",
  "hari-kerja",
  "jadwal-salat",
  "kode-pos",
  "baca-qris",
  "kurs-mata-uang",
  "kode-bank",
] as const;

export type ServerToolName = (typeof SERVER_TOOL_NAMES)[number];

export interface ServerToolInfo {
  name: ServerToolName;
  billing: "paid" | "free";
  description: string;
}

export const SERVER_TOOLS: readonly ServerToolInfo[] = [
  { name: "web_search", billing: "paid", description: "search the web; returns titles, URLs and snippets" },
  { name: "web_fetch", billing: "paid", description: "fetch one page; returns text and links" },
  { name: "x_search", billing: "paid", description: "search live X posts; returns a short answer with sources" },
  { name: "datetime", billing: "free", description: "current date and time (optional IANA timezone, default Asia/Jakarta)" },
  { name: "hitung-ppn", billing: "free", description: "calculate Indonesian 12% PPN before or after tax" },
  { name: "rupiah-terbilang", billing: "free", description: "spell a Rupiah amount in Indonesian words" },
  { name: "hari-libur", billing: "free", description: "look up Indonesian national holidays and joint leave" },
  { name: "hari-kerja", billing: "free", description: "count Indonesian working days or find a deadline date" },
  { name: "jadwal-salat", billing: "free", description: "compute daily prayer times for Indonesian cities and regencies" },
  { name: "kode-pos", billing: "free", description: "find Indonesian postal codes and official region codes" },
  { name: "baca-qris", billing: "free", description: "read decoded QRIS text for merchant, amount and checksum" },
  { name: "kurs-mata-uang", billing: "free", description: "day's middle currency rate and conversion" },
  { name: "kode-bank", billing: "free", description: "find Indonesian bank/e-wallet transfer codes, SWIFT/BIC and BI-FAST support" },
];

const SERVER_TOOL_SET: ReadonlySet<string> = new Set(SERVER_TOOL_NAMES);

/** Accept a bare name (`web_search`) or prefixed type (`kenari:web_search`). */
export function normalizeServerToolName(value: string): ServerToolName | null {
  const trimmed = value.trim();
  const bare = trimmed.startsWith(SERVER_TOOL_PREFIX) ? trimmed.slice(SERVER_TOOL_PREFIX.length) : trimmed;
  return SERVER_TOOL_SET.has(bare) ? (bare as ServerToolName) : null;
}

export function parseServerToolList(value: JsonValue): { tools: ServerToolName[]; warnings: string[] } {
  if (!Array.isArray(value)) return { tools: [], warnings: ["must be an array of tool names; ignoring it"] };
  const tools: ServerToolName[] = [];
  const warnings: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      warnings.push(`ignoring non-string entry ${JSON.stringify(item)}`);
      continue;
    }
    const name = normalizeServerToolName(item);
    if (name === null) {
      warnings.push(`unknown tool "${item}"; ignoring it`);
      continue;
    }
    if (!tools.includes(name)) tools.push(name);
  }
  return { tools, warnings };
}

export function serverToolType(name: ServerToolName): string {
  return `${SERVER_TOOL_PREFIX}${name}`;
}

/** Add `{ "type": "kenari:<name>" }` entries to a request payload without mutating it. */
export function injectServerTools(payload: JsonObject, names: readonly ServerToolName[]): JsonObject {
  if (names.length === 0) return payload;
  const existing = payload.tools;
  if (existing !== undefined && !Array.isArray(existing)) return payload;
  const tools = Array.isArray(existing) ? [...existing] : [];
  let changed = false;
  for (const name of names) {
    const type = serverToolType(name);
    if (tools.some((tool) => isRecord(tool) && tool.type === type)) continue;
    tools.push({ type });
    changed = true;
  }
  if (!changed && Array.isArray(existing)) return payload;
  return { ...payload, tools };
}

interface PayloadModel {
  id?: string;
}

type OnPayload = (payload: JsonValue, model: PayloadModel) => JsonValue | undefined | Promise<JsonValue | undefined>;

export interface ServerToolStreamOptions {
  onPayload?: OnPayload;
}

function parseOnPayload(value: JsonValue): OnPayload | undefined {
  return typeof value === "function" ? (value as OnPayload) : undefined;
}

/** Wrap a pi-ai StreamOptions object so enabled Kenari server tools are declared on every request. */
export function withServerTools<T extends object>(options: T | undefined, names: readonly ServerToolName[]): ServerToolStreamOptions | undefined {
  if (names.length === 0) return options as ServerToolStreamOptions | undefined;
  const previous = isRecord(options) ? parseOnPayload(options.onPayload) : undefined;
  return {
    ...(options ?? {}),
    onPayload: async (payload: JsonValue, model: PayloadModel): Promise<JsonValue | undefined> => {
      const transformed = previous ? await previous(payload, model) : undefined;
      const target = transformed === undefined ? payload : transformed;
      if (!isRecord(target)) return target;
      return injectServerTools(target, names);
    },
  };
}
