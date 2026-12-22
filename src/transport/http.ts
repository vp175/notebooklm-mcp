/**
 * HTTP transport for the MCP server (issue #4).
 *
 * Built on the v2 SDK's `createMcpHandler`, which is one of the two entry
 * points that actually put protocol revision **2026-07-28** on the wire (the
 * other is `serveStdio`). Constructing a `Server` by hand and attaching a
 * transport — what this file used to do — serves the 2025 era only.
 *
 * `createMcpHandler` also owns instance lifetime: it builds an instance from
 * the factory per exchange, which removes the session bookkeeping this file
 * used to hand-roll — including the bug where every HTTP session after the
 * first crashed with "already connected", because one `Server` instance was
 * being connected to every transport.
 *
 * Routes:
 *   POST   /mcp     — JSON-RPC requests/responses (both eras)
 *   GET    /mcp     — SSE stream (2025-era sessions; 405 under the stateless
 *                     legacy fallback)
 *   DELETE /mcp     — session termination (same caveat)
 *   GET    /healthz — liveness probe
 *
 * SECURITY: whoever can talk to this server can use the signed-in browser.
 * - Host and Origin are checked on every request, so a web page the user
 *   visits cannot reach a server on their own machine (DNS rebinding).
 * - With a token configured, requests must carry it. It is mandatory when
 *   listening on anything but loopback (see options.ts).
 * - Request bodies are limited in size.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  originValidationResponse,
  type McpHttpHandler,
  type McpServerFactory,
} from "@modelcontextprotocol/server";
import { log } from "../utils/logger.js";

/** Room for a large pasted-text source. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface HttpTransportOptions {
  port: number;
  host: string;
  /** Required as `Authorization: Bearer <token>` when set. */
  token?: string;
  /** Host names clients may use besides loopback and `host`. */
  allowedHosts?: readonly string[];
  /** Builds one MCP server instance. Called per exchange by the SDK handler. */
  factory: McpServerFactory;
}

export interface HttpTransportHandle {
  server: HttpServer;
  close: () => Promise<void>;
}

export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export async function startHttpTransport(opts: HttpTransportOptions): Promise<HttpTransportHandle> {
  const handler: McpHttpHandler = createMcpHandler(opts.factory, {
    // Keep serving 2025-era clients: this server is registered in clients that
    // have not moved to the new revision yet, and dropping them buys nothing.
    legacy: "stateless",
    onerror: (error) => log.warning(`⚠️  [HTTP] ${error.message}`),
  });
  const hosts = [...localhostAllowedHostnames(), opts.host, ...(opts.allowedHosts ?? [])];

  const server = createServer((req, res) => {
    handleRequest(req, res, handler, hosts, opts.token).catch((error: unknown) => {
      if (!(error instanceof HttpError)) log.error(`❌ [HTTP] Request failed: ${error}`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : "internal server error";
      if (status === 401) res.setHeader("WWW-Authenticate", "Bearer");
      sendJson(res, status, { error: message });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : opts.port;
  log.success(
    `🌐 Listening on http://${opts.host.includes(":") ? `[${opts.host}]` : opts.host}:${port}/mcp ` +
      `(${opts.token ? "token required" : "no token; local connections only"})`
  );

  return {
    server,
    close: async () => {
      await handler.close();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    },
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  handler: McpHttpHandler,
  hosts: string[],
  token: string | undefined
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/healthz" && req.method === "GET") {
    sendJson(res, 200, { status: "ok", protocol: "mcp-streamable-http" });
    return;
  }

  // Headers only: nothing is read from an unchecked client.
  const probe = new Request(url, { headers: toHeaders(req) });
  const refused =
    hostHeaderValidationResponse(probe, hosts) ?? originValidationResponse(probe, hosts);
  if (refused) {
    await writeWebResponse(res, refused);
    return;
  }
  if (token && !hasToken(req, token)) throw new HttpError(401, "missing or wrong bearer token");
  if (url.pathname !== "/mcp") throw new HttpError(404, "not found; the endpoint is /mcp");

  await writeWebResponse(res, await handler.fetch(await toWebRequest(req, res, url)));
}

function hasToken(req: IncomingMessage, token: string): boolean {
  const sent = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
  // Hashing gives equal lengths, so the comparison reveals nothing by timing.
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(sent), digest(token));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function toHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v !== undefined) headers.append(key, v);
    }
  }
  return headers;
}

/**
 * Adapt a `node:http` request to the web-standard `Request` the SDK takes. Its
 * signal aborts when the client disconnects, which cancels the running call.
 */
async function toWebRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<Request> {
  const gone = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) gone.abort();
  });
  const method = req.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
  return new Request(url, {
    method,
    headers: toHeaders(req),
    signal: gone.signal,
    ...(body?.length ? { body: new Uint8Array(body) } : {}),
  });
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Stream a web `Response` back out through the `node:http` response. */
async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);

  if (!response.body) {
    res.end();
    return;
  }

  // An SSE response streams indefinitely; piping chunk-by-chunk keeps it live
  // instead of buffering a body that never completes.
  const reader = response.body.getReader();

  // A client that walks away must not leave the pump (and the SDK stream
  // behind it) running forever.
  let clientGone = false;
  const onClose = () => {
    clientGone = true;
    void reader.cancel().catch(() => undefined);
  };
  res.on("close", onClose);
  // ONE shared close promise, created here rather than per iteration: adding a
  // `once("close")` inside the loop would accumulate listeners under sustained
  // backpressure and trip the MaxListeners warning.
  const closed = new Promise<void>((resolve) => res.once("close", resolve));

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || clientGone) break;
      if (!value) continue;
      // Respect backpressure: without this a slow consumer buffers the whole
      // stream in this process's memory.
      if (!res.write(Buffer.from(value))) {
        // Race the drain against the client going away. Node never emits
        // `drain` on a DESTROYED response, so awaiting it alone strands this
        // pump forever when a client disconnects mid-backpressure — holding
        // the reader and the SDK stream behind it, and never reaching the
        // `finally`. Cancelling the reader in `onClose` does not help: the
        // loop is parked on `drain`, not on `read()`.
        let onDrain!: () => void;
        const drained = new Promise<void>((resolve) => {
          onDrain = resolve;
          res.once("drain", onDrain);
        });
        await Promise.race([drained, closed]);
        res.off("drain", onDrain);
        if (clientGone || res.destroyed) break;
      }
    }
  } finally {
    res.off("close", onClose);
    res.end();
  }
}
