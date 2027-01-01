// Browser login for Kenari: loopback OAuth + PKCE, matching kenari-cli's `kenari login`.
//
// The gateway's /cli-auth page authenticates the user and redirects the browser to
// http://127.0.0.1:<port>/callback?code=...&state=.... We exchange that code plus
// our PKCE verifier at POST /api/cli-auth/token for a regular Kenari API key, which
// Pi stores as an OAuth credential (expires at MAX_SAFE_INTEGER, no refresh token).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { Gateway, redactCapped } from "./gateway.ts";
import type { CliLoginGrant } from "./gateway.ts";

export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const CALLBACK_HOST = "127.0.0.1";
const UNKNOWN_PORT_MESSAGE = "cannot read the local callback port";

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function parseListenPort(address: AddressInfo | string | null): number | null {
  if (address === null || typeof address === "string") return null;
  return address.port;
}
const CALLBACK_PATH = "/callback";
const LOGIN_PATH = "/cli-auth";

const CALLBACK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kenari login</title>
</head>
<body>
<h1>You are signed in</h1>
<p>You can close this tab and return to your terminal.</p>
</body>
</html>
`;

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export interface BrowserLoginOptions {
  origin: string;
  fetchImpl?: typeof fetch;
  host?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onAuthUrl: (url: string) => void;
}

export interface CallbackServer {
  readonly port: number;
  waitForCode(): Promise<string>;
  close(): void;
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

function errorPage(title: string, message: string): string {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${safeTitle}</title></head>
<body><h1>${safeTitle}</h1><p>${safeMessage}</p></body>
</html>
`;
}

function sendHtml(res: ServerResponse, status: number, body: string): void {
  const payload = Buffer.from(body, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(payload.length),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    Connection: "close",
  });
  res.end(payload);
}

