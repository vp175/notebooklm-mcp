/**
 * The MCP surface: lists tools, validates and dispatches calls, and turns
 * their outcome into MCP results. Independent of the transport.
 */

import {
  CLIENT_CAPABILITIES_META_KEY,
  INVALID_PARAMS,
  ProtocolError,
  Server,
  isInputRequiredResult,
  type CallToolResult,
  type ClientCapabilities,
  type ServerContext,
  type Tool,
} from "@modelcontextprotocol/server";
import { AuthManager } from "./auth/auth-manager.js";
import { ToolError, toToolError } from "./errors.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { NotebookLibrary } from "./library/notebook-library.js";
import { ResourceHandlers } from "./resources/resource-handlers.js";
import { SessionManager } from "./session/session-manager.js";
import { buildToolDefinitions } from "./tools/definitions.js";
import { createToolHandlers, type ToolHandler } from "./tools/handlers.js";
import { validateToolArgs } from "./tools/validate-args.js";
import type { ProgressCallback } from "./types.js";
import { log } from "./utils/logger.js";
import { SettingsManager } from "./utils/settings-manager.js";
import { VERSION } from "./version.js";

/** Silence longer than this during a call is filled with a progress message. */
const HEARTBEAT_MS = 10_000;

/**
 * Everything that outlives a single connection: the browser, the sessions and
 * the library. {@link createServer} builds the per-connection part.
 */
export class NotebookLMServer {
  private readonly auth = new AuthManager();
  private readonly sessions = new SessionManager(this.auth);
  private readonly library = new NotebookLibrary();
  private readonly settings = new SettingsManager();
  private readonly resources = new ResourceHandlers(this.library);
  private readonly handlers = createToolHandlers({
    sessions: this.sessions,
    auth: this.auth,
    library: this.library,
  });

  /**
   * One MCP `Server` for one connection (or, over HTTP, one exchange). The SDK
   * binds a server to a single transport, so they cannot be shared.
   */
  createServer(): Server {
    const server = new Server(
      { name: "notebooklm-mcp", version: VERSION },
      {
        capabilities: {
          tools: {},
          resources: { listChanged: true },
          prompts: {},
          completions: {},
        },
        instructions: SERVER_INSTRUCTIONS,
      }
    );
    this.resources.registerHandlers(server);
    // Rebuilt per request: a description names the notebook that is active NOW.
    server.setRequestHandler("tools/list", async () => ({ tools: this.activeTools() }));
    server.setRequestHandler("tools/call", async (request, ctx) =>
      this.callTool(server, request.params.name, request.params.arguments ?? {}, ctx)
    );
    return server;
  }

  /** The tools the configured profile exposes. */
  activeTools(): Tool[] {
    return this.settings.filterTools(buildToolDefinitions(this.library));
  }

  async shutdown(): Promise<void> {
    await this.sessions.shutdown();
  }

  private async callTool(
    server: Server,
    name: string,
    args: Record<string, unknown>,
    ctx: ServerContext
  ) {
    // Hidden tools must not be callable either, or the profile is cosmetic.
    const tool = this.activeTools().find((t) => t.name === name);
    const handler = this.handlers.get(name);
    if (!tool || !handler) {
      const reason = handler
        ? `is not available in the "${this.settings.getEffectiveSettings().profile}" profile`
        : "does not exist";
      throw new ProtocolError(INVALID_PARAMS, `Tool "${name}" ${reason}. See tools/list.`);
    }

    const invalid = validateToolArgs(tool, args);
    if (invalid) {
      return failure(new ToolError("INVALID_ARGUMENT", `Invalid arguments: ${invalid}`));
    }

    const startedAt = Date.now();
    log.info(`🔧 ${name}`);
    try {
      const data = await this.runHandler(handler, args, server, ctx);
      // The client asks the user and calls again with the answer.
      if (isInputRequiredResult(data)) return data;
      log.success(`${name} (${seconds(startedAt)})`);
      return success(tool, data);
    } catch (error) {
      const failed = ctx.mcpReq.signal.aborted
        ? new ToolError("CANCELLED", "The call was cancelled by the client")
        : toToolError(error);
      log.error(`${name} failed (${seconds(startedAt)}) [${failed.code}] ${failed.message}`);
      return failure(failed);
    }
  }

  private async runHandler(
    handler: ToolHandler,
    args: Record<string, unknown>,
    server: Server,
    ctx: ServerContext
  ): Promise<unknown> {
    const reporter = createProgressReporter(ctx);
    try {
      return await handler(args, {
        progress: reporter.report,
        signal: ctx.mcpReq.signal,
        confirm: {
          canElicit: clientCapabilities(server, ctx)?.elicitation !== undefined,
          responses: ctx.mcpReq.inputResponses,
        },
      });
    } finally {
      reporter.stop();
    }
  }
}

function seconds(since: number): string {
  return `${((Date.now() - since) / 1000).toFixed(1)}s`;
}

function success(tool: Tool, data: unknown): CallToolResult {
  const result = { success: true, data };
  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    ...(tool.outputSchema ? { structuredContent: result } : {}),
  };
}

function failure(error: ToolError): CallToolResult {
  const result = {
    success: false,
    error: error.message,
    code: error.code,
    retryable: error.retryable,
    ...(error.nextStep ? { next_step: error.nextStep } : {}),
    ...(error.data ? { data: error.data } : {}),
  };
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: true };
}

/**
 * Progress notifications for one call, if the client asked for them.
 *
 * The protocol requires the value to increase with every notification, so it
 * simply counts. While a call is silent, its last message is repeated with the
 * time spent, which shows the user it is alive and keeps clients that reset
 * their timeout on progress from giving up. Delivery problems are ignored: they
 * must never cost the caller the result.
 */
function createProgressReporter(ctx: ServerContext): {
  report: ProgressCallback;
  stop: () => void;
} {
  const token = ctx.mcpReq._meta?.progressToken;
  let progress = 0;
  let current = "Working...";
  let since = Date.now();
  let sentAt = Date.now();

  const send = async (message: string) => {
    // 0 is a valid token.
    if (token === undefined) return;
    sentAt = Date.now();
    await ctx.mcpReq
      .notify({
        method: "notifications/progress",
        params: { progressToken: token, progress: ++progress, message },
      })
      .catch((error: unknown) => log.warning(`⚠️  Progress not delivered: ${error}`));
  };
  const heartbeat = setInterval(() => {
    if (Date.now() - sentAt >= HEARTBEAT_MS) void send(`${current} (${seconds(since)})`);
  }, HEARTBEAT_MS / 4);
  heartbeat.unref();

  return {
    report: async (message) => {
      current = message;
      since = Date.now();
      log.info(`   ${message}`);
      await send(message);
    },
    stop: () => clearInterval(heartbeat),
  };
}

/**
 * What the calling client supports. Protocol 2026-07-28 has no handshake and
 * sends this with every request; the accessor only knows about older clients.
 * Relying on it alone would make a confirmation look unsupported and skip it.
 */
function clientCapabilities(server: Server, ctx: ServerContext): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const sent = envelope?.[CLIENT_CAPABILITIES_META_KEY];
  if (sent && typeof sent === "object") return sent as ClientCapabilities;
  return server.getClientCapabilities();
}
