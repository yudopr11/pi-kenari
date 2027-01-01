import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import type { Provider } from "@earendil-works/pi-ai/compat";
import { parseCatalog } from "../src/catalog.ts";
import { agentDir, configPath, savePreset, snapshotBody } from "../src/config.ts";
import type { Snapshot } from "../src/config.ts";
import { createKenariRuntime } from "../src/provider.ts";
import type { KenariRuntime, RefreshRegistry } from "../src/provider.ts";
import type { JsonObject, KenariModelSpec, PiModel } from "../src/types.ts";

type RefreshContext = Parameters<NonNullable<Provider["refreshModels"]>>[0];
type PublishCall = { persist?: { models: PiModel[]; checkedAt?: number }; update?: () => void };

function wire(id: string, overrides: JsonObject = {}): JsonObject {
  return {
    id,
    name: id.toUpperCase(),
    owned_by: "deepseek",
    context_length: 128000,
    max_output_tokens: 16384,
    endpoints: ["chat"],
    tool_call: true,
    reasoning: true,
    reasoning_options: ["none", "low", "high", "max"],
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

function specs(...entries: JsonObject[]): KenariModelSpec[] {
  return parseCatalog({ object: "list", data: entries }).models;
}

function makeSnapshot(specList: KenariModelSpec[]): Snapshot {
  return {
    version: 1,
    fetchedAt: 1_790_000_000,
    origin: "https://kenari.id",
    idrPerUsd: 18000,
    fxSource: "test",
    specs: specList,
  };
}

interface SetupOptions {
  env?: Record<string, string>;
  snapshotSpecs?: KenariModelSpec[];
  fetchImpl?: typeof fetch;
  now?: () => number;
  loginTimeoutMs?: number;
}

function setup(options: SetupOptions = {}): {
  runtime: KenariRuntime;
  env: NodeJS.ProcessEnv;
  home: string;
  snapshotFile: string;
  cleanup: () => void;
} {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-kenari-provider-"));
  const snapshotFile = path.join(home, "snapshot.json");
  fs.writeFileSync(snapshotFile, snapshotBody(makeSnapshot(options.snapshotSpecs ?? specs(wire("a"), wire("b")))), "utf8");
  const env = { ...options.env } as NodeJS.ProcessEnv;
  const runtime = createKenariRuntime({
    env,
    home,
    fetchImpl: options.fetchImpl ?? (async () => new Response("{}")) as unknown as typeof fetch,
    snapshotFile,
    now: options.now ?? (() => 1_800_000_000_000),
    loginTimeoutMs: options.loginTimeoutMs,
  });
  return { runtime, env, home, snapshotFile, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function refreshContext(options: {
  allowNetwork: boolean;
  stored?: { models: PiModel[] } | undefined;
  credential?: { type: "api_key"; key: string } | { type: "oauth"; access: string } | undefined;
}): { ctx: RefreshContext; publications: PublishCall[] } {
  const publications: PublishCall[] = [];
  const ctx = {
    allowNetwork: options.allowNetwork,
    force: false,
    signal: new AbortController().signal,
    stored: options.stored,
    credential: options.credential,
    publish: async (publication: PublishCall) => {
      publications.push(publication);
      return true;
    },
  } as unknown as RefreshContext;
  return { ctx, publications };
}

function applyPublications(publications: PublishCall[]): void {
  for (const publication of publications) publication.update?.();
}

function storedModel(id: string): PiModel {
  return {
    id,
    name: `Stored ${id}`,
    api: "openai-completions",
    provider: "kenari",
    baseUrl: "https://kenari.id/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64000,
    maxTokens: 4096,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("createKenariRuntime initial state", () => {
  test("renders the bundled snapshot with the configured rate", () => {
    const { runtime, cleanup } = setup();
    try {
      assert.equal(runtime.state.snapshotSource, "bundled");
      assert.equal(runtime.state.models.length, 2);
      assert.equal(runtime.state.idrPerUsd, 18000);
      assert.equal(runtime.state.fxSource, "test");
      assert.equal(runtime.state.models[0]?.provider, "kenari");
      assert.equal(runtime.state.models[0]?.cost.input, 0.055556);
      assert.equal(runtime.state.warnings.length, 0);
      assert.equal(runtime.state.lastError, null);
    } finally {
      cleanup();
    }
  });

  test("configured rate wins over the snapshot rate", () => {
    const { runtime, cleanup } = setup({ env: { KENARI_IDR_PER_USD: "20000" } });
    try {
      assert.equal(runtime.state.idrPerUsd, 20000);
      assert.equal(runtime.state.fxSource, "KENARI_IDR_PER_USD");
      assert.equal(runtime.state.models[0]?.cost.input, 0.05);
    } finally {
      cleanup();
    }
  });

  test("empty snapshot gives an empty catalog", () => {
    const { runtime, cleanup } = setup({ snapshotSpecs: [] });
    try {
      assert.equal(runtime.state.snapshotSource, "empty");
      assert.equal(runtime.state.models.length, 0);
      assert.equal(runtime.provider.getDefaultModelId?.(), undefined);
    } finally {
      cleanup();
    }
  });

  test("provider exposes the rendered models", () => {
    const { runtime, cleanup } = setup();
    try {
      assert.equal(runtime.provider.id, "kenari");
      assert.equal(runtime.provider.name, "Kenari");
      assert.equal(runtime.provider.getModels().length, 2);
      assert.equal(runtime.provider.getDefaultModelId?.(), "a");
      assert.equal(runtime.provider.baseUrl, "https://kenari.id/v1");
      assert.equal(typeof runtime.provider.stream, "function");
      assert.equal(typeof runtime.provider.streamSimple, "function");
    } finally {
      cleanup();
    }
  });
});

describe("credentials", () => {
  test("resolve: none, environment, secrets.json and stored credential", async () => {
      const { runtime, env, home, cleanup } = setup();
    try {
      const apiKey = runtime.provider.auth.apiKey;
      assert.ok(apiKey);
      assert.equal(await apiKey.resolve?.({ ctx: { env: async () => undefined, fileExists: async () => false }, signal: new AbortController().signal } as never), undefined);

      env.KENARI_API_KEY = "env-key";
      const fromEnv = await runtime.provider.auth.apiKey?.resolve?.({
        ctx: { env: async () => undefined, fileExists: async () => false },
        signal: new AbortController().signal,
      } as never);
      assert.equal(fromEnv?.auth.apiKey, "env-key");
      assert.equal(fromEnv?.source, "environment");

      const secretsFile = path.join(agentDir(env, home), "secrets.json");
      fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
      fs.writeFileSync(secretsFile, JSON.stringify({ KENARI_API_KEY: "file-key" }), "utf8");
      delete env.KENARI_API_KEY;
      const fromSecrets = await runtime.provider.auth.apiKey?.resolve?.({
        ctx: { env: async () => undefined, fileExists: async () => false },
        signal: new AbortController().signal,
      } as never);
      assert.equal(fromSecrets?.auth.apiKey, "file-key");
      assert.equal(fromSecrets?.source, "secrets.json");

      const fromCredential = await runtime.provider.auth.apiKey?.resolve?.({
        ctx: { env: async () => undefined, fileExists: async () => false },
        credential: { type: "api_key", key: "cred-key" },
        signal: new AbortController().signal,
      } as never);
      assert.equal(fromCredential?.auth.apiKey, "cred-key");
      assert.equal(fromCredential?.source, "stored credential");
    } finally {
      cleanup();
    }
  });

  test("check reports configured and undefined when absent", async () => {
    const { runtime, env, cleanup } = setup();
    try {
      assert.equal(
        await runtime.provider.auth.apiKey?.check?.({ ctx: { env: async () => undefined, fileExists: async () => false }, signal: new AbortController().signal } as never),
        undefined,
      );
      env.KENARI_API_KEY = "k";
      const status = await runtime.provider.auth.apiKey?.check?.({
        ctx: { env: async () => undefined, fileExists: async () => false },
        signal: new AbortController().signal,
      } as never);
      assert.deepEqual(status, { type: "api_key", source: "environment" });
    } finally {
      cleanup();
    }
  });

  test("login validates the key against the balance endpoint", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/account/balance")) return jsonResponse({ balance_micro_idr: 1_000_000 });
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const { runtime, cleanup } = setup({ fetchImpl });
    try {
      const interaction = {
        prompt: async ({ message }: { message: string }) => {
          assert.match(message, /Kenari API key/);
          return "  new-key  ";
        },
        signal: new AbortController().signal,
      };
      const credential = await runtime.provider.auth.apiKey?.login?.(interaction as never);
      assert.deepEqual(credential, { type: "api_key", key: "new-key" });
    } finally {
      cleanup();
    }
  });

  test("login rejects empty keys and invalid keys", async () => {
    const { runtime, cleanup } = setup({
      fetchImpl: (async () => jsonResponse({ error: { message: "bad" } }, 401)) as unknown as typeof fetch,
    });
    try {
      const apiKey = runtime.provider.auth.apiKey;
      assert.ok(apiKey);
      const login = apiKey.login;
      assert.ok(login);
      await assert.rejects(
        () => login({ prompt: async () => "   ", signal: new AbortController().signal } as never),
        /no API key entered/,
      );
      await assert.rejects(
        () => login({ prompt: async () => "bad-key", signal: new AbortController().signal } as never),
        /rejected the API key/,
      );
    } finally {
      cleanup();
    }
  });

  test("login accepts a restricted key that cannot read the balance", async () => {
    const fetchImpl = (async () =>
      jsonResponse({ error: { code: "restricted_key_not_allowed", message: "no" } }, 403)) as unknown as typeof fetch;
    const { runtime, cleanup } = setup({ fetchImpl });
    try {
      const credential = await runtime.provider.auth.apiKey?.login?.({
        prompt: async () => "restricted-key",
        signal: new AbortController().signal,
      } as never);
      assert.deepEqual(credential, { type: "api_key", key: "restricted-key" });
    } finally {
      cleanup();
    }
  });

  test("oauth login runs the browser callback flow and stores the key as an oauth credential", { timeout: 5000 }, async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://kenari.id/api/cli-auth/token") return jsonResponse({ key: "kn-browserlogin123" });
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const { runtime, cleanup } = setup({ fetchImpl, loginTimeoutMs: 1000 });
    try {
      const oauth = runtime.provider.auth.oauth;
      assert.ok(oauth);
      assert.ok(oauth.login);
      const events: unknown[] = [];
      let callbackDone: Promise<void> | undefined;
      let callbackError: unknown;
      const credential = await oauth.login({
        signal: new AbortController().signal,
        prompt: async () => {
          throw new Error("unexpected prompt");
        },
        notify: (event: unknown) => {
          events.push(event);
          const authUrl = (event as { url?: string }).url;
          if (!authUrl) return;
          callbackDone = (async () => {
            try {
              const parsed = new URL(authUrl);
              const port = parsed.searchParams.get("port");
              const state = parsed.searchParams.get("state");
              assert.ok(port);
              assert.ok(state);
              const response = await fetch(`http://127.0.0.1:${port}/callback?state=${state}&code=oauth-code`);
              assert.equal(response.status, 200);
            } catch (error) {
              callbackError = error;
            }
          })();
        },
      } as never);
      await callbackDone;
      assert.equal(callbackError, undefined);
      assert.deepEqual(credential, { type: "oauth", access: "kn-browserlogin123", refresh: "", expires: Number.MAX_SAFE_INTEGER });
      assert.equal(events.length, 1);
      assert.equal((events[0] as { type?: string }).type, "auth_url");
      assert.ok(((events[0] as { url?: string }).url ?? "").startsWith("https://kenari.id/cli-auth?"));
      assert.deepEqual(await oauth.toAuth(credential), { apiKey: "kn-browserlogin123" });
      assert.deepEqual(await oauth.refresh(credential, new AbortController().signal), credential);
    } finally {
      cleanup();
    }
  });

  test("keyInfo accepts an oauth credential's access token", () => {
    const { runtime, cleanup } = setup();
    try {
      assert.deepEqual(runtime.keyInfo({ type: "oauth", access: "oauth-key" }), { key: "oauth-key", source: "credential" });
    } finally {
      cleanup();
    }
  });

  test("gateway() needs a key", () => {
    const { runtime, env, cleanup } = setup();
    try {
      assert.equal(runtime.gateway(), null);
      env.KENARI_API_KEY = "k";
      assert.ok(runtime.gateway());
      assert.equal(runtime.gateway(""), null);
      assert.ok(runtime.gateway("explicit"));
    } finally {
      cleanup();
    }
  });
});

describe("refreshModels", () => {
  test("offline refresh restores stored models and marks the source as cache", async () => {
    const { runtime, cleanup } = setup();
    try {
      const { ctx, publications } = refreshContext({ allowNetwork: false, stored: { models: [storedModel("cached")] } });
      await runtime.provider.refreshModels?.(ctx);
      assert.equal(publications.length, 1);
      assert.equal(publications[0]?.persist, undefined);
      applyPublications(publications);
      assert.equal(runtime.state.snapshotSource, "cache");
      assert.deepEqual(runtime.state.models.map((model) => model.id), ["cached"]);
    } finally {
      cleanup();
    }
  });

  test("offline refresh with no stored models or config change leaves the snapshot models", async () => {
    const { runtime, cleanup } = setup();
    try {
      const { ctx, publications } = refreshContext({ allowNetwork: false });
      await runtime.provider.refreshModels?.(ctx);
      assert.equal(publications.length, 0);
      assert.deepEqual(runtime.state.models.map((model) => model.id), ["a", "b"]);
    } finally {
      cleanup();
    }
  });

  test("offline refresh ignores stored models that are not chat models", async () => {
    const { runtime, cleanup } = setup();
    try {
      const { ctx, publications } = refreshContext({
        allowNetwork: false,
        stored: { models: [{ id: "x", name: "X", api: "image", baseUrl: "https://x", reasoning: false, input: [], cost: {}, contextWindow: 1, maxTokens: 1 } as never] },
      });
      await runtime.provider.refreshModels?.(ctx);
      assert.equal(publications.length, 0);
      assert.deepEqual(runtime.state.models.map((model) => model.id), ["a", "b"]);
    } finally {
      cleanup();
    }
  });

  test("setPreset persists and the next offline refresh re-renders the preset", async () => {
    const { runtime, home, cleanup } = setup({
      snapshotSpecs: specs(wire("paid"), wire("free-one", { pricing: { free: true } })),
    });
    try {
      const file = await runtime.setPreset("free");
      assert.equal(file, configPath({}, home));
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { preset: "free" });
      assert.equal(runtime.state.config.preset, "free");
      const { ctx, publications } = refreshContext({ allowNetwork: false });
      await runtime.provider.refreshModels?.(ctx);
      assert.equal(publications.length, 1);
      assert.deepEqual(publications[0]?.persist?.models.map((model) => model.id), ["free-one"]);
      applyPublications(publications);
      assert.deepEqual(runtime.state.models.map((model) => model.id), ["free-one"]);
    } finally {
      cleanup();
    }
  });

  test("offline refresh re-renders after the config file changes preset externally", async () => {
    const { runtime, env, home, cleanup } = setup({
      snapshotSpecs: specs(wire("paid"), wire("free-one", { pricing: { free: true } })),
    });
    try {
      savePreset("free", env, home);
      const { ctx, publications } = refreshContext({ allowNetwork: false });
      await runtime.provider.refreshModels?.(ctx);
      assert.equal(publications.length, 1);
      assert.deepEqual(publications[0]?.persist?.models.map((model) => model.id), ["free-one"]);
      applyPublications(publications);
      assert.equal(runtime.state.config.preset, "free");
      assert.deepEqual(runtime.state.models.map((model) => model.id), ["free-one"]);
    } finally {
      cleanup();
    }
  });

  test("network refresh fetches catalog + FX and publishes persisted models", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://kenari.id/v1/models") {
        return jsonResponse({
          object: "list",
          data: [wire("live-a", { context_length: 64000 }), wire("live-b", { pricing: { free: true } })],
        });
      }
      if (url === "https://open.er-api.com/v6/latest/USD") return jsonResponse({ rates: { IDR: 19000 } });
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const { runtime, cleanup } = setup({ fetchImpl, env: { KENARI_API_KEY: "k" } });
    try {
      const { ctx, publications } = refreshContext({ allowNetwork: true });
      await runtime.provider.refreshModels?.(ctx);
      assert.equal(publications.length, 1);
      assert.equal(publications[0]?.persist?.checkedAt, 1_800_000_000_000);
      assert.deepEqual(publications[0]?.persist?.models.map((model) => model.id), ["live-a", "live-b"]);
      applyPublications(publications);
      assert.equal(runtime.state.snapshotSource, "live");
      assert.equal(runtime.state.idrPerUsd, 19000);
      assert.equal(runtime.state.fxSource, "open.er-api.com");
      assert.deepEqual(runtime.state.models.map((model) => model.id), ["live-a", "live-b"]);
      assert.equal(runtime.state.models[0]?.contextWindow, 64000);
      assert.equal(runtime.state.models[0]?.cost.input, 0.052632);
      assert.equal(runtime.state.lastError, null);
      assert.equal(runtime.state.lastCheckedAt, 1_800_000_000_000);
    } finally {
      cleanup();
    }
  });

  test("network refresh without a key records an actionable error and makes no requests", async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const { runtime, cleanup } = setup({ fetchImpl });
    try {
      const { ctx, publications } = refreshContext({ allowNetwork: true });
      await runtime.provider.refreshModels?.(ctx);
      assert.equal(called, 0);
      assert.equal(publications.length, 0);
      assert.match(runtime.state.lastError ?? "", /No Kenari API key/);
    } finally {
      cleanup();
    }
  });

  test("network refresh failure keeps the previous models and records the error", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://kenari.id/v1/models") return jsonResponse({ error: { message: "down" } }, 503);
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const { runtime, env, cleanup } = setup({ fetchImpl });
    try {
      env.KENARI_API_KEY = "k";
      const { ctx, publications } = refreshContext({ allowNetwork: true });
      await runtime.provider.refreshModels?.(ctx);
      assert.equal(publications.length, 0);
      assert.equal(runtime.state.models.length, 2);
      assert.match(runtime.state.lastError ?? "", /HTTP 503/);
    } finally {
      cleanup();
    }
  });

  test("network refresh uses the stored credential and configured rate, skipping FX", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url === "https://kenari.id/v1/models") return jsonResponse({ data: [wire("live-a")] });
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const { runtime, cleanup } = setup({ fetchImpl, env: { KENARI_IDR_PER_USD: "20000" } });
    try {
      const { ctx, publications } = refreshContext({
        allowNetwork: true,
        credential: { type: "api_key", key: "cred-key" },
      });
      await runtime.provider.refreshModels?.(ctx);
      assert.deepEqual(urls, ["https://kenari.id/v1/models"]);
      assert.equal(publications.length, 1);
      applyPublications(publications);
      assert.equal(runtime.state.idrPerUsd, 20000);
      assert.equal(runtime.state.fxSource, "KENARI_IDR_PER_USD");
      assert.equal(runtime.state.models[0]?.cost.input, 0.05);
    } finally {
      cleanup();
    }
  });

  test("network refresh uses a stored oauth credential's access key", async () => {
    let authHeader: string | undefined;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://kenari.id/v1/models") {
        authHeader = (init?.headers as Record<string, string> | undefined)?.authorization;
        return jsonResponse({ data: [wire("live-a")] });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const { runtime, cleanup } = setup({ fetchImpl, env: { KENARI_IDR_PER_USD: "20000" } });
    try {
      const { ctx, publications } = refreshContext({
        allowNetwork: true,
        credential: { type: "oauth", access: "oauth-key" },
      });
      await runtime.provider.refreshModels?.(ctx);
      assert.equal(authHeader, "Bearer oauth-key");
      assert.equal(publications.length, 1);
      applyPublications(publications);
      assert.equal(runtime.state.models.length, 1);
    } finally {
      cleanup();
    }
  });

  test("aborted refresh does nothing", async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return jsonResponse({ data: [] });
    }) as unknown as typeof fetch;
    const { runtime, env, cleanup } = setup({ fetchImpl });
    try {
      env.KENARI_API_KEY = "k";
      const controller = new AbortController();
      controller.abort();
      const publications: PublishCall[] = [];
      const ctx = {
        allowNetwork: true,
        force: false,
        signal: controller.signal,
        stored: undefined,
        credential: undefined,
        publish: async (publication: PublishCall) => {
          publications.push(publication);
          return true;
        },
      } as unknown as RefreshContext;
      await runtime.provider.refreshModels?.(ctx);
      assert.equal(called, 0);
      assert.equal(publications.length, 0);
    } finally {
      cleanup();
    }
  });
});

