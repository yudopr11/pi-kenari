import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import kenariExtension from "../extensions/kenari.ts";

interface Notification {
  message: string;
  level: string;
}

type CommandOptions = {
  handler: (args: string, ctx: unknown) => Promise<void>;
  getArgumentCompletions?: (prefix: string) => { value: string; label: string }[] | null;
};

function fakePi(): { pi: ExtensionAPI; notifications: Notification[]; registered: { providerIds: string[]; commands: string[] }; handlers: Map<string, (...args: never[]) => unknown>; commandOptions: Map<string, CommandOptions> } {
  const notifications: Notification[] = [];
  const registered = { providerIds: [] as string[], commands: [] as string[] };
  const handlers = new Map<string, (...args: never[]) => unknown>();
  const commandOptions = new Map<string, CommandOptions>();
  const pi = {
    registerProvider: (...args: unknown[]) => {
      const first = args[0];
      if (typeof first === "string") registered.providerIds.push(first);
      else if (first && typeof first === "object" && "id" in first) registered.providerIds.push(String((first as { id: unknown }).id));
    },
    registerCommand: (name: string, options: CommandOptions) => {
      registered.commands.push(name);
      handlers.set(`command:${name}`, options.handler as never);
      commandOptions.set(name, options);
    },
    on: (event: string, handler: (...args: never[]) => unknown) => {
      handlers.set(event, handler);
    },
    registerTool: () => {
      throw new Error("unexpected registerTool");
    },
  } as unknown as ExtensionAPI;
  return { pi, notifications, registered, handlers, commandOptions };
}

function fakeCtx(
  notifications: Notification[],
  getProviderAuth?: (providerId: string) => Promise<{ auth?: { apiKey?: string }; source?: string } | undefined>,
): unknown {
  return {
    modelRegistry: {
      refresh: async () => ({ aborted: false, errors: new Map() }),
      ...(getProviderAuth ? { getProviderAuth } : {}),
    },
    ui: {
      notify: (message: string, level = "info") => {
        notifications.push({ message, level });
      },
    },
  };
}

describe("kenari extension registration", () => {
  test("registers the native provider and the /kenari command", () => {
    const { pi, registered } = fakePi();
    kenariExtension(pi);
    assert.deepEqual(registered.providerIds, ["kenari"]);
    assert.deepEqual(registered.commands, ["kenari"]);
  });

  test("completions cover subcommands and presets", () => {
    const { pi, commandOptions } = fakePi();
    kenariExtension(pi);
    const options = commandOptions.get("kenari");
    assert.ok(options?.getArgumentCompletions);
    const topLevel = options.getArgumentCompletions("r");
    assert.deepEqual(
      topLevel?.map((item) => item.value).sort(),
      ["refresh"].sort(),
    );
    const presets = options.getArgumentCompletions("preset fr");
    assert.deepEqual(presets?.map((item) => item.value), ["free"]);
    assert.equal(options.getArgumentCompletions("models x"), null);
  });

  test("help and unknown subcommands notify the right level", async () => {
    const { pi, notifications, handlers } = fakePi();
    kenariExtension(pi);
    const handler = handlers.get("command:kenari") as (args: string, ctx: unknown) => Promise<void>;
    assert.ok(handler);
    await handler("help", fakeCtx(notifications));
    assert.equal(notifications.at(-1)?.level, "info");
    assert.match(notifications.at(-1)?.message ?? "", /\/kenari — status/);
    await handler("bogus", fakeCtx(notifications));
    assert.equal(notifications.at(-1)?.level, "warning");
    assert.match(notifications.at(-1)?.message ?? "", /Unknown \/kenari subcommand "bogus"/);
  });

  test("models subcommand lists rendered models without network", async () => {
    const { pi, notifications, handlers } = fakePi();
    kenariExtension(pi);
    const handler = handlers.get("command:kenari") as (args: string, ctx: unknown) => Promise<void>;
    assert.ok(handler);
    await handler("models deepseek-v4-1-flash-1214", fakeCtx(notifications));
    const message = notifications.at(-1)?.message ?? "";
    assert.equal(notifications.at(-1)?.level, "info");
    assert.match(message, /Kenari models:/);
    assert.match(message, /deepseek-v4-1-flash-1214/);
  });

  test("no match filter yields the empty table message", async () => {
    const { pi, notifications, handlers } = fakePi();
    kenariExtension(pi);
    const handler = handlers.get("command:kenari") as (args: string, ctx: unknown) => Promise<void>;
    assert.ok(handler);
    await handler("models zzzz-no-such-model-zzzz", fakeCtx(notifications));
    assert.match(notifications.at(-1)?.message ?? "", /No Kenari models match/);
  });
});

