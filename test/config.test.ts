import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  agentDir,
  configPath,
  loadConfig,
  loadSnapshot,
  normalizeOrigin,
  readSecretsKey,
  resolveKeyInfo,
  savePreset,
  snapshotBody,
  SNAPSHOT_FILE,
} from "../src/config.ts";
import { parseCatalog } from "../src/catalog.ts";

function tempHome(): { home: string; cleanup: () => void } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-kenari-test-"));
  return { home, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), "utf8");
}

describe("agentDir / configPath", () => {
  test("default is ~/.pi/agent", () => {
    assert.equal(agentDir({}, "C:/Users/x"), path.join("C:/Users/x", ".pi", "agent"));
    assert.equal(configPath({}, "C:/Users/x"), path.join("C:/Users/x", ".pi", "agent", "kenari.json"));
  });

  test("PI_CODING_AGENT_DIR wins and expands ~", () => {
    assert.equal(agentDir({ PI_CODING_AGENT_DIR: "~/custom" }, "C:/Users/x"), path.join("C:/Users/x", "custom"));
    assert.equal(agentDir({ PI_CODING_AGENT_DIR: "~/custom" }, "C:/Users/x"), path.join("C:/Users/x", "custom"));
    assert.equal(agentDir({ PI_CODING_AGENT_DIR: "D:/agent" }, "C:/Users/x"), "D:/agent");
    assert.equal(agentDir({ PI_CODING_AGENT_DIR: "  ~  " }, "C:/Users/x"), "C:/Users/x");
  });
});

