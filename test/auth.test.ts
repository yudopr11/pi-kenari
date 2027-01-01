import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import {
  LOGIN_TIMEOUT_MS,
  buildLoginUrl,
  createPkce,
  createState,
  defaultHostLabel,
  loginWithBrowser,
  startCallbackServer,
} from "../src/auth.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("PKCE and state", () => {
  test("creates an S256 PKCE pair with an unpadded base64url verifier", () => {
    const pkce = createPkce();
    assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(createHash("sha256").update(pkce.verifier).digest("base64url"), pkce.challenge);
    assert.match(pkce.challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(pkce.verifier, createPkce().verifier);
  });

  test("creates 32 random bytes of hex state", () => {
    const state = createState();
    assert.match(state, /^[0-9a-f]{64}$/);
    assert.notEqual(state, createState());
  });

  test("login timeout matches kenari-cli's 5 minutes", () => {
    assert.equal(LOGIN_TIMEOUT_MS, 300_000);
  });
});

describe("buildLoginUrl", () => {
  test("builds the /cli-auth URL with encoded parameters", () => {
    const url = buildLoginUrl({
      origin: "https://kenari.id/",
      challenge: "a+b/c",
      state: "s t",
      port: 4321,
      host: "my machine",
    });
    assert.equal(url, "https://kenari.id/cli-auth?challenge=a%2Bb%2Fc&state=s%20t&port=4321&host=my%20machine");
  });

  test("keeps a configured origin path prefix", () => {
    const url = buildLoginUrl({
      origin: "https://example.test/base/",
      challenge: "c",
      state: "s",
      port: 1,
      host: "h",
    });
    assert.ok(url.startsWith("https://example.test/base/cli-auth?"));
  });
});

describe("defaultHostLabel", () => {
  test("prefers HOSTNAME, then COMPUTERNAME, then os hostname", () => {
    assert.equal(defaultHostLabel({ HOSTNAME: "  host-a  ", COMPUTERNAME: "computer-b" }, () => "os-host"), "host-a");
    assert.equal(defaultHostLabel({ COMPUTERNAME: "computer-b" }, () => "os-host"), "computer-b");
    assert.equal(defaultHostLabel({}, () => "  os-host  "), "os-host");
  });

  test("falls back to a generic label when everything is empty or fails", () => {
    assert.equal(defaultHostLabel({}, () => "   "), "this machine");
    assert.equal(
      defaultHostLabel({}, () => {
        throw new Error("no hostname");
      }),
      "this machine",
    );
  });
});

