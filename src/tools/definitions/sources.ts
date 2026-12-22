import type { Tool } from "@modelcontextprotocol/server";
import { notebookTarget, showBrowser } from "./shared.js";

export const sourceTools: Tool[] = [
  {
    name: "add_source",
    description:
      "Add one source to a notebook: a web page or pasted text. Files, YouTube and Google Drive " +
      "are not supported. NotebookLM indexes it within about 30 seconds, after which " +
      "`ask_question` uses it. Returns `sourceCountBefore` and `sourceCountAfter`. Free accounts " +
      "allow 50 sources per notebook.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["url", "text"], description: "Kind of source." },
        content: {
          type: "string",
          description: "For `url`: the full https:// address. For `text`: the text itself.",
        },
        title: {
          type: "string",
          description: "Name in the source list. Recommended for `text`.",
        },
        ...notebookTarget,
        ...showBrowser,
      },
      required: ["type", "content"],
    },
    annotations: {
      title: "Add source to notebook",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];
