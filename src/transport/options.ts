/** Command-line and environment options that select the transport. */

import { isLoopbackHost } from "./http.js";

export type TransportOptions =
  | { kind: "stdio" }
  | { kind: "http"; port: number; host: string; token?: string; allowedHosts: string[] };

/**
 * Environment variables override flags, as they do for hosted deployments.
 * Throws on a value that cannot be honoured rather than guessing: a server
 * that starts on the wrong port, or without the intended protection, is worse
 * than one that does not start.
 */
export function parseTransportOptions(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>
): TransportOptions {
  const kind = env.NOTEBOOKLM_TRANSPORT || flag(argv, "--transport") || "stdio";
  if (kind === "stdio") return { kind };
  if (kind !== "http") throw new Error(`Unknown transport "${kind}": use "stdio" or "http"`);

  const rawPort = env.NOTEBOOKLM_PORT || flag(argv, "--port") || "3000";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid port "${rawPort}"`);
  }

  const host = env.NOTEBOOKLM_HOST || flag(argv, "--host") || "127.0.0.1";
  const token = env.NOTEBOOKLM_HTTP_TOKEN?.trim() || undefined;
  if (!token && !isLoopbackHost(host)) {
    throw new Error(
      `Refusing to listen on ${host} without a password: anyone who can reach the port could ` +
        `use your signed-in Google session. Set NOTEBOOKLM_HTTP_TOKEN to a long random value, ` +
        `or listen on 127.0.0.1.`
    );
  }
  const allowedHosts = (env.NOTEBOOKLM_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  return { kind, port, host, token, allowedHosts };
}

/** The value of `--name value` or `--name=value`. */
function flag(argv: readonly string[], name: string): string | undefined {
  for (const [i, arg] of argv.entries()) {
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
    if (arg === name) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
      return value;
    }
  }
  return undefined;
}
