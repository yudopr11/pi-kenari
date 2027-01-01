// The Kenari provider: native Pi `Provider` with a dynamic catalog, bundled snapshot
// fallback and persistent refresh (models-store.json). Credentials come from Pi's
// credential store (`/login kenari` browser sign-in or manual API key),
// KENARI_API_KEY in the environment, or `~/.pi/agent/secrets.json` (same key
// `pi-secrets.js` loads).

import { stream, streamSimple } from "@earendil-works/pi-ai/compat";
import type { AnyModel, Provider } from "@earendil-works/pi-ai/compat";
import { PROVIDER_ID, isRecord, renderSpecs, selectByPreset } from "./catalog.ts";
import type { RenderCatalogResult } from "./catalog.ts";
import { loadConfig, loadSnapshot, resolveKeyInfo, savePreset, saveServerTools } from "./config.ts";
import type { KenariConfig, KeyInfo, LoadedConfig, StoredCredentialLike } from "./config.ts";
import { withServerTools } from "./server-tools.ts";
import type { ServerToolName } from "./server-tools.ts";
import { loginWithBrowser } from "./auth.ts";
import { Gateway, GatewayError, fetchIdrPerUsd } from "./gateway.ts";
import type { KenariModelSpec, PiApi, PiModel, Preset } from "./types.ts";

export interface RuntimeState {
  config: KenariConfig;
  models: PiModel[];
  specs: KenariModelSpec[];
  snapshotSource: "bundled" | "cache" | "live" | "empty";
  snapshotFetchedAt: number;
  idrPerUsd: number | null;
  fxSource: string | null;
  warnings: string[];
  configWarnings: string[];
  lastCheckedAt: number | null;
  lastError: string | null;
}

export interface KenariRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  fetchImpl?: typeof fetch;
  snapshotFile?: string;
  now?: () => number;
  loginTimeoutMs?: number;
}

export interface RefreshOutcome {
  ok: boolean;
  published: boolean;
  error?: string;
}

