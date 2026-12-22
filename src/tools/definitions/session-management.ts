import type { Tool } from "@modelcontextprotocol/server";
import { resultSchema } from "./shared.js";

const sessionId = {
  session_id: { type: "string", description: "Id from `list_sessions` or `ask_question`." },
};

export const sessionManagementTools: Tool[] = [
  {
    name: "list_sessions",
    description:
      "List the live conversations with their notebook, age, message count, whether they are busy, " +
      "and any question whose answer has not been collected (`pending_question`). Idle sessions " +
      "close by themselves after `session_timeout` seconds.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: resultSchema(
      {
        active_sessions: { type: "number" },
        max_sessions: { type: "number" },
        session_timeout: { type: "number" },
        oldest_session_seconds: { type: "number" },
        total_messages: { type: "number" },
        sessions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              created_at: { type: "number" },
              last_activity: { type: "number" },
              age_seconds: { type: "number" },
              inactive_seconds: { type: "number" },
              message_count: { type: "number" },
              notebook_url: { type: "string" },
              busy: { type: "boolean" },
              pending_question: { type: "string" },
            },
            required: [
              "id",
              "created_at",
              "last_activity",
              "age_seconds",
              "inactive_seconds",
              "message_count",
              "notebook_url",
              "busy",
            ],
          },
        },
      },
      [
        "active_sessions",
        "max_sessions",
        "session_timeout",
        "oldest_session_seconds",
        "total_messages",
        "sessions",
      ]
    ),
    annotations: { title: "List sessions", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "close_session",
    description:
      "Close a conversation for good and stop anything still running in it. Ask the user first if " +
      "it might still be needed.",
    inputSchema: { type: "object", properties: sessionId, required: ["session_id"] },
    annotations: {
      title: "Close session",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "reset_session",
    description:
      "Reload a conversation's notebook tab under the same id. Use it when a session is stuck, or " +
      "to drop a pending question.",
    inputSchema: { type: "object", properties: sessionId, required: ["session_id"] },
    annotations: {
      title: "Reset session",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];
