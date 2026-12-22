/**
 * Error types for the NotebookLM MCP server.
 *
 * Every failure an agent can act on is a {@link ToolError}: a stable `code` to
 * branch on, whether retrying the same call can help, and the next step to
 * take. The dispatcher serialises these fields into the tool result.
 */

export type ToolErrorCode =
  /** Not signed in to Google, or the session was revoked. */
  | "AUTH_REQUIRED"
  /** An interactive or automatic login did not complete. */
  | "AUTH_FAILED"
  /** NotebookLM reported a usage limit. */
  | "RATE_LIMITED"
  /** The question was submitted but its answer has not finished yet. */
  | "ANSWER_PENDING"
  /** The arguments are well-formed but not usable. */
  | "INVALID_ARGUMENT"
  /** No such library entry, or the notebook cannot be opened. */
  | "NOTEBOOK_NOT_FOUND"
  | "NOTEBOOK_UNAVAILABLE"
  /** No such live session, or it was closed while in use. */
  | "SESSION_NOT_FOUND"
  | "SESSION_CLOSED"
  /** Another operation is using what this call needs. */
  | "BUSY"
  /** The user declined a confirmation. */
  | "NOT_CONFIRMED"
  /** The client cancelled the call. */
  | "CANCELLED"
  /** Known NotebookLM feature this server does not drive. */
  | "NOT_IMPLEMENTED"
  /** NotebookLM (or its UI) did not do what was asked. */
  | "OPERATION_FAILED"
  | "INTERNAL";

export interface ToolErrorOptions {
  retryable?: boolean;
  nextStep?: string;
  /** Extra payload for the caller, e.g. the `session_id` to resume with. */
  data?: Record<string, unknown>;
  cause?: unknown;
}

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly retryable: boolean;
  readonly nextStep?: string;
  data?: Record<string, unknown>;

  constructor(code: ToolErrorCode, message: string, options: ToolErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ToolError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.nextStep = options.nextStep;
    this.data = options.data;
  }
}

/** NotebookLM reported that the account's usage limit is reached. */
export class RateLimitError extends ToolError {
  constructor(message: string = "NotebookLM reported that the usage limit was reached") {
    super("RATE_LIMITED", message, {
      nextStep:
        "Wait for the daily quota to reset, or ask the user whether to switch Google accounts " +
        "with `re_auth`. Free accounts allow about 50 chat queries per day; paid plans allow more.",
    });
    this.name = "RateLimitError";
  }
}

/** The browser is not signed in and could not be signed in automatically. */
export class AuthRequiredError extends ToolError {
  constructor(message: string = "The browser is not signed in to Google") {
    super("AUTH_REQUIRED", message, {
      nextStep: "Ask the user to be ready to sign in, then call `setup_auth`.",
    });
    this.name = "AuthRequiredError";
  }
}

/** The message of any thrown value: `Error.message`, or its string form. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True for the rejection an aborted `AbortSignal` produces. */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** Any thrown value as a {@link ToolError}, so every failure has a code. */
export function toToolError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  if (isAbortError(error)) {
    return new ToolError("CANCELLED", "The call was cancelled by the client", { cause: error });
  }
  return new ToolError("INTERNAL", errorMessage(error), { cause: error });
}
