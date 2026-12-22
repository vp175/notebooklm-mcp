import type { Tool } from "@modelcontextprotocol/server";
import { loginOptions, resultSchema } from "./shared.js";

export const systemTools: Tool[] = [
  {
    name: "get_health",
    description:
      "Check whether the browser is signed in (`authenticated`), which notebook is active, and " +
      "the session limits. Call it first in a new conversation.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: resultSchema(
      {
        status: { type: "string" },
        version: { type: "string" },
        authenticated: { type: "boolean" },
        notebook_url: { type: "string" },
        active_notebook_id: { type: ["string", "null"] },
        active_notebook_name: { type: ["string", "null"] },
        total_notebooks: { type: "number" },
        active_sessions: { type: "number" },
        max_sessions: { type: "number" },
        session_timeout: { type: "number" },
        total_messages: { type: "number" },
        headless: { type: "boolean" },
        auto_login_enabled: { type: "boolean" },
        stealth_enabled: { type: "boolean" },
        troubleshooting_tip: { type: "string" },
      },
      [
        "status",
        "version",
        "authenticated",
        "notebook_url",
        "active_notebook_id",
        "active_notebook_name",
        "total_notebooks",
        "active_sessions",
        "max_sessions",
        "session_timeout",
        "total_messages",
        "headless",
        "auto_login_enabled",
        "stealth_enabled",
      ]
    ),
    annotations: { title: "Get server health", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "setup_auth",
    description:
      "Sign in to Google: opens a browser window and waits up to 10 minutes for the user to " +
      "finish, so tell them first. Does nothing if the current login still works. Fails with " +
      "`BUSY` while other calls are running; on success, live sessions are closed.",
    inputSchema: { type: "object", properties: loginOptions },
    annotations: {
      title: "Set up Google authentication",
      readOnlyHint: false,
      // Replaces a login that no longer works, and ends live sessions.
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "re_auth",
    description:
      "Switch to another Google account, or sign in afresh when the login misbehaves. Works like " +
      "`setup_auth` but always asks for a login. The current login stays until the new one has " +
      "succeeded.",
    inputSchema: { type: "object", properties: loginOptions },
    annotations: {
      title: "Re-authenticate",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "cleanup_data",
    description:
      "Delete all data this server keeps on disk: login, browser profile, caches and logs. A last " +
      "resort when signing in keeps failing; the user must sign in again afterwards. First call " +
      "with `confirm: false` to get a preview, show it to the user, and only after they agree " +
      "call with `confirm: true`. Clients that can prompt the user do so on `confirm: false`, and " +
      "delete at once if the user accepts.",
    inputSchema: {
      type: "object",
      properties: {
        confirm: {
          type: "boolean",
          description: "false: preview, or prompt the user. true: delete without asking.",
        },
        preserve_library: {
          type: "boolean",
          description: "Keep the notebook library. Recommended for login problems. Default false.",
          default: false,
        },
      },
      required: ["confirm"],
    },
    annotations: {
      title: "Cleanup all data",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];
