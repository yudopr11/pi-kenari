import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  Gateway,
  GatewayError,
  fetchIdrPerUsd,
  isKenariKey,
  parseBalance,
  parseQuota,
  redactCapped,
} from "../src/gateway.ts";

type FetchArgs = { url: string; headers: Record<string, string>; redirect: string; signal: AbortSignal | null };

function mockFetch(
  responses: Record<string, { status?: number; body?: unknown; throw?: Error }>,
): { fetchImpl: typeof fetch; calls: FetchArgs[] } {
  const calls: FetchArgs[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, headers, redirect: String(init?.redirect), signal: (init?.signal as AbortSignal | undefined) ?? null });
    const route = Object.keys(responses).find((key) => url.startsWith(key));
    if (!route) throw new Error(`unexpected fetch ${url}`);
    const response = responses[route];
    if (!response) throw new Error(`missing response for ${url}`);
    if (response.throw) throw response.throw;
    const text = typeof response.body === "string" ? response.body : JSON.stringify(response.body);
    return new Response(text, { status: response.status ?? 200 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function gateway(fetchImpl: typeof fetch, key: string | null = "secret-key", origin = "https://kenari.id"): Gateway {
  return new Gateway({ origin, key, fetchImpl, timeoutMs: 1000 });
}

describe("redactCapped", () => {
  test("replaces long token-like runs and caps the text", () => {
    const token = "a".repeat(40);
    assert.equal(redactCapped(`bad key ${token} here`), "bad key [redacted] here");
    const long = "word ".repeat(80);
    const redacted = redactCapped(long);
    assert.equal(redacted.length, 201);
    assert.ok(redacted.endsWith("…"));
  });

  test("keeps short text untouched", () => {
    assert.equal(redactCapped("short message"), "short message");
  });
});

describe("Gateway requests", () => {
  test("sends bearer auth, accept json and no redirects", async () => {
    const { fetchImpl, calls } = mockFetch({ "https://kenari.id/v1/models": { body: { data: [] } } });
    await gateway(fetchImpl).catalog();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "https://kenari.id/v1/models");
    assert.equal(calls[0]?.headers.authorization, "Bearer secret-key");
    assert.equal(calls[0]?.headers.accept, "application/json");
    assert.equal(calls[0]?.redirect, "error");
    assert.ok(calls[0]?.signal);
  });

  test("omits the authorization header without a key", async () => {
    const { fetchImpl, calls } = mockFetch({ "https://kenari.id/v1/models": { body: { data: [] } } });
    await gateway(fetchImpl, null).catalog();
    assert.equal(calls[0]?.headers.authorization, undefined);
  });

  test("strips trailing slashes from the origin", async () => {
    const { fetchImpl, calls } = mockFetch({ "https://kenari.id/v1/models": { body: { data: [] } } });
    await gateway(fetchImpl, "k", "https://kenari.id///").catalog();
    assert.equal(calls[0]?.url, "https://kenari.id/v1/models");
  });

  test("401 maps to unauthorized with a key hint", async () => {
    const { fetchImpl } = mockFetch({
      "https://kenari.id/v1/models": { status: 401, body: { error: { message: "bad key" } } },
    });
    await assert.rejects(
      () => gateway(fetchImpl).catalog(),
      (error: unknown) => error instanceof GatewayError && error.kind === "unauthorized" && error.status === 401,
    );
  });

  test("403 on account with restricted_key_not_allowed maps to restricted", async () => {
    const { fetchImpl } = mockFetch({
      "https://kenari.id/v1/account/balance": {
        status: 403,
        body: { error: { code: "restricted_key_not_allowed", message: "nope" } },
      },
    });
    await assert.rejects(
      () => gateway(fetchImpl).balance(),
      (error: unknown) => error instanceof GatewayError && error.kind === "restricted" && /restricted key/.test(error.message),
    );
  });

  test("shared_key_not_allowed maps to restricted mentioning shared", async () => {
    const { fetchImpl } = mockFetch({
      "https://kenari.id/v1/account/quota": { status: 403, body: { error: { code: "shared_key_not_allowed" } } },
    });
    await assert.rejects(
      () => gateway(fetchImpl).quota(),
      (error: unknown) => error instanceof GatewayError && error.kind === "restricted" && /shared key/.test(error.message),
    );
  });

  test("403 restricted codes only count for the account endpoints", async () => {
    const { fetchImpl } = mockFetch({
      "https://kenari.id/v1/models": {
        status: 403,
        body: { error: { code: "restricted_key_not_allowed", message: "denied" } },
      },
    });
    await assert.rejects(
      () => gateway(fetchImpl).catalog(),
      (error: unknown) => error instanceof GatewayError && error.kind === "unauthorized",
    );
  });

  test("429 and 5xx carry the retry hint and redact long details", async () => {
    const { fetchImpl } = mockFetch({
      "https://kenari.id/v1/models": { status: 429, body: { error: { message: `slow down ${"z".repeat(40)}` } } },
    });
    await assert.rejects(
      () => gateway(fetchImpl).catalog(),
      (error: unknown) =>
        error instanceof GatewayError &&
        error.kind === "http" &&
        error.status === 429 &&
        /Try again in a minute/.test(error.message) &&
        error.message.includes("[redacted]") &&
        !error.message.includes("z".repeat(24)),
    );
  });

  test("non-JSON body yields a shape error on success status", async () => {
    const { fetchImpl } = mockFetch({ "https://kenari.id/v1/models": { body: "<html>oops</html>" } });
    await assert.rejects(
      () => gateway(fetchImpl).catalog(),
      (error: unknown) => error instanceof GatewayError && error.kind === "shape" && /not valid JSON/.test(error.message),
    );
  });

  test("JSON array body yields a shape error", async () => {
    const { fetchImpl } = mockFetch({ "https://kenari.id/v1/models": { body: ["a"] } });
    await assert.rejects(
      () => gateway(fetchImpl).catalog(),
      (error: unknown) => error instanceof GatewayError && error.kind === "shape" && /not a JSON object/.test(error.message),
    );
  });

  test("network failure includes the cause", async () => {
    const { fetchImpl } = mockFetch({
      "https://kenari.id/v1/models": { throw: new Error("connect refused") },
    });
    await assert.rejects(
      () => gateway(fetchImpl).catalog(),
      (error: unknown) => error instanceof GatewayError && error.kind === "network" && /connect refused/.test(error.message),
    );
  });

  test("catalog body without data[] is a shape error", async () => {
    const { fetchImpl } = mockFetch({ "https://kenari.id/v1/models": { body: { object: "list" } } });
    await assert.rejects(
      () => gateway(fetchImpl).catalog(),
      (error: unknown) => error instanceof GatewayError && error.kind === "shape" && /no data/.test(error.message),
    );
  });
});

describe("isKenariKey", () => {
  test("accepts kn- keys with at least 8 body characters", () => {
    assert.equal(isKenariKey("kn-12345678"), true);
    assert.equal(isKenariKey("kn-abc_DEF-123"), true);
    assert.equal(isKenariKey("kn-short"), false);
    assert.equal(isKenariKey("sk-12345678"), false);
    assert.equal(isKenariKey("kn-with space"), false);
    assert.equal(isKenariKey(42), false);
  });
});

describe("Gateway.exchangeCliCode", () => {
  test("POSTs the code and verifier as JSON without bearer auth", async () => {
    const calls: { url: string; method: string; headers: Record<string, string>; body: unknown; redirect: string }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "null")),
        redirect: String(init?.redirect),
      });
      return new Response(JSON.stringify({ key: "  kn-abcdefgh123456  ", prefix: "  kn-abcd  " }), { status: 200 });
    }) as typeof fetch;
    const grant = await gateway(fetchImpl, "ignored-key").exchangeCliCode("the-code", "the-verifier");
    assert.deepEqual(grant, { key: "kn-abcdefgh123456", prefix: "kn-abcd" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "https://kenari.id/api/cli-auth/token");
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.headers.authorization, undefined);
    assert.equal(calls[0]?.headers.accept, "application/json");
    assert.equal(calls[0]?.headers["content-type"], "application/json");
    assert.equal(calls[0]?.redirect, "error");
    assert.deepEqual(calls[0]?.body, { code: "the-code", verifier: "the-verifier" });
  });

  test("omits an empty prefix", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ key: "kn-abcdefgh123456", prefix: "   " }), { status: 200 })) as typeof fetch;
    assert.deepEqual(await gateway(fetchImpl, null).exchangeCliCode("c", "v"), { key: "kn-abcdefgh123456" });
  });

  test("maps non-2xx with error message and redacts long details", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { message: `bad code ${"z".repeat(40)}` } }), { status: 400 })) as typeof fetch;
    await assert.rejects(
      () => gateway(fetchImpl, null).exchangeCliCode("c", "v"),
      (error: unknown) =>
        error instanceof GatewayError &&
        error.kind === "http" &&
        error.status === 400 &&
        /login failed \(HTTP 400\): bad code \[redacted\]\. Run \/login kenari again\./.test(error.message),
    );
  });

  test("maps non-2xx plain-text and empty bodies", async () => {
    const plain = (async () => new Response("upstream exploded", { status: 502 })) as typeof fetch;
    await assert.rejects(
      () => gateway(plain, null).exchangeCliCode("c", "v"),
      /login failed \(HTTP 502\): upstream exploded\. Run \/login kenari again\./,
    );
    const empty = (async () => new Response("", { status: 500 })) as typeof fetch;
    await assert.rejects(
      () => gateway(empty, null).exchangeCliCode("c", "v"),
      /login failed \(HTTP 500\)\. Run \/login kenari again\./,
    );
  });

  test("rejects malformed JSON, non-object JSON and bad keys", async () => {
    const notJson = (async () => new Response("<html>", { status: 200 })) as typeof fetch;
    await assert.rejects(
      () => gateway(notJson, null).exchangeCliCode("c", "v"),
      (error: unknown) => error instanceof GatewayError && error.kind === "shape" && /not valid JSON/.test(error.message),
    );
    const arrayBody = (async () => new Response("[]", { status: 200 })) as typeof fetch;
    await assert.rejects(
      () => gateway(arrayBody, null).exchangeCliCode("c", "v"),
      (error: unknown) => error instanceof GatewayError && error.kind === "shape" && /not a JSON object/.test(error.message),
    );
    const badKey = (async () => new Response(JSON.stringify({ key: "not-a-key" }), { status: 200 })) as typeof fetch;
    await assert.rejects(
      () => gateway(badKey, null).exchangeCliCode("c", "v"),
      (error: unknown) =>
        error instanceof GatewayError &&
        error.kind === "shape" &&
        /does not look right\. Create one at https:\/\/kenari\.id\/keys/.test(error.message),
    );
  });

  test("maps network failures and abort", async () => {
    const offline = (async () => {
      throw new Error("connect refused");
    }) as typeof fetch;
    await assert.rejects(
      () => gateway(offline, null).exchangeCliCode("c", "v"),
      (error: unknown) => error instanceof GatewayError && error.kind === "network" && /connect refused/.test(error.message),
    );
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const aborted = (async () => {
      called = true;
      throw new Error("should not be called");
    }) as typeof fetch;
    await assert.rejects(
      () => gateway(aborted, null).exchangeCliCode("c", "v", controller.signal),
      /Login cancelled/,
    );
    assert.equal(called, false);
  });

  test("maps abort during the request to Login cancelled", async () => {
    const controller = new AbortController();
    const abortingFetch = ((_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        setTimeout(() => controller.abort(), 5);
      });
    }) as typeof fetch;
    const pending = new Gateway({ origin: "https://kenari.id", key: null, fetchImpl: abortingFetch, timeoutMs: 1000 });
    await assert.rejects(() => pending.exchangeCliCode("c", "v", controller.signal), /Login cancelled/);
  });

  test("reports request timeouts instead of generic reachability errors", async () => {
    const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        // AbortSignal.timeout() is unref'd; keep the test's event loop alive until it fires.
        const keepAlive = setTimeout(() => {}, 1000);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(keepAlive);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    }) as typeof fetch;
    const timed = new Gateway({ origin: "https://kenari.id", key: null, fetchImpl: hangingFetch, timeoutMs: 20 });
    await assert.rejects(
      () => timed.exchangeCliCode("c", "v"),
      (error: unknown) =>
        error instanceof GatewayError &&
        error.kind === "network" &&
        /Kenari login timed out after 0\.02s/.test(error.message) &&
        /Run \/login kenari again/.test(error.message),
    );
  });
});