describe("loginWithBrowser", () => {
  test("rejects wrong state and missing code, then accepts the callback and exchanges the code", async () => {
    let authUrl = "";
    let callbackDone: Promise<void> | undefined;
    let callbackError: unknown;
    const tokenRequests: { method: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/cli-auth/token")) {
        tokenRequests.push({
          method: init?.method ?? "",
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return jsonResponse({ key: "kn-abcdefgh12345678", prefix: "kn-abcd" });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;

    const grant = await loginWithBrowser({
      origin: "https://kenari.id",
      fetchImpl,
      host: "test-host",
      timeoutMs: 3000,
      onAuthUrl: (url) => {
        authUrl = url;
        callbackDone = (async () => {
          try {
            const parsed = new URL(url);
            const port = parsed.searchParams.get("port");
            const state = parsed.searchParams.get("state");
            assert.ok(port);
            assert.ok(state);
            const base = `http://127.0.0.1:${port}/callback`;
            const wrongState = await fetch(`${base}?state=wrong&code=abc`);
            assert.equal(wrongState.status, 400);
            const wrongPath = await fetch(`http://127.0.0.1:${port}/other?state=${state}&code=abc`);
            assert.equal(wrongPath.status, 404);
            const missingCode = await fetch(`${base}?state=${state}`);
            assert.equal(missingCode.status, 400);
            const ok = await fetch(`${base}?state=${state}&code=code-123`);
            assert.equal(ok.status, 200);
            assert.match(await ok.text(), /You are signed in/);
          } catch (error) {
            callbackError = error;
          }
        })();
      },
    });
    await callbackDone;
    assert.equal(callbackError, undefined);

    assert.deepEqual(grant, { key: "kn-abcdefgh12345678", prefix: "kn-abcd" });
    const parsed = new URL(authUrl);
    assert.equal(parsed.origin + parsed.pathname, "https://kenari.id/cli-auth");
    assert.equal(parsed.searchParams.get("host"), "test-host");
    const port = parsed.searchParams.get("port") ?? "";
    assert.match(port, /^[0-9]+$/);
    assert.ok(Number(port) > 0 && Number(port) <= 65535);
    const challenge = parsed.searchParams.get("challenge") ?? "";
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.match(parsed.searchParams.get("state") ?? "", /^[0-9a-f]{64}$/);
    assert.equal(tokenRequests.length, 1);
    assert.equal(tokenRequests[0]?.method, "POST");
    assert.equal(tokenRequests[0]?.headers.authorization, undefined);
    assert.equal(tokenRequests[0]?.headers["content-type"], "application/json");
    assert.equal(tokenRequests[0]?.body.code, "code-123");
    assert.equal(createHash("sha256").update(String(tokenRequests[0]?.body.verifier)).digest("base64url"), challenge);
  });

  test("rejects an OAuth error callback and escapes its error page", async () => {
    let callbackDone: Promise<void> | undefined;
    let callbackError: unknown;
    const pending = loginWithBrowser({
      origin: "https://kenari.id",
      timeoutMs: 1000,
      onAuthUrl: (url) => {
        callbackDone = (async () => {
          try {
            const parsed = new URL(url);
            const port = parsed.searchParams.get("port");
            const state = parsed.searchParams.get("state");
            assert.ok(port);
            assert.ok(state);
            const query = new URLSearchParams({ state, error: "access_denied", error_description: "<script>alert(1)</script>" });
            const response = await fetch(`http://127.0.0.1:${port}/callback?${query.toString()}`);
            assert.equal(response.status, 400);
            const body = await response.text();
            assert.match(body, /access_denied/);
            assert.match(body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
            assert.equal(body.includes("<script>"), false);
          } catch (error) {
            callbackError = error;
          }
        })();
      },
    });
    await assert.rejects(() => pending, /login failed: access_denied/);
    await callbackDone;
    assert.equal(callbackError, undefined);
  });

  test("times out when the browser never calls back", async () => {
    let seenUrl = "";
    await assert.rejects(
      () =>
        loginWithBrowser({
          origin: "https://kenari.id",
          timeoutMs: 25,
          onAuthUrl: (url) => {
            seenUrl = url;
          },
        }),
      /login timed out, run \/login kenari again/,
    );
    assert.ok(seenUrl.startsWith("https://kenari.id/cli-auth?"));
  });

  test("cancels on abort while waiting for the callback", async () => {
    const controller = new AbortController();
    await assert.rejects(
      () =>
        loginWithBrowser({
          origin: "https://kenari.id",
          signal: controller.signal,
          onAuthUrl: () => {
            controller.abort();
          },
        }),
      /Login cancelled/,
    );
  });

  test("throws immediately when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        loginWithBrowser({
          origin: "https://kenari.id",
          signal: controller.signal,
          onAuthUrl: () => {
            throw new Error("should not be called");
          },
        }),
      /Login cancelled/,
    );
  });
});

describe("callback server lifecycle", () => {
  test("claims the first valid callback and rejects duplicates with 409", async () => {
    const state = createState();
    const server = await startCallbackServer({ state, timeoutMs: 1000 });
    try {
      const first = await fetch(`http://127.0.0.1:${server.port}/callback?state=${state}&code=first-code`);
      assert.equal(first.status, 200);
      await first.text();
      const second = await fetch(`http://127.0.0.1:${server.port}/callback?state=${state}&code=second-code`);
      assert.equal(second.status, 409);
      await second.text();
      assert.equal(await server.waitForCode(), "first-code");
    } finally {
      server.close();
    }
  });

  test("closing the server rejects a pending wait", async () => {
    const server = await startCallbackServer({ state: createState(), timeoutMs: 1000 });
    const waiting = server.waitForCode();
    const assertion = assert.rejects(waiting, /OAuth callback server closed/);
    server.close();
    await assertion;
  });

  test("accepts a case-insensitive Host header", async () => {
    const state = createState();
    const server = await startCallbackServer({ state, timeoutMs: 1000 });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/callback?state=${state}&code=host-code`, {
        headers: { host: `LOCALHOST:${server.port}` },
      });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(await server.waitForCode(), "host-code");
    } finally {
      server.close();
    }
  });
});