describe("normalizeOrigin", () => {
  test("keeps https origin and path prefix without trailing slash", () => {
    assert.equal(normalizeOrigin("https://kenari.id/"), "https://kenari.id");
    assert.equal(normalizeOrigin(" https://proxy.example/prefix/ "), "https://proxy.example/prefix");
    assert.equal(normalizeOrigin("https://kenari.id:8443/v1"), "https://kenari.id:8443/v1");
  });

  test("allows plain http only for loopback or when opted in", () => {
    assert.equal(normalizeOrigin("http://localhost:8080"), "http://localhost:8080");
    assert.equal(normalizeOrigin("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
    assert.throws(() => normalizeOrigin("http://kenari.id"), /plain http/);
    assert.equal(normalizeOrigin("http://kenari.id", true), "http://kenari.id");
  });

  test("rejects credentials, query, fragment and bad input", () => {
    assert.throws(() => normalizeOrigin("https://user:pass@kenari.id"), /credentials/);
    assert.throws(() => normalizeOrigin("https://kenari.id/?x=1"), /query or fragment/);
    assert.throws(() => normalizeOrigin("https://kenari.id/#top"), /query or fragment/);
    assert.throws(() => normalizeOrigin("ftp://kenari.id"), /must use https/);
    assert.throws(() => normalizeOrigin("not a url"), /invalid origin/);
  });
});

describe("loadConfig", () => {
  test("defaults when the file is missing", () => {
    const { home, cleanup } = tempHome();
    try {
      const loaded = loadConfig({}, home);
      assert.deepEqual(loaded.config, { preset: "all", idrPerUsd: null, origin: "https://kenari.id", serverTools: [] });
      assert.deepEqual(loaded.warnings, []);
    } finally {
      cleanup();
    }
  });

  test("reads preset, idrPerUsd and origin from kenari.json", () => {
    const { home, cleanup } = tempHome();
    try {
      writeJson(configPath({}, home), { preset: "free", idrPerUsd: 17000, origin: "https://proxy.example/k" });
      const loaded = loadConfig({}, home);
      assert.deepEqual(loaded.config, { preset: "free", idrPerUsd: 17000, origin: "https://proxy.example/k", serverTools: [] });
      assert.deepEqual(loaded.warnings, []);
    } finally {
      cleanup();
    }
  });

  test("an id list preset passes through", () => {
    const { home, cleanup } = tempHome();
    try {
      writeJson(configPath({}, home), { preset: ["b", "a"] });
      assert.deepEqual(loadConfig({}, home).config.preset, ["b", "a"]);
    } finally {
      cleanup();
    }
  });

  test("invalid preset and rate become warnings with defaults", () => {
    const { home, cleanup } = tempHome();
    try {
      writeJson(configPath({}, home), { preset: 42, idrPerUsd: -1, origin: "http://kenari.id" });
      const loaded = loadConfig({}, home);
      assert.equal(loaded.config.preset, "all");
      assert.equal(loaded.config.idrPerUsd, null);
      assert.equal(loaded.config.origin, "https://kenari.id");
      assert.equal(loaded.warnings.length, 3);
    } finally {
      cleanup();
    }
  });

  test("malformed JSON warns and uses defaults", () => {
    const { home, cleanup } = tempHome();
    try {
      fs.mkdirSync(path.dirname(configPath({}, home)), { recursive: true });
      fs.writeFileSync(configPath({}, home), "{not json", "utf8");
      const loaded = loadConfig({}, home);
      assert.equal(loaded.config.preset, "all");
      assert.match(loaded.warnings[0] ?? "", /cannot read/);
    } finally {
      cleanup();
    }
  });

  test("environment overrides file", () => {
    const { home, cleanup } = tempHome();
    try {
      writeJson(configPath({}, home), { preset: "free", idrPerUsd: 17000, origin: "https://file.example" });
      const loaded = loadConfig(
        { KENARI_IDR_PER_USD: "18500", KENARI_BASE_URL: "https://env.example/v1" } as NodeJS.ProcessEnv,
        home,
      );
      assert.equal(loaded.config.preset, "free");
      assert.equal(loaded.config.idrPerUsd, 18500);
      assert.equal(loaded.config.origin, "https://env.example/v1");
    } finally {
      cleanup();
    }
  });

  test("invalid env rate is ignored with a warning, file rate used instead", () => {
    const { home, cleanup } = tempHome();
    try {
      writeJson(configPath({}, home), { idrPerUsd: 17000 });
      const loaded = loadConfig({ KENARI_IDR_PER_USD: "abc" } as NodeJS.ProcessEnv, home);
      assert.equal(loaded.config.idrPerUsd, 17000);
      assert.match(loaded.warnings[0] ?? "", /KENARI_IDR_PER_USD/);
    } finally {
      cleanup();
    }
  });

  test("KENARI_ALLOW_HTTP permits a plain http origin", () => {
    const { home, cleanup } = tempHome();
    try {
      const loaded = loadConfig({ KENARI_BASE_URL: "http://gateway.lan", KENARI_ALLOW_HTTP: "1" } as NodeJS.ProcessEnv, home);
      assert.equal(loaded.config.origin, "http://gateway.lan");
    } finally {
      cleanup();
    }
  });
});

describe("savePreset", () => {
  test("writes the preset and keeps other keys", () => {
    const { home, cleanup } = tempHome();
    try {
      writeJson(configPath({}, home), { idrPerUsd: 17000, note: "keep" });
      const file = savePreset("agentic", {}, home);
      assert.equal(file, configPath({}, home));
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.deepEqual(saved, { idrPerUsd: 17000, note: "keep", preset: "agentic" });
      assert.equal(fs.existsSync(`${file}.tmp`), false);
    } finally {
      cleanup();
    }
  });

  test("creates the agent directory when missing", () => {
    const { home, cleanup } = tempHome();
    try {
      const file = savePreset(["a", "b"], {}, home);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { preset: ["a", "b"] });
    } finally {
      cleanup();
    }
  });
});

describe("keys", () => {
  test("readSecretsKey reads KENARI_API_KEY and ignores others", () => {
    const { home, cleanup } = tempHome();
    try {
      assert.equal(readSecretsKey({}, home), null);
      writeJson(path.join(agentDir({}, home), "secrets.json"), { OTHER: "x", KENARI_API_KEY: "  abc  " });
      assert.equal(readSecretsKey({}, home), "abc");
      writeJson(path.join(agentDir({}, home), "secrets.json"), { KENARI_API_KEY: 42 });
      assert.equal(readSecretsKey({}, home), null);
    } finally {
      cleanup();
    }
  });

  test("resolveKeyInfo prefers credential, then env, then secrets.json", () => {
    const { home, cleanup } = tempHome();
    try {
      assert.equal(resolveKeyInfo({ env: {}, home }), null);
      assert.deepEqual(resolveKeyInfo({ env: { KENARI_API_KEY: "env-key" } as NodeJS.ProcessEnv, home }), {
        key: "env-key",
        source: "environment",
      });
      writeJson(path.join(agentDir({}, home), "secrets.json"), { KENARI_API_KEY: "file-key" });
      assert.deepEqual(resolveKeyInfo({ env: {}, home }), { key: "file-key", source: "secrets.json" });
      assert.deepEqual(
        resolveKeyInfo({ credential: { type: "api_key", key: "cred-key" }, env: { KENARI_API_KEY: "env-key" } as NodeJS.ProcessEnv, home }),
        { key: "cred-key", source: "credential" },
      );
      assert.deepEqual(
        resolveKeyInfo({ credential: { type: "oauth", access: "oauth-key" }, env: { KENARI_API_KEY: "env-key" } as NodeJS.ProcessEnv, home }),
        { key: "oauth-key", source: "credential" },
      );
      assert.deepEqual(
        resolveKeyInfo({ credential: { type: "oauth" }, env: { KENARI_API_KEY: "env-key" } as NodeJS.ProcessEnv, home }),
        { key: "env-key", source: "environment" },
      );
    } finally {
      cleanup();
    }
  });
});

describe("loadSnapshot", () => {
  test("loads a valid snapshot", () => {
    const { home, cleanup } = tempHome();
    try {
      const specs = parseCatalog({
        data: [
          {
            id: "m1",
            name: "M1",
            endpoints: ["chat"],
            protocols: ["openai-chat"],
            modalities: { input: ["text"] },
            reasoning_options: [],
            reasoning_toggle: true,
          },
        ],
      }).models;
      const file = path.join(home, "snapshot.json");
      fs.writeFileSync(
        file,
        snapshotBody({
          version: 1,
          fetchedAt: 1800000000,
          origin: "https://kenari.id",
          idrPerUsd: 18500,
          fxSource: "test",
          specs,
        }),
        "utf8",
      );
      const loaded = loadSnapshot(file);
      assert.deepEqual(loaded.warnings, []);
      assert.equal(loaded.snapshot.fetchedAt, 1800000000);
      assert.equal(loaded.snapshot.idrPerUsd, 18500);
      assert.equal(loaded.snapshot.specs.length, 1);
      assert.equal(loaded.snapshot.specs[0]?.id, "m1");
    } finally {
      cleanup();
    }
  });

  test("missing file yields an empty snapshot without warnings", () => {
    const loaded = loadSnapshot(path.join(os.tmpdir(), "pi-kenari-missing-never-exists.json"));
    assert.deepEqual(loaded.snapshot.specs, []);
    assert.deepEqual(loaded.warnings, []);
    assert.equal(loaded.snapshot.idrPerUsd, null);
  });

  test("malformed specs are dropped with a warning", () => {
    const { home, cleanup } = tempHome();
    try {
      const file = path.join(home, "snapshot.json");
      fs.writeFileSync(file, JSON.stringify({ version: 1, fetchedAt: 1, specs: [{ id: "bad" }] }), "utf8");
      const loaded = loadSnapshot(file);
      assert.equal(loaded.snapshot.specs.length, 0);
      assert.match(loaded.warnings[0] ?? "", /malformed specs/);
    } finally {
      cleanup();
    }
  });

  test("broken JSON yields an empty snapshot with a warning", () => {
    const { home, cleanup } = tempHome();
    try {
      const file = path.join(home, "snapshot.json");
      fs.writeFileSync(file, "nope", "utf8");
      const loaded = loadSnapshot(file);
      assert.equal(loaded.snapshot.specs.length, 0);
      assert.match(loaded.warnings[0] ?? "", /cannot read bundled snapshot/);
    } finally {
      cleanup();
    }
  });

  test("the bundled snapshot exists and holds chat specs", () => {
    const loaded = loadSnapshot(SNAPSHOT_FILE);
    assert.equal(loaded.warnings.length, 0);
    assert.ok(loaded.snapshot.specs.length >= 60, `expected at least 60 specs, got ${loaded.snapshot.specs.length}`);
    assert.ok((loaded.snapshot.idrPerUsd ?? 0) > 1000);
  });
});