describe("parseBalance", () => {
  test("parses all fields", () => {
    assert.deepEqual(parseBalance({ balance_micro_idr: 25_000_000, reserved_micro_idr: 5_000_000, available_micro_idr: 20_000_000, currency: "IDR" }), {
      balance_micro_idr: 25_000_000,
      reserved_micro_idr: 5_000_000,
      available_micro_idr: 20_000_000,
      currency: "IDR",
    });
  });

  test("derives available from balance minus reserved", () => {
    assert.deepEqual(parseBalance({ balance_micro_idr: 25_000_000, reserved_micro_idr: 5_000_000 }), {
      balance_micro_idr: 25_000_000,
      reserved_micro_idr: 5_000_000,
      available_micro_idr: 20_000_000,
    });
  });

  test("available alone is enough; missing everything throws shape error", () => {
    assert.equal(parseBalance({ available_micro_idr: 123 }).available_micro_idr, 123);
    assert.throws(() => parseBalance({}), (error: unknown) => error instanceof GatewayError && error.kind === "shape");
    assert.throws(() => parseBalance({ balance_micro_idr: -1 }), (error: unknown) => error instanceof GatewayError);
  });
});

describe("parseQuota", () => {
  test("parses plan windows, coupon and alert pct", () => {
    const quota = parseQuota({
      plan: {
        name: "Pro",
        windows: {
          five_hour: { used_rp: 10_000, remaining_rp: 40_000, resets_at: "2027-01-02T00:00:00Z", budget_rp: 50_000, used_frac: 0.2 },
          week: { used_rp: 5, budget_rp: 100 },
          month: { resets_at: "x" },
        },
      },
      coupon: { name: "Promo", used_rp: 1_000, remaining_rp: 9_000, expires_at: "2027-02-01", scope_models: ["a"] },
      alert_pct: 80,
    });
    assert.equal(quota.plan?.name, "Pro");
    assert.equal(quota.plan?.windows.five_hour?.used_rp, 10_000);
    assert.equal(quota.plan?.windows.five_hour?.used_frac, 0.2);
    assert.equal(quota.plan?.windows.week?.remaining_rp, 95);
    assert.equal(quota.plan?.windows.month, undefined);
    assert.equal(quota.coupon?.remaining_rp, 9_000);
    assert.deepEqual(quota.coupon?.scope_models, ["a"]);
    assert.equal(quota.alert_pct, 80);
  });

  test("null plan and coupon, out of range alert pct dropped", () => {
    const quota = parseQuota({ plan: null, coupon: null, alert_pct: 150 });
    assert.equal(quota.plan, null);
    assert.equal(quota.coupon, null);
    assert.equal("alert_pct" in quota, false);
  });
});