describe("runtime.refresh registry bridge", () => {
  test("reports success and forwards providers/allowNetwork/force", async () => {
    const { runtime, cleanup } = setup();
    try {
      const calls: unknown[] = [];
      const registry: RefreshRegistry = {
        refresh: async (options) => {
          calls.push(options);
          return { aborted: false, errors: new Map() };
        },
      };
      const outcome = await runtime.refresh(registry, true, true);
      assert.deepEqual(outcome, { ok: true, published: true });
      assert.deepEqual(calls, [{ providers: ["kenari"], allowNetwork: true, force: true }]);
    } finally {
      cleanup();
    }
  });

  test("reports registry errors and aborts", async () => {
    const { runtime, cleanup } = setup();
    try {
      const failing: RefreshRegistry = {
        refresh: async () => ({ aborted: false, errors: new Map([["kenari", new Error("boom")]]) }),
      };
      assert.deepEqual(await runtime.refresh(failing, false, true), { ok: false, published: false, error: "boom" });
      const aborted: RefreshRegistry = {
        refresh: async () => ({ aborted: true, errors: new Map() }),
      };
      assert.deepEqual(await runtime.refresh(aborted, false, true), { ok: false, published: false, error: "refresh aborted" });
    } finally {
      cleanup();
    }
  });
});