function stateMatches(actual: string | null, expected: string): boolean {
  if (actual === null) return false;
  const actualBytes = Buffer.from(actual, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

/** PKCE verifier: 32 random bytes, base64url without padding (43 chars). */
export function createPkce(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Opaque login state: 32 random bytes, lowercase hex (64 chars). */
export function createState(): string {
  return randomBytes(32).toString("hex");
}

/** A label for the approval page ("which machine is this?"). Never fails. */
export function defaultHostLabel(env: NodeJS.ProcessEnv = process.env, hostname: () => string = os.hostname): string {
  for (const name of ["HOSTNAME", "COMPUTERNAME"] as const) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  try {
    const value = hostname().trim();
    if (value) return value;
  } catch {
    // Fall through to the generic label.
  }
  return "this machine";
}

export function buildLoginUrl(options: {
  origin: string;
  challenge: string;
  state: string;
  port: number;
  host: string;
}): string {
  const origin = options.origin.replace(/\/+$/, "");
  const query =
    `challenge=${encodeURIComponent(options.challenge)}` +
    `&state=${encodeURIComponent(options.state)}` +
    `&port=${options.port}` +
    `&host=${encodeURIComponent(options.host)}`;
  return `${origin}${LOGIN_PATH}?${query}`;
}

/**
 * Start the loopback callback server. Port 0 lets the OS choose; the port is read once
 * and embedded in the login URL. Wrong state or missing code returns 400 and keeps
 * listening, so a stray request cannot end the login.
 */
export async function startCallbackServer(options: {
  state: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CallbackServer> {
  if (options.signal?.aborted) throw new Error("Login cancelled");
  const { state } = options;
  const timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
  let port = 0;
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  let rejectWait: ((error: Error) => void) | null = null;
  let resolveCode: (code: string) => void = () => {};
  let rejectCode: (error: Error) => void = () => {};
  let activeResponses = 0;
  let closeAfterResponses = false;
  let server: Server;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // If the server closes before waitForCode() is called (for example when onAuthUrl throws),
  // the rejection must not surface as an unhandled rejection. waitForCode() still observes it.
  void codePromise.catch(() => {});
  rejectWait = rejectCode;

  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (onAbort && options.signal) options.signal.removeEventListener("abort", onAbort);
    rejectWait = null;
  };
  const fail = (error: Error): void => {
    if (settled) return;
    settled = true;
    const reject = rejectWait;
    cleanup();
    reject?.(error);
  };
  const succeed = (code: string): boolean => {
    if (settled) return false;
    settled = true;
    cleanup();
    resolveCode(code);
    return true;
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    activeResponses += 1;
    res.once("close", () => {
      activeResponses -= 1;
      if (activeResponses === 0 && closeAfterResponses) {
        closeAfterResponses = false;
        server.closeAllConnections?.();
      }
    });
    const method = req.method ?? "";
    const hostHeader = (req.headers.host ?? "").toLowerCase();
    let url: URL;
    try {
      url = new URL(req.url ?? "", `http://${CALLBACK_HOST}:${port}`);
    } catch {
      sendHtml(res, 404, errorPage("Not found", "Not found."));
      return;
    }
    const hostOk = hostHeader === `${CALLBACK_HOST}:${port}` || hostHeader === `localhost:${port}`;
    if (method !== "GET" || url.pathname !== CALLBACK_PATH || !hostOk) {
      sendHtml(res, 404, errorPage("Not found", "Not found."));
      return;
    }
    if (!stateMatches(url.searchParams.get("state"), state)) {
      sendHtml(res, 400, errorPage("Login failed", "state mismatch"));
      return;
    }
    if (settled) {
      sendHtml(res, 409, errorPage("Login failed", "This login is no longer active."));
      return;
    }
    const callbackError = url.searchParams.get("error")?.trim();
    if (callbackError) {
      const description = url.searchParams.get("error_description")?.trim();
      const detail = redactCapped(description ? `${callbackError}: ${description}` : callbackError);
      fail(new Error(`login failed: ${detail}`));
      sendHtml(res, 400, errorPage("Login failed", detail));
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      // A valid state with no code means the gateway page broke; keep waiting
      // rather than "succeed" with nothing to exchange.
      sendHtml(res, 400, errorPage("Login failed", "missing code"));
      return;
    }
    // Claim and resolve before writing the page, so a dropped browser response
    // cannot lose a valid authorization code.
    if (!succeed(code)) {
      sendHtml(res, 409, errorPage("Login failed", "This login is no longer active."));
      return;
    }
    sendHtml(res, 200, CALLBACK_HTML);
  };

  server = createServer(handleRequest);

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, CALLBACK_HOST);
  }).catch((reason) => {
    throw new Error(`cannot open a local port for the login callback: ${asError(reason).message}`);
  });

  const listenPort = parseListenPort(server.address());
  if (listenPort === null) {
    server.close();
    throw new Error(UNKNOWN_PORT_MESSAGE);
  }
  port = listenPort;

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    if (!settled) fail(new Error("OAuth callback server closed"));
    cleanup();
    server.close();
    if (activeResponses === 0) server.closeAllConnections?.();
    else closeAfterResponses = true;
  };

  server.on("error", (error) => {
    fail(new Error(`login callback server failed: ${error.message}`));
  });

  onAbort = () => {
    fail(new Error("Login cancelled"));
  };
  if (options.signal?.aborted) {
    closed = true;
    server.close();
    server.closeAllConnections?.();
    throw new Error("Login cancelled");
  }
  options.signal?.addEventListener("abort", onAbort, { once: true });
  timer = setTimeout(() => {
    fail(new Error("login timed out, run /login kenari again"));
  }, timeoutMs);

  return {
    port,
    waitForCode: () => codePromise,
    close,
  };
}

/** Run the full browser login: loopback callback -> code exchange -> API key grant. */
export async function loginWithBrowser(options: BrowserLoginOptions): Promise<CliLoginGrant> {
  if (options.signal?.aborted) throw new Error("Login cancelled");
  const pkce = createPkce();
  const state = createState();
  const timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
  const callback = await startCallbackServer({ state, timeoutMs, signal: options.signal });
  let code: string;
  try {
    const url = buildLoginUrl({
      origin: options.origin,
      challenge: pkce.challenge,
      state,
      port: callback.port,
      host: options.host ?? defaultHostLabel(),
    });
    options.onAuthUrl(url);
    code = await callback.waitForCode().catch((reason) => {
      if (options.signal?.aborted) throw new Error("Login cancelled");
      throw asError(reason);
    });
  } finally {
    // Release the loopback port before the network exchange.
    callback.close();
  }
  if (options.signal?.aborted) throw new Error("Login cancelled");
  const gateway = new Gateway({ origin: options.origin, key: null, fetchImpl: options.fetchImpl });
  const grant = await gateway.exchangeCliCode(code, pkce.verifier, options.signal);
  if (options.signal?.aborted) throw new Error("Login cancelled");
  return grant;
}