describe("fetchIdrPerUsd", () => {
  test("uses open.er-api.com first", async () => {
    const { fetchImpl, calls } = mockFetch({
      "https://open.er-api.com/v6/latest/USD": { body: { rates: { IDR: 18496.74 } } },
    });
    const rate = await fetchIdrPerUsd(fetchImpl);
    assert.deepEqual(rate, { idrPerUsd: 18496.74, source: "open.er-api.com" });
    assert.equal(calls.length, 1);
  });

  test("falls back to frankfurter.dev", async () => {
    const { fetchImpl } = mockFetch({
      "https://open.er-api.com/v6/latest/USD": { status: 500, body: {} },
      "https://api.frankfurter.dev/v1/latest?base=USD&symbols=IDR": { body: { rates: { IDR: 18200.5 } } },
    });
    assert.deepEqual(await fetchIdrPerUsd(fetchImpl), { idrPerUsd: 18200.5, source: "frankfurter.dev" });
  });

  test("rejects an implausible rate and returns null when all sources fail", async () => {
    const { fetchImpl } = mockFetch({
      "https://open.er-api.com/v6/latest/USD": { body: { rates: { IDR: 1 } } },
      "https://api.frankfurter.dev/v1/latest?base=USD&symbols=IDR": { throw: new Error("offline") },
    });
    assert.equal(await fetchIdrPerUsd(fetchImpl), null);
  });
});
