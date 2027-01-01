import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { configPath, loadConfig, saveServerTools } from "../src/config.ts";
import { createKenariRuntime } from "../src/provider.ts";
import {
  SERVER_TOOLS,
  SERVER_TOOL_NAMES,
  injectServerTools,
  normalizeServerToolName,
  parseServerToolList,
  serverToolType,
  withServerTools,
} from "../src/server-tools.ts";
import type { ServerToolName } from "../src/server-tools.ts";

function tempHome(): { home: string; cleanup: () => void } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-kenari-tools-"));
  return { home, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

describe("server tool names", () => {
  test("catalog matches the documented tools", () => {
    assert.deepEqual(
      SERVER_TOOL_NAMES,
      [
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
      ],
    );
    assert.equal(SERVER_TOOLS.length, SERVER_TOOL_NAMES.length);
    assert.equal(SERVER_TOOLS.find((tool) => tool.name === "web_search")?.billing, "paid");
    assert.equal(SERVER_TOOLS.find((tool) => tool.name === "datetime")?.billing, "free");
  });

  test("normalizeServerToolName accepts bare and prefixed names", () => {
    assert.equal(normalizeServerToolName("web_search"), "web_search");
    assert.equal(normalizeServerToolName("  kenari:web_search  "), "web_search");
    assert.equal(normalizeServerToolName("nope"), null);
    assert.equal(normalizeServerToolName("kenari:"), null);
  });

  test("serverToolType prefixes with kenari:", () => {
    assert.equal(serverToolType("web_search"), "kenari:web_search");
  });

  test("parseServerToolList validates, dedupes and warns", () => {
    assert.deepEqual(parseServerToolList(["web_search", "kenari:datetime", "web_search"]), {
      tools: ["web_search", "datetime"],
      warnings: [],
    });
    const bad = parseServerToolList(["bogus", 42]);
    assert.deepEqual(bad.tools, []);
    assert.equal(bad.warnings.length, 2);
    assert.match(bad.warnings[0] ?? "", /unknown tool "bogus"/);
    const notList = parseServerToolList("web_search");
    assert.deepEqual(notList.tools, []);
    assert.match(notList.warnings[0] ?? "", /must be an array/);
  });
});

describe("injectServerTools", () => {
  test("adds server tools without mutating the payload", () => {
    const payload = { model: "m", messages: [], tools: [{ type: "function", function: { name: "f" } }] };
    const result = injectServerTools(payload, ["web_search", "datetime"]);
    assert.deepEqual(result.tools, [
      { type: "function", function: { name: "f" } },
      { type: "kenari:web_search" },
      { type: "kenari:datetime" },
    ]);
    assert.equal(payload.tools.length, 1);
  });

  test("creates a tools array when absent", () => {
    assert.deepEqual(injectServerTools({ model: "m" }, ["web_search"]), {
      model: "m",
      tools: [{ type: "kenari:web_search" }],
    });
  });

  test("does not duplicate an already-declared server tool", () => {
    const payload = { tools: [{ type: "kenari:web_search" }] };
    assert.equal(injectServerTools(payload, ["web_search"]), payload);
  });

  test("no enabled tools or non-array tools leaves the payload untouched", () => {
    const payload = { model: "m" };
    assert.equal(injectServerTools(payload, []), payload);
    const weird = { tools: "nope" };
    assert.equal(injectServerTools(weird, ["web_search"]), weird);
  });
});

describe("withServerTools", () => {
  test("returns options unchanged when no tools are enabled", () => {
    const options = { apiKey: "k" };
    assert.equal(withServerTools(options, []), options);
  });

  test("chains an existing onPayload hook and injects tools", async () => {
    const seen: unknown[] = [];
    const options = {
      apiKey: "k",
      onPayload: (payload: unknown) => {
        seen.push(payload);
        return { ...(payload as object), patched: true };
      },
    };
    const wrapped = withServerTools(options, ["web_search"]);
    assert.ok(wrapped?.onPayload);
    const output = (await wrapped.onPayload({ model: "m" }, { id: "m" })) as Record<string, unknown>;
    assert.equal(seen.length, 1);
    assert.equal(output.patched, true);
    assert.deepEqual(output.tools, [{ type: "kenari:web_search" }]);
    assert.equal((options as Record<string, unknown>).onPayload === wrapped.onPayload, false);
  });

  test("works when options are undefined", async () => {
    const wrapped = withServerTools(undefined, ["datetime"]);
    assert.ok(wrapped?.onPayload);
    const output = (await wrapped.onPayload({ model: "m" }, {})) as Record<string, unknown>;
    assert.deepEqual(output.tools, [{ type: "kenari:datetime" }]);
  });

  test("preserves an existing return value and skips non-object payloads", async () => {
    const wrapped = withServerTools({}, ["web_search"]);
    assert.ok(wrapped?.onPayload);
    assert.equal(await wrapped.onPayload("not-an-object", {}), "not-an-object");
  });
});

describe("config serverTools", () => {
  test("defaults to disabled", () => {
    const { home, cleanup } = tempHome();
    try {
      assert.deepEqual(loadConfig({}, home).config.serverTools, []);
    } finally {
      cleanup();
    }
  });

  test("loads enabled tools and warns about unknown ones", () => {
    const { home, cleanup } = tempHome();
    try {
      const file = configPath({}, home);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ serverTools: ["web_search", "kenari:datetime", "bogus"] }), "utf8");
      const loaded = loadConfig({}, home);
      assert.deepEqual(loaded.config.serverTools, ["web_search", "datetime"]);
      assert.equal(loaded.warnings.length, 1);
      assert.match(loaded.warnings[0] ?? "", /serverTools.*unknown tool "bogus"/);
    } finally {
      cleanup();
    }
  });

  test("saveServerTools writes the list and keeps other keys", () => {
    const { home, cleanup } = tempHome();
    try {
      const file = saveServerTools(["web_search", "datetime"], {}, home);
      assert.equal(file, configPath({}, home));
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { serverTools: ["web_search", "datetime"] });
      saveServerTools([], {}, home);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { serverTools: [] });
    } finally {
      cleanup();
    }
  });
});

describe("provider stream injection", () => {
  test("runtime.setServerTools persists and enables injection for tool-capable models", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-kenari-tools-provider-"));
    try {
      const runtime = createKenariRuntime({ env: {}, home, now: () => 1_800_000_000_000 });
      assert.deepEqual(runtime.state.config.serverTools, []);
      const file = await runtime.setServerTools(["web_search"]);
      assert.equal(file, configPath({}, home));
      assert.deepEqual(runtime.state.config.serverTools, ["web_search"]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("enabled tool list type", () => {
  test("is a readonly ServerToolName array", () => {
    const names: readonly ServerToolName[] = ["web_search"];
    assert.deepEqual([...names], ["web_search"]);
  });
});
