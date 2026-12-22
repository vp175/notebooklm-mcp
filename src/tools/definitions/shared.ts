/** Input properties that several tools have in common. */

export const showBrowser = {
  show_browser: {
    type: "boolean",
    description: "Show the browser window, for debugging. Omit to keep the current mode.",
  },
};

/** Which notebook, and which tab, a call works on. */
export const notebookTarget = {
  session_id: {
    type: "string",
    description: "Work in this live session (from `ask_question` or `list_sessions`).",
  },
  notebook_id: {
    type: "string",
    description:
      "Library id from `list_notebooks`. Default: the session's notebook, else the active one.",
  },
  notebook_url: {
    type: "string",
    description:
      "Notebook that is not in the library: `https://notebook.google.com/notebook/<uuid>`. " +
      "Overrides `notebook_id`.",
  },
};

export const loginOptions = {
  show_browser: {
    type: "boolean",
    description: "Show the browser window. Default true: the user has to sign in there.",
  },
  browser_options: {
    type: "object",
    description: "Advanced browser settings.",
    properties: {
      show: { type: "boolean" },
      headless: { type: "boolean" },
      timeout_ms: { type: "number" },
    },
  },
};

/** Output schema for a tool whose `data` has the given properties, all listed in `required`. */
export function resultSchema(properties: Record<string, unknown>, required: string[]) {
  return {
    type: "object" as const,
    properties: {
      success: { type: "boolean" },
      data: { type: "object", properties, required },
    },
    required: ["success", "data"],
  };
}
