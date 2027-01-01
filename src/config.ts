// Local configuration, credentials and bundled catalog snapshot.
//
// Files (under `~/.pi/agent` or `$PI_CODING_AGENT_DIR`):
//   * `kenari.json`  — optional extension config: { "preset": "all", "idrPerUsd": 16500, "origin": "...", "serverTools": ["web_search"] }
//   * `secrets.json` — shared secrets loaded by pi-secrets.js; we read KENARI_API_KEY too so
//                      auth works even when this extension loads before pi-secrets.js.
//   * `auth.json`    — Pi's credential store; a key saved by `/login kenari` (API key or
//                      browser sign-in) wins over env.
//
// Environment overrides: KENARI_API_KEY, KENARI_BASE_URL, KENARI_IDR_PER_USD, KENARI_ALLOW_HTTP=1.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseServerToolList } from "./server-tools.ts";
import type { ServerToolName } from "./server-tools.ts";
import { DEFAULT_ORIGIN, parsePreset } from "./catalog.ts";
import type { JsonObject, JsonValue, KenariModelSpec, Preset } from "./types.ts";

export interface KenariConfig {
  preset: Preset;
  idrPerUsd: number | null;
  origin: string;
  serverTools: ServerToolName[];
}

export interface LoadedConfig {
  config: KenariConfig;
  warnings: string[];
  configPath: string;
}

export interface KeyInfo {
  key: string;
  source: "credential" | "environment" | "secrets.json";
}

/** The subset of Pi's stored credentials (`ApiKeyCredential` | `OAuthCredential`) we read. */
export interface StoredCredentialLike {
  type?: string;
  key?: string;
  access?: string;
}

export interface Snapshot {
  version: number;
  fetchedAt: number;
  origin: string;
  idrPerUsd: number | null;
  fxSource: string | null;
  specs: KenariModelSpec[];
}

const DEFAULT_PRESET: Preset = "all";
const SNAPSHOT_VERSION = 1;
const SNAPSHOT_PATH = fileURLToPath(new URL("../data/snapshot.json", import.meta.url));

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
  return value;
}

/** Pi's agent directory: `$PI_CODING_AGENT_DIR` (tilde expanded) or `~/.pi/agent`. */
export function agentDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const custom = env.PI_CODING_AGENT_DIR?.trim();
  return custom ? expandHome(custom, home) : path.join(home, ".pi", "agent");
}

export function configPath(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(agentDir(env, home), "kenari.json");
}

function parseJsonObject(file: string): JsonObject {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") throw cause;
    throw new Error(`cannot parse ${file}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${file} must contain a JSON object`);
  }
  return parsed;
}

/**
 * Validate and normalise a gateway origin (scheme + host + optional path prefix).
 * Rejects credentials, query/fragment, non-HTTP schemes, and plain HTTP except loopback
 * (or when `allowHttp` is set for a deliberately insecure local gateway).
 */
