/**
 * Tools for Studio outputs (Audio Overview, slides, quiz, ...).
 *
 * The three audio tools are the generic ones with the type fixed; they predate
 * those and are kept for existing users. The type lists come from the engine,
 * so the schemas cannot advertise something it does not do.
 */

import type { Tool } from "@modelcontextprotocol/server";
import {
  ALL_STUDIO_TYPES,
  FILE_KIND_TYPES,
  STRUCTURED_KIND_TYPES,
} from "../../notebooklm/studio-outputs.js";
import { notebookTarget, resultSchema, showBrowser } from "./shared.js";

const target = { ...notebookTarget, ...showBrowser };

const generateOptions = {
  custom_prompt: {
    type: "string",
    description: 'What to focus on, e.g. "The new TDS rates only". Ignored where not offered.',
  },
  wait_for_completion: {
    type: "boolean",
    description: "Wait until it is ready instead of returning at once. Default false.",
  },
  timeout_ms: {
    type: "number",
    description: "Longest wait with `wait_for_completion`. Default 600000 (10 min).",
  },
};

const destination = {
  destination_dir: {
    type: "string",
    description:
      "Absolute folder path; created if missing. Existing files are kept: the new one is saved " +
      "as `name (2).ext`.",
  },
};

const outputType = (types: readonly string[]) => ({
  output_type: { type: "string", enum: [...types] },
});

const generateAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  // An existing or running output is reported, not generated again.
  idempotentHint: true,
  openWorldHint: true,
};
const readAnnotations = { readOnlyHint: true, openWorldHint: true };
const downloadAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  // Every call writes another file.
  idempotentHint: false,
  openWorldHint: true,
};

export const studioTools: Tool[] = [
  {
    name: "generate_audio",
    description:
      "Start a podcast-style Audio Overview; takes 2–10 minutes. Returns `started`, " +
      "`in_progress` (already running) or `ready` (already exists). Then poll `get_audio_status`.",
    inputSchema: { type: "object", properties: { ...generateOptions, ...target } },
    annotations: { title: "Generate Audio Overview", ...generateAnnotations },
  },
  {
    name: "get_audio_status",
    description:
      "Check the Audio Overview: `ready`, `in_progress` or `not_started`. Poll about every 30 " +
      "seconds. `not_started` can also mean that one started elsewhere is not visible yet.",
    inputSchema: { type: "object", properties: target },
    annotations: { title: "Get Audio Overview status", ...readAnnotations },
  },
  {
    name: "download_audio",
    description:
      "Save the finished Audio Overview (status `ready`) as an .m4a file. Returns the path in " +
      "`result.filePath`.",
    inputSchema: {
      type: "object",
      properties: { ...destination, ...target },
      required: ["destination_dir"],
    },
    annotations: { title: "Download Audio Overview", ...downloadAnnotations },
  },
  {
    name: "generate_studio_output",
    description:
      "Start generating a Studio output; takes minutes. Returns `started`, `in_progress` (already " +
      "running) or `ready` (already exists). Then poll `get_studio_output_status`; do not start " +
      "it again. `report` is not supported yet.",
    inputSchema: {
      type: "object",
      properties: {
        ...outputType(ALL_STUDIO_TYPES),
        ...generateOptions,
        difficulty: {
          type: "string",
          description: "Has no effect yet; NotebookLM's default is used and a warning returned.",
        },
        ...target,
      },
      required: ["output_type"],
    },
    annotations: { title: "Generate Studio output", ...generateAnnotations },
  },
  {
    name: "get_studio_output_status",
    description:
      "Check a Studio output: `ready`, `in_progress` or `not_started`. Poll about every 30 " +
      "seconds. `not_started` can also mean that one started elsewhere is not visible yet.",
    inputSchema: {
      type: "object",
      properties: { ...outputType(ALL_STUDIO_TYPES), ...target },
      required: ["output_type"],
    },
    outputSchema: resultSchema(
      {
        result: {
          type: "object",
          properties: {
            status: {
              type: "string",
              enum: ["ready", "in_progress", "not_started", "started", "error"],
            },
            alreadyExisted: { type: "boolean" },
            message: { type: "string" },
          },
          required: ["status"],
        },
        session_id: { type: "string" },
      },
      ["result"]
    ),
    annotations: { title: "Get Studio output status", ...readAnnotations },
  },
  {
    name: "download_studio_output",
    description:
      "Save a finished Studio output (status `ready`) as a file. Returns the path in " +
      "`result.filePath`. For the other types use `get_studio_output_content`.",
    inputSchema: {
      type: "object",
      properties: { ...outputType(FILE_KIND_TYPES), ...destination, ...target },
      required: ["output_type", "destination_dir"],
    },
    annotations: { title: "Download Studio output", ...downloadAnnotations },
  },
  {
    name: "get_studio_output_content",
    description:
      "Read a finished Studio output (status `ready`) as JSON. For audio, video, slides and " +
      "infographic use `download_studio_output`.",
    inputSchema: {
      type: "object",
      properties: { ...outputType(STRUCTURED_KIND_TYPES), ...target },
      required: ["output_type"],
    },
    outputSchema: resultSchema(
      {
        result: {
          type: "object",
          properties: {
            success: { type: "boolean" },
            content: {},
            message: { type: "string" },
          },
          required: ["success"],
        },
        session_id: { type: "string" },
      },
      ["result"]
    ),
    annotations: { title: "Get Studio output content", ...readAnnotations },
  },
];
