/** Tools for the local library: the notebooks this server knows about. */

import type { Tool } from "@modelcontextprotocol/server";
import { resultSchema } from "./shared.js";

const notebookId = {
  id: { type: "string", description: "Id from `list_notebooks` or `search_notebooks`." },
};
const strings = (description: string) => ({
  type: "array",
  items: { type: "string" },
  description,
});
const noArguments = { type: "object" as const, properties: {} };

const readAnnotations = { readOnlyHint: true, openWorldHint: false };
const editAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const notebookManagementTools: Tool[] = [
  {
    name: "add_notebook",
    description:
      "Register one notebook in the library by URL. The user copies the URL from the address bar " +
      "or from Share in NotebookLM. Ask what the notebook contains and when to consult it, and " +
      "confirm the details with the user before calling. To register everything in the account at " +
      "once use `discover_notebooks`.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "`https://notebook.google.com/notebook/<uuid>`" },
        name: { type: "string", description: "Display name." },
        description: { type: "string", description: "What it contains, in 1–2 sentences." },
        topics: strings("3–5 topics; `search_notebooks` matches on them."),
        content_types: strings("Kinds of content, e.g. ['circulars', 'case law']."),
        use_cases: strings("When to consult it, e.g. ['GST rate questions']."),
        tags: strings("Free-form tags."),
      },
      required: ["url", "name", "description", "topics"],
    },
    annotations: { title: "Add notebook to library", ...editAnnotations, idempotentHint: false },
  },
  {
    name: "discover_notebooks",
    description:
      "Find all notebooks in the signed-in account and register the ones not yet in the library. " +
      "Safe to repeat. New entries have placeholder details; fill them in with `update_notebook` " +
      "once you know what each contains.",
    inputSchema: noArguments,
    annotations: {
      title: "Discover notebooks from account",
      ...editAnnotations,
      openWorldHint: true,
    },
  },
  {
    name: "list_notebooks",
    description: "List every notebook in the library with its details.",
    inputSchema: noArguments,
    annotations: { title: "List notebooks", ...readAnnotations },
  },
  {
    name: "get_notebook",
    description: "Get one notebook's details.",
    inputSchema: { type: "object", properties: notebookId, required: ["id"] },
    annotations: { title: "Get notebook", ...readAnnotations },
  },
  {
    name: "select_notebook",
    description:
      "Make a notebook the active one, used when a call names no notebook. Tell the user when you " +
      "switch; ask if it is unclear which one they mean.",
    inputSchema: { type: "object", properties: notebookId, required: ["id"] },
    annotations: { title: "Select active notebook", ...editAnnotations },
  },
  {
    name: "update_notebook",
    description:
      "Change a notebook's details in the library. Only the fields given change; lists are " +
      "replaced, not extended. Confirm the change with the user first.",
    inputSchema: {
      type: "object",
      properties: {
        ...notebookId,
        name: { type: "string" },
        description: { type: "string" },
        topics: strings("Replaces the current list."),
        content_types: strings("Replaces the current list."),
        use_cases: strings("Replaces the current list."),
        tags: strings("Replaces the current list."),
        url: { type: "string", description: "Rarely needed." },
      },
      required: ["id"],
    },
    annotations: { title: "Update notebook metadata", ...editAnnotations },
  },
  {
    name: "remove_notebook",
    description:
      "Remove a notebook from the local library and close its sessions. The notebook in the " +
      "Google account is not touched. Call only after the user has clearly agreed.",
    inputSchema: { type: "object", properties: notebookId, required: ["id"] },
    annotations: {
      title: "Remove notebook from library",
      ...editAnnotations,
      destructiveHint: true,
    },
  },
  {
    name: "search_notebooks",
    description:
      "Search the library by name, description, topics and tags. If several match, offer the best " +
      "one or two to the user.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Keywords; case is ignored." } },
      required: ["query"],
    },
    annotations: { title: "Search notebooks", ...readAnnotations },
  },
  {
    name: "get_library_stats",
    description: "Count the library's notebooks and queries, and name the most used notebook.",
    inputSchema: noArguments,
    outputSchema: resultSchema(
      {
        total_notebooks: { type: "number" },
        active_notebook: { type: ["string", "null"] },
        most_used_notebook: { type: ["string", "null"] },
        total_queries: { type: "number" },
        last_modified: { type: "string" },
      },
      ["total_notebooks", "active_notebook", "most_used_notebook", "total_queries", "last_modified"]
    ),
    annotations: { title: "Get library statistics", ...readAnnotations },
  },
];
