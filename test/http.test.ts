/** The HTTP transport: who may use it, and what happens when a client leaves. */

import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { startHttpTransport, type HttpTransportHandle } from "../src/transport/http.js";
import { parseTransportOptions } from "../src/transport/options.js";

const TOKEN = "a-long-random-value";
const cancelled: string[] = [];

function factory(): Server {
  const server = new Server({ name: "t", version: "0" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", async () => ({ tools: [] }));
  server.setRequestHandler("tools/call", async (request, ctx) => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      ctx.mcpReq.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        cancelled.push(request.params.name);
        resolve();
      });
    });
    return { content: [] };
  });
  return server;
}

let open: HttpTransportHandle;
let locked: HttpTransportHandle;
before(async () => {
  open = await startHttpTransport({ port: 0, host: "127.0.0.1", factory });
  locked = await startHttpTransport({ port: 0, host: "127.0.0.1", factory, token: TOKEN });
});
after(() => Promise.all([open.close(), locked.close()]));

const portOf = ({ server }: HttpTransportHandle) => (server.address() as { port: number }).port;

/** A raw request: fetch() does not allow setting Host. */
function post(target: HttpTransportHandle, headers: Record<string, string>, body = "{}") {
  return new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: portOf(target),
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

test("a web page cannot reach the server through the user's browser", async () => {
  assert.equal(await post(open, {}, list), 200);
  assert.equal(await post(open, { host: "evil.example" }, list), 403);
  assert.equal(await post(open, { origin: "https://evil.example" }, list), 403);
  assert.equal(await post(open, { origin: "http://localhost:6274" }, list), 200);
});

test("a configured token is required", async () => {
  assert.equal(await post(locked, {}, list), 401);
  assert.equal(await post(locked, { authorization: "Bearer wrong" }, list), 401);
  assert.equal(await post(locked, { authorization: `Bearer ${TOKEN}` }, list), 200);
});

test("oversized requests are refused", async () => {
  const status = await post(open, {}, "x".repeat(9 * 1024 * 1024)).catch(() => 413);
  assert.equal(status, 413);
});

test("a client that disconnects cancels its call", async () => {
  const client = new Client({ name: "c", version: "0" });
  const url = new URL(`http://127.0.0.1:${portOf(open)}/mcp`);
  await client.connect(new StreamableHTTPClientTransport(url));
  const controller = new AbortController();
  const call = client.callTool({ name: "slow", arguments: {} }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(call);
  await client.close();
  for (let i = 0; i < 20 && cancelled.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(cancelled, ["slow"]);
});

test("transport options", () => {
  assert.deepEqual(parseTransportOptions([], {}), { kind: "stdio" });
  const http = parseTransportOptions(["--transport", "http", "--port=8080"], {});
  assert.equal(http.kind === "http" && http.port, 8080);
  const env = { NOTEBOOKLM_TRANSPORT: "http", NOTEBOOKLM_HOST: "0.0.0.0" };
  assert.throws(() => parseTransportOptions([], env), /NOTEBOOKLM_HTTP_TOKEN/);
  assert.ok(parseTransportOptions([], { ...env, NOTEBOOKLM_HTTP_TOKEN: TOKEN }));
  assert.throws(() => parseTransportOptions(["--transport", "htpp"], {}), /Unknown transport/);
  assert.throws(() => parseTransportOptions(["--transport", "http", "--port", "x"], {}), /port/);
});
