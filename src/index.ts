#!/usr/bin/env node

/**
 * Entry point: `notebooklm-mcp [--transport stdio|http] [--port N] [--host H]
 * [--account NAME]`, or `notebooklm-mcp config ...` to edit settings.
 * docs/configuration.md lists every option and environment variable.
 */

import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { applyAccountToConfig, getRequestedAccount } from "./auth/account-switcher.js";
import { CONFIG, ensureDirectories } from "./config.js";
import { errorMessage } from "./errors.js";
import { NotebookLMServer } from "./server.js";
import { startHttpTransport } from "./transport/http.js";
import { parseTransportOptions } from "./transport/options.js";
import { CliHandler } from "./utils/cli-handler.js";
import { log } from "./utils/logger.js";
import { VERSION } from "./version.js";

/** A browser that will not close must not keep the process alive (issue #29). */
const SHUTDOWN_LIMIT_MS = 5_000;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === "config") {
    await new CliHandler().handleCommand(args);
    process.exit(0);
  }
  if (args.includes("--version")) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }

  // Each account has its own directories, so this comes before anything else.
  const account = getRequestedAccount();
  if (account) {
    applyAccountToConfig(CONFIG, account);
    ensureDirectories();
  }

  const transport = parseTransportOptions(args, process.env);
  const app = new NotebookLMServer();
  let closeTransport: () => Promise<void> = async () => undefined;

  let stopping = false;
  const shutdown = async (reason: string, exitCode = 0): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.info(`🛑 Shutting down (${reason})`);
    setTimeout(() => {
      log.error("Shutdown stalled — forcing exit");
      process.exit(1);
    }, SHUTDOWN_LIMIT_MS).unref();
    try {
      await app.shutdown();
      await closeTransport();
      process.exit(exitCode);
    } catch (error) {
      log.error(`Error during shutdown: ${errorMessage(error)}`);
      process.exit(1);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    process.on(event, (error: unknown) => {
      log.error(`💥 ${event}: ${error instanceof Error ? error.stack : String(error)}`);
      void shutdown(event, 1);
    });
  }

  if (transport.kind === "http") {
    const http = await startHttpTransport({ ...transport, factory: () => app.createServer() });
    closeTransport = http.close;
  } else {
    const stdio = serveStdio(() => app.createServer(), {
      onerror: (error) => log.warning(`⚠️  [stdio] ${error.message}`),
    });
    closeTransport = () => stdio.close();
    // A client that goes away closes the pipe without sending a signal.
    process.stdin.on("end", () => void shutdown("client disconnected"));
    process.stdin.on("close", () => void shutdown("client disconnected"));
  }

  log.success(
    `notebooklm-mcp ${VERSION} ready: ${transport.kind}, ${app.activeTools().length} tools, ` +
      `${account ? `account "${account}", ` : ""}data in ${CONFIG.dataDir}`
  );
}

main().catch((error: unknown) => {
  log.error(`💥 Could not start: ${errorMessage(error)}`);
  process.exit(1);
});