describe("kenari command credentials", () => {
  test("balance uses Pi's resolved stored credential when env is absent", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.KENARI_API_KEY;
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    const tempAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-kenari-ext-"));
    const calls: { url: string; authorization: string | undefined }[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, authorization: headers.authorization });
      if (url.endsWith("/v1/account/balance")) {
        return new Response(
          JSON.stringify({ balance_micro_idr: 2_000_000, reserved_micro_idr: 500_000, available_micro_idr: 1_500_000, currency: "IDR" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    delete process.env.KENARI_API_KEY;
    process.env.PI_CODING_AGENT_DIR = tempAgentDir;
    try {
      const { pi, notifications, handlers } = fakePi();
      kenariExtension(pi);
      const handler = handlers.get("command:kenari") as (args: string, ctx: unknown) => Promise<void>;
      assert.ok(handler);
      const ctx = fakeCtx(notifications, async (providerId) => {
        assert.equal(providerId, "kenari");
        return { auth: { apiKey: "kn-browserlogin123" }, source: "OAuth" };
      });
      await handler("balance", ctx);
      assert.equal(notifications.at(-1)?.level, "info");
      assert.match(notifications.at(-1)?.message ?? "", /Kenari balance:/);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.authorization, "Bearer kn-browserlogin123");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.KENARI_API_KEY;
      else process.env.KENARI_API_KEY = originalKey;
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      fs.rmSync(tempAgentDir, { recursive: true, force: true });
    }
  });
});

describe("kenari tools command", () => {
  test("shows disabled tools by default and persists selections", async () => {
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    const tempAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-kenari-tools-ext-"));
    process.env.PI_CODING_AGENT_DIR = tempAgentDir;
    try {
      const { pi, notifications, handlers } = fakePi();
      kenariExtension(pi);
      const handler = handlers.get("command:kenari") as (args: string, ctx: unknown) => Promise<void>;
      assert.ok(handler);
      const ctx = fakeCtx(notifications);

      await handler("tools", ctx);
      assert.match(notifications.at(-1)?.message ?? "", /Kenari server tools: none \(default\)/);
      assert.match(notifications.at(-1)?.message ?? "", /\[off\] kenari:web_search \(paid\)/);

      await handler("tools web_search, kenari:datetime", ctx);
      assert.equal(notifications.at(-1)?.level, "info");
      assert.match(notifications.at(-1)?.message ?? "", /enabled: web_search, datetime/);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tempAgentDir, "kenari.json"), "utf8")).serverTools, ["web_search", "datetime"]);

      await handler("tools all", ctx);
      assert.match(notifications.at(-1)?.message ?? "", /enabled: web_search, web_fetch, x_search, datetime/);

      await handler("tools none", ctx);
      assert.match(notifications.at(-1)?.message ?? "", /disabled/);

      await handler("tools bogus", ctx);
      assert.equal(notifications.at(-1)?.level, "error");
      assert.match(notifications.at(-1)?.message ?? "", /unknown tool\(s\): bogus/);

      await handler("tools", ctx);
      assert.match(notifications.at(-1)?.message ?? "", /Kenari server tools: none \(default\)/);
    } finally {
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      fs.rmSync(tempAgentDir, { recursive: true, force: true });
    }
  });
});