export function normalizeOrigin(raw: string, allowHttp = false): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`invalid origin "${raw}"`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`origin "${raw}" must use https (or http for loopback)`);
  }
  if (url.username || url.password) throw new Error("origin must not include credentials");
  if (url.search || url.hash) throw new Error("origin must not include a query or fragment");
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname.toLowerCase());
  if (url.protocol === "http:" && !loopback && !allowHttp) {
    throw new Error(`origin "${raw}" uses plain http; use https or set KENARI_ALLOW_HTTP=1 for a local gateway`);
  }
  const prefix = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${prefix}`;
}

function parsePositiveNumber(value: JsonValue): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseOriginCandidate(env: NodeJS.ProcessEnv, raw: JsonObject): string | undefined {
  const envOrigin = env.KENARI_BASE_URL?.trim();
  if (envOrigin) return envOrigin;
  return typeof raw.origin === "string" ? raw.origin : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): LoadedConfig {
  const file = configPath(env, home);
  const warnings: string[] = [];
  let raw: JsonObject = {};
  try {
    raw = parseJsonObject(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      warnings.push(`cannot read ${file}: ${(error as Error).message}; using defaults`);
    }
  }

  let preset: Preset = DEFAULT_PRESET;
  if (raw.preset !== undefined) {
    const parsed = parsePreset(raw.preset);
    if (parsed.ok) preset = parsed.preset;
    else warnings.push(`kenari.json preset: ${parsed.error}; using "${DEFAULT_PRESET}"`);
  }

  let idrPerUsd: number | null = parsePositiveNumber(raw.idrPerUsd);
  if (raw.idrPerUsd !== undefined && idrPerUsd === null) {
    warnings.push("kenari.json idrPerUsd must be a positive number; ignoring it");
  }
  const envRate = env.KENARI_IDR_PER_USD;
  if (envRate !== undefined && envRate.trim().length > 0) {
    const parsedEnvRate = parsePositiveNumber(envRate);
    if (parsedEnvRate !== null) idrPerUsd = parsedEnvRate;
    else warnings.push("KENARI_IDR_PER_USD must be a positive number; ignoring it");
  }

  let serverTools: ServerToolName[] = [];
  if (raw.serverTools !== undefined) {
    const parsedTools = parseServerToolList(raw.serverTools);
    serverTools = parsedTools.tools;
    for (const warning of parsedTools.warnings) warnings.push(`kenari.json serverTools: ${warning}`);
  }

  let origin = DEFAULT_ORIGIN;
  const allowHttp = env.KENARI_ALLOW_HTTP === "1";
  const candidate = parseOriginCandidate(env, raw);
  if (candidate) {
    try {
      origin = normalizeOrigin(candidate, allowHttp);
    } catch (error) {
      warnings.push(`${(error as Error).message}; using ${DEFAULT_ORIGIN}`);
    }
  }

  return { config: { preset, idrPerUsd, origin, serverTools }, warnings, configPath: file };
}

/** Persist the preset in `kenari.json`, keeping any other keys. */
export function savePreset(preset: Preset, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return updateConfig((raw) => {
    raw.preset = preset;
  }, env, home);
}

/** Persist the enabled server tools in `kenari.json`, keeping any other keys. */
export function saveServerTools(
  tools: readonly ServerToolName[],
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  return updateConfig((raw) => {
    raw.serverTools = [...tools];
  }, env, home);
}

function updateConfig(mutate: (raw: JsonObject) => void, env: NodeJS.ProcessEnv, home: string): string {
  const file = configPath(env, home);
  let raw: JsonObject = {};
  try {
    raw = parseJsonObject(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mutate(raw);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  return file;
}

/** `KENARI_API_KEY` from `secrets.json`, if the file is readable and valid. */
function parseSecretsKey(data: JsonObject): string | null {
  const value = data.KENARI_API_KEY;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function readSecretsKey(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string | null {
  const file = path.join(agentDir(env, home), "secrets.json");
  try {
    return parseSecretsKey(parseJsonObject(file));
  } catch {
    return null;
  }
}

function storedCredentialKey(credential: StoredCredentialLike | undefined): string | undefined {
  if (credential?.type === "api_key") return credential.key?.trim() || undefined;
  if (credential?.type === "oauth") return credential.access?.trim() || undefined;
  return undefined;
}

/** Resolve the gateway key: stored credential, then environment, then `secrets.json`. */
export function resolveKeyInfo(options: {
  credential?: StoredCredentialLike | undefined;
  env?: NodeJS.ProcessEnv;
  home?: string;
} = {}): KeyInfo | null {
  const credentialKey = storedCredentialKey(options.credential);
  if (credentialKey) return { key: credentialKey, source: "credential" };
  const env = options.env ?? process.env;
  const envKey = env.KENARI_API_KEY?.trim();
  if (envKey) return { key: envKey, source: "environment" };
  const secretsKey = readSecretsKey(env, options.home);
  if (secretsKey) return { key: secretsKey, source: "secrets.json" };
  return null;
}

export interface LoadedSnapshot {
  snapshot: Snapshot;
  warnings: string[];
}

/** Load the bundled catalog snapshot. Missing or malformed data yields an empty catalog and a warning. */
export function loadSnapshot(file: string = SNAPSHOT_PATH): LoadedSnapshot {
  const warnings: string[] = [];
  try {
    const obj = parseJsonObject(file);
    const rawSpecs = Array.isArray(obj.specs) ? obj.specs : null;
    const specs: KenariModelSpec[] = [];
    if (rawSpecs !== null) {
      for (const item of rawSpecs) {
        if (isSnapshotSpec(item)) specs.push(item);
      }
    }
    if (rawSpecs === null || specs.length !== rawSpecs.length) {
      warnings.push(`bundled snapshot ${file} contains malformed specs; some were ignored`);
    }
    return {
      snapshot: { ...parseSnapshotMeta(obj), specs },
      warnings,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { snapshot: emptySnapshot(), warnings: [] };
    }
    return { snapshot: emptySnapshot(), warnings: [`cannot read bundled snapshot ${file}: ${(error as Error).message}`] };
  }
}

function parseSnapshotMeta(obj: JsonObject): Omit<Snapshot, "specs"> {
  return {
    version: typeof obj.version === "number" ? obj.version : SNAPSHOT_VERSION,
    fetchedAt: typeof obj.fetchedAt === "number" ? obj.fetchedAt : 0,
    origin: typeof obj.origin === "string" ? obj.origin : DEFAULT_ORIGIN,
    idrPerUsd: parsePositiveNumber(obj.idrPerUsd),
    fxSource: typeof obj.fxSource === "string" ? obj.fxSource : null,
  };
}

function emptySnapshot(): Snapshot {
  return { version: SNAPSHOT_VERSION, fetchedAt: 0, origin: DEFAULT_ORIGIN, idrPerUsd: null, fxSource: null, specs: [] };
}

function isSnapshotSpec(value: JsonValue): value is JsonValue & KenariModelSpec {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const spec = value as JsonObject;
  if (typeof spec.id !== "string" || !Array.isArray(spec.endpoints) || !Array.isArray(spec.protocols)) return false;
  if (typeof spec.takesImages !== "boolean") return false;
  if (typeof spec.reasoning !== "object" || spec.reasoning === null) return false;
  return true;
}

/** Serialise a snapshot (used by scripts/refresh-snapshot.ts). */
export function snapshotBody(snapshot: Snapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

export const SNAPSHOT_FILE = SNAPSHOT_PATH;