export interface RefreshRegistry {
  refresh(options: {
    providers?: readonly string[];
    allowNetwork?: boolean;
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<{ aborted: boolean; errors: ReadonlyMap<string, Error> }>;
}

const CHAT_APIS: readonly PiApi[] = ["openai-completions", "openai-responses", "anthropic-messages"];
const MAX_WARNINGS = 24;

type RefreshContext = Parameters<NonNullable<Provider["refreshModels"]>>[0];

function isPiModel(value: AnyModel): value is PiModel {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") return false;
  if (typeof value.api !== "string" || !(CHAT_APIS as readonly string[]).includes(value.api)) return false;
  if (typeof value.baseUrl !== "string" || typeof value.reasoning !== "boolean") return false;
  if (!Array.isArray(value.input)) return false;
  if (typeof value.contextWindow !== "number" || typeof value.maxTokens !== "number") return false;
  return isRecord(value.cost);
}

function capWarnings(warnings: string[]): string[] {
  if (warnings.length <= MAX_WARNINGS) return warnings;
  return [...warnings.slice(0, MAX_WARNINGS), `… ${warnings.length - MAX_WARNINGS} more warning(s)`];
}

function combineWarnings(config: LoadedConfig, ...lists: string[][]): string[] {
  return capWarnings([...config.warnings, ...lists.flat()]);
}

export function createKenariRuntime(options: KenariRuntimeOptions = {}): KenariRuntime {
  const env = options.env ?? process.env;
  const home = options.home;
  const fetchImpl = options.fetchImpl ?? fetch;
  const snapshotFile = options.snapshotFile;
  const clock = options.now ?? Date.now;

  const initialConfig = loadConfig(env, home);
  const loadedSnapshot = loadSnapshot(snapshotFile);
  const snapshot = loadedSnapshot.snapshot;
  const initialRate = initialConfig.config.idrPerUsd ?? snapshot.idrPerUsd;
  const rendered = renderSpecs(snapshot.specs, {
    origin: initialConfig.config.origin,
    idrPerUsd: initialRate,
    preset: initialConfig.config.preset,
    now: Math.floor(clock() / 1000),
  });

  const state: RuntimeState = {
    config: initialConfig.config,
    models: rendered.models,
    specs: snapshot.specs,
    snapshotSource: snapshot.specs.length > 0 ? "bundled" : "empty",
    snapshotFetchedAt: snapshot.fetchedAt,
    idrPerUsd: initialRate,
    fxSource: initialConfig.config.idrPerUsd !== null ? "KENARI_IDR_PER_USD" : snapshot.fxSource,
    warnings: combineWarnings(initialConfig, loadedSnapshot.warnings, rendered.warnings),
    configWarnings: initialConfig.warnings,
    lastCheckedAt: null,
    lastError: null,
  };

  return new KenariRuntimeImpl(state, { env, home, fetchImpl, clock, loginTimeoutMs: options.loginTimeoutMs });
}

export interface KenariRuntime {
  readonly provider: Provider;
  readonly state: RuntimeState;
  keyInfo(credential?: StoredCredentialLike): KeyInfo | null;
  gateway(key?: string | null): Gateway | null;
  refresh(registry: RefreshRegistry, allowNetwork: boolean, force?: boolean): Promise<RefreshOutcome>;
  setPreset(preset: Preset): Promise<string>;
  setServerTools(tools: readonly ServerToolName[]): Promise<string>;
}

const KenariRuntimeImpl = class KenariRuntimeImpl implements KenariRuntime {
  readonly state: RuntimeState;
  readonly provider: Provider;
  private readonly env: NodeJS.ProcessEnv;
  private readonly home: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => number;
  private readonly loginTimeoutMs: number | undefined;
  private configDirty = false;

  constructor(
    state: RuntimeState,
    options: {
      env: NodeJS.ProcessEnv;
      home?: string;
      fetchImpl: typeof fetch;
      clock: () => number;
      loginTimeoutMs?: number;
    },
  ) {
    this.state = state;
    this.env = options.env;
    this.home = options.home;
    this.fetchImpl = options.fetchImpl;
    this.clock = options.clock;
    this.loginTimeoutMs = options.loginTimeoutMs;
    this.provider = this.buildProvider();
  }

  keyInfo(credential?: StoredCredentialLike): KeyInfo | null {
    return resolveKeyInfo({ credential, env: this.env, home: this.home });
  }

  gateway(key?: string | null): Gateway | null {
    let resolvedKey: string | null;
    if (key === undefined) {
      resolvedKey = resolveKeyInfo({ env: this.env, home: this.home })?.key ?? null;
    } else {
      resolvedKey = key;
    }
    if (!resolvedKey) return null;
    return new Gateway({ origin: this.state.config.origin, key: resolvedKey, fetchImpl: this.fetchImpl });
  }

  private renderWithConfig(config: KenariConfig, specs: KenariModelSpec[], rate: number | null): RenderCatalogResult {
    return renderSpecs(specs, {
      origin: config.origin,
      idrPerUsd: rate,
      preset: config.preset,
      now: Math.floor(this.clock() / 1000),
    });
  }

  private async applyRendered(
    context: Parameters<NonNullable<Provider["refreshModels"]>>[0],
    snapshot: {
      rendered: RenderCatalogResult;
      source: RuntimeState["snapshotSource"];
      config: KenariConfig;
      configWarnings: string[];
      parsedWarnings?: readonly string[];
      rate: number | null;
      fxSource: string | null;
      specs: KenariModelSpec[];
    },
  ): Promise<boolean> {
    const checkedAt = this.clock();
    return context.publish({
      persist: { models: snapshot.rendered.models, checkedAt },
      update: () => {
        this.state.config = snapshot.config;
        this.state.configWarnings = [...snapshot.configWarnings];
        this.state.models = snapshot.rendered.models;
        this.state.specs = snapshot.specs;
        this.state.snapshotSource = snapshot.source;
        if (snapshot.source === "live") {
          this.state.snapshotFetchedAt = Math.floor(checkedAt / 1000);
        }
        this.state.idrPerUsd = snapshot.rate;
        this.state.fxSource = snapshot.fxSource;
        this.state.warnings = capWarnings([
          ...snapshot.configWarnings,
          ...(snapshot.parsedWarnings ?? []),
          ...snapshot.rendered.warnings,
        ]);
        this.state.lastCheckedAt = checkedAt;
        this.state.lastError = null;
      },
    });
  }

  private buildProvider(): Provider {
    const runtime = this;
    return {
      id: PROVIDER_ID,
      name: "Kenari",
      baseUrl: `${this.state.config.origin}/v1`,
      auth: {
        oauth: {
          name: "Kenari browser login",
          loginLabel: "Sign in with browser",
          signedInLabel: "Logged in to Kenari",
          login: async (interaction) => {
            const grant = await loginWithBrowser({
              origin: runtime.state.config.origin,
              fetchImpl: runtime.fetchImpl,
              signal: interaction.signal,
              timeoutMs: runtime.loginTimeoutMs,
              onAuthUrl: (url) => {
                interaction.notify({
                  type: "auth_url",
                  url,
                  instructions: "Sign in to Kenari in your browser to create an API key.",
                });
              },
            });
            return { type: "oauth", access: grant.key, refresh: "", expires: Number.MAX_SAFE_INTEGER };
          },
          refresh: async (credential) => credential,
          toAuth: async (credential) => ({ apiKey: credential.access }),
        },
        apiKey: {
          name: "Kenari API key",
          login: async (interaction) => {
            interaction.signal.throwIfAborted();
            const entered = await interaction.prompt({ type: "secret", message: "Enter Kenari API key" });
            const key = entered.trim();
            interaction.signal.throwIfAborted();
            if (!key) throw new Error("no API key entered");
            const gateway = new Gateway({ origin: runtime.state.config.origin, key, fetchImpl: runtime.fetchImpl });
            try {
              await gateway.balance();
            } catch (error) {
              // A restricted/shared key is a valid key that simply may not read account details.
              if (!(error instanceof GatewayError && error.kind === "restricted")) {
                throw error instanceof Error ? error : new Error(String(error));
              }
            }
            return { type: "api_key", key };
          },
          check: async ({ credential }) => {
            const info = runtime.keyInfo(credential);
            if (!info) return undefined;
            return { type: "api_key", source: info.source === "credential" ? "stored credential" : info.source };
          },
          resolve: async ({ credential }) => {
            const info = runtime.keyInfo(credential);
            if (!info) return undefined;
            return {
              auth: { apiKey: info.key },
              source: info.source === "credential" ? "stored credential" : info.source,
            };
          },
        },
      },
      getModels: () => runtime.state.models as never,
      getDefaultModelId: () => runtime.state.models[0]?.id,
      chatApis: CHAT_APIS,
      refreshModels: (context) => runtime.refreshModels(context),
      stream: (model, context, streamOptions) =>
        stream(model as never, context as never, runtime.prepareStreamOptions(model, streamOptions) as never),
      streamSimple: (model, context, streamOptions) =>
        streamSimple(model as never, context as never, runtime.prepareStreamOptions(model, streamOptions) as never),
    };
  }

  private prepareStreamOptions<T>(model: AnyModel, options: T): T {
    const enabled = this.state.config.serverTools;
    if (enabled.length === 0) return options;
    const spec = this.state.specs.find((candidate) => candidate.id === model.id);
    if (spec?.toolCall !== true) return options;
    if (!isRecord(options)) return options;
    return withServerTools(options, enabled) as T;
  }

  private async refreshModels(context: RefreshContext): Promise<void> {
    const { signal } = context;
    if (context.stored) {
      const restored = context.stored.models.filter(isPiModel);
      if (restored.length > 0) {
        const published = await context.publish({
          update: () => {
            this.state.models = restored;
            this.state.snapshotSource = "cache";
          },
        });
        if (!published) return;
      }
    }
    const loaded = loadConfig(this.env, this.home);
    if (!context.allowNetwork) {
      await this.refreshOffline(context, loaded);
      return;
    }
    if (signal.aborted) return;
    const keyInfo = this.keyInfo(context.credential);
    if (!keyInfo) {
      this.state.lastError = "No Kenari API key: set KENARI_API_KEY, add it to ~/.pi/agent/secrets.json, or run /login kenari.";
      return;
    }
    await this.refreshOnline(context, loaded.config, keyInfo.key);
  }

  private async refreshOffline(context: RefreshContext, loaded: LoadedConfig): Promise<void> {
    const { config } = loaded;
    const configChanged =
      JSON.stringify(config) !== JSON.stringify(this.state.config) ||
      JSON.stringify(loaded.warnings) !== JSON.stringify(this.state.configWarnings);
    if (!configChanged && !this.configDirty) return;
    const rate = config.idrPerUsd ?? this.state.idrPerUsd;
    const fxSource = config.idrPerUsd !== null ? "KENARI_IDR_PER_USD" : this.state.fxSource;
    const rendered = this.renderWithConfig(config, this.state.specs, rate);
    if (JSON.stringify(rendered.models) === JSON.stringify(this.state.models)) {
      this.state.config = config;
      this.state.configWarnings = loaded.warnings;
      this.state.warnings = capWarnings([...loaded.warnings, ...rendered.warnings]);
      this.state.idrPerUsd = rate;
      this.state.fxSource = fxSource;
      this.configDirty = false;
      return;
    }
    const published = await this.applyRendered(context, {
      rendered,
      source: this.state.snapshotSource,
      config,
      configWarnings: loaded.warnings,
      rate,
      fxSource,
      specs: this.state.specs,
    });
    if (published) this.configDirty = false;
  }

  private async refreshOnline(context: RefreshContext, config: KenariConfig, key: string): Promise<void> {
    const { signal } = context;
    try {
      const gateway = new Gateway({ origin: config.origin, key, fetchImpl: this.fetchImpl });
      const parsed = await gateway.catalog(signal);
      if (signal.aborted) return;
      const afterCatalog = loadConfig(this.env, this.home);
      const configuredRate = afterCatalog.config.idrPerUsd;
      let rate = configuredRate ?? this.state.idrPerUsd;
      let fxSource = configuredRate !== null ? "KENARI_IDR_PER_USD" : this.state.fxSource;
      let latest = afterCatalog;
      if (configuredRate === null) {
        const liveFx = await fetchIdrPerUsd(this.fetchImpl, signal);
        if (signal.aborted) return;
        if (liveFx) {
          rate = liveFx.idrPerUsd;
          fxSource = liveFx.source;
        }
        // Re-read after the FX fetch so a preset/tools change made meanwhile is not overwritten.
        latest = loadConfig(this.env, this.home);
        if (latest.config.idrPerUsd !== null) {
          rate = latest.config.idrPerUsd;
          fxSource = "KENARI_IDR_PER_USD";
        }
      }
      const rendered = this.renderWithConfig(latest.config, parsed.models, rate);
      const published = await this.applyRendered(context, {
        rendered,
        source: "live",
        config: latest.config,
        configWarnings: latest.warnings,
        parsedWarnings: parsed.warnings,
        rate,
        fxSource,
        specs: parsed.models,
      });
      if (published) this.configDirty = false;
    } catch (error) {
      if (signal.aborted) return;
      this.state.lastError = error instanceof Error ? error.message : String(error);
    }
  }

  refresh(registry: RefreshRegistry, allowNetwork: boolean, force = true): Promise<RefreshOutcome> {
    return registry
      .refresh({ providers: [PROVIDER_ID], allowNetwork, force })
      .then((result) => {
        const error = result.aborted ? "refresh aborted" : (result.errors.get(PROVIDER_ID)?.message ?? this.state.lastError ?? undefined);
        if (error === undefined) return { ok: true, published: true };
        return { ok: false, published: false, error };
      });
  }

  async setPreset(preset: Preset): Promise<string> {
    const file = savePreset(preset, this.env, this.home);
    this.configDirty = true;
    this.state.config = loadConfig(this.env, this.home).config;
    return file;
  }

  async setServerTools(tools: readonly ServerToolName[]): Promise<string> {
    const file = saveServerTools(tools, this.env, this.home);
    this.state.config = loadConfig(this.env, this.home).config;
    return file;
  }
};

export { selectByPreset };
