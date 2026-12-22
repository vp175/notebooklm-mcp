/**
 * Global type definitions for NotebookLM MCP Server
 */

/**
 * Session information returned by the API
 */
export interface SessionInfo {
  id: string;
  created_at: number;
  last_activity: number;
  age_seconds: number;
  inactive_seconds: number;
  message_count: number;
  notebook_url: string;
  /** An operation is using the session right now. */
  busy: boolean;
  /** A submitted question whose answer has not been collected yet. */
  pending_question?: string;
}

/**
 * Result from asking a question
 */
export interface AskQuestionResult {
  status: "success";
  question: string;
  answer: string;
  notebook_url: string;
  session_id: string;
  session_info: {
    age_seconds: number;
    message_count: number;
    last_activity: number;
  };
  /**
   * Provenance envelope (issue #42). Tells the host agent that `answer` is
   * LLM-generated synthesis over user-uploaded (potentially attacker-
   * influenceable) documents, not a deterministic retrieval result.
   */
  _provenance?: {
    provider: "google-notebooklm";
    model: "gemini-2.5";
    via: "chrome-automation";
    grounding: "user-uploaded-documents";
    ai_generated: true;
  };
  /**
   * Structured citations extracted from the answer (issue #20). Populated when
   * the caller passes `source_format` other than `none`.
   */
  sources?: Array<{
    marker: string;
    number: number;
    sourceName: string;
    sourceText: string;
  }>;
  /**
   * Effective `source_format` used to render `answer`. Mirrors what the caller
   * requested (or the default `none`) so downstream tools can adapt.
   */
  source_format?: "none" | "inline" | "footnotes" | "json";
  /**
   * Set when a non-`none` `source_format` was requested but no citations could
   * be read from the answer. Previously that case was indistinguishable from
   * "citations not requested": the `sources` key was simply absent.
   */
  sources_note?: string;
  /**
   * Set when the caller supplied a `session_id` that this server does not know
   * (stale id, expired session, or a different server process). A brand-new
   * session answered the question and carries none of the earlier context.
   */
  session_note?: string;
}

/**
 * Report what a long call is doing. The dispatcher turns each message into an
 * MCP progress notification with an increasing progress value.
 */
export type ProgressCallback = (message: string) => Promise<void>;

/** What the dispatcher gives a handler besides its arguments. */
export interface ToolCallContext {
  progress: ProgressCallback;
  /** Aborts when the client cancels the call or goes away. */
  signal: AbortSignal;
  confirm: ConfirmContext;
}

/**
 * A confirmation round-trip, as the tool handlers see it.
 *
 * `canElicit` is whether this client can answer a confirmation at all;
 * `responses` carries the answers a retried call brought back (the
 * multi-round-trip flow of protocol revision 2026-07-28, which the SDK also
 * serves to 2025-era clients through its legacy elicitation shim).
 */
export interface ConfirmContext {
  canElicit: boolean;
  responses?: Record<string, unknown>;
}
