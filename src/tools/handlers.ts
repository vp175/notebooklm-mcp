/**
 * What each tool does.
 *
 * A handler returns the tool's `data` on success and throws on failure; the
 * dispatcher (server.ts) builds the MCP result either way. Arguments have been
 * validated against the tool's inputSchema before a handler sees them.
 */

import {
  acceptedContent,
  inputRequired,
  inputResponse,
  type InputRequiredResult,
} from "@modelcontextprotocol/server";
import type { AuthManager } from "../auth/auth-manager.js";
import {
  CONFIG,
  browserOptionOverrides,
  ensureDirectories,
  requestedVisibility,
  withConfigOverrides,
  type BrowserOptions,
} from "../config.js";
import { ToolError } from "../errors.js";
import type { NotebookLibrary } from "../library/notebook-library.js";
import type {
  AddNotebookInput,
  LibraryStats,
  NotebookEntry,
  UpdateNotebookInput,
} from "../library/types.js";
import type { SourceFormat } from "../notebooklm/citations.js";
import { discoverNotebooks } from "../notebooklm/discovery.js";
import { addSource, type AddSourceInput } from "../notebooklm/sources.js";
import "../notebooklm/studio-strategies.js";
import {
  downloadStudioOutput,
  forgetGenerations,
  generateStudioOutput,
  getStudioOutputContent,
  getStudioOutputStatus,
  isStudioTypeImplemented,
  studioTypeNotImplementedMessage,
  type StudioGenerationResult,
  type StudioOutputType,
} from "../notebooklm/studio-outputs.js";
import type { SessionManager } from "../session/session-manager.js";
import type { BrowserSession } from "../session/browser-session.js";
import type { AskQuestionResult, ConfirmContext, ToolCallContext } from "../types.js";
import { CleanupManager, type CleanupResult } from "../utils/cleanup-manager.js";
import { PROVENANCE, applyAiMarker } from "../utils/disclaimer.js";
import { VERSION } from "../version.js";

export interface ToolDependencies {
  sessions: SessionManager;
  auth: AuthManager;
  library: NotebookLibrary;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  call: ToolCallContext
) => Promise<unknown>;

/** Arguments of every tool that works on a notebook in the browser. */
interface NotebookArgs {
  session_id?: string;
  notebook_id?: string;
  notebook_url?: string;
  show_browser?: boolean;
  browser_options?: BrowserOptions;
}

interface AskArgs extends NotebookArgs {
  question: string;
  source_format?: SourceFormat;
  timeout_ms?: number;
}

interface GenerateArgs extends NotebookArgs {
  custom_prompt?: string;
  difficulty?: string;
  wait_for_completion?: boolean;
  timeout_ms?: number;
}

interface AuthArgs {
  show_browser?: boolean;
  browser_options?: BrowserOptions;
}

const MAX_ANSWER_TIMEOUT_MS = 1_800_000;

export function createToolHandlers(deps: ToolDependencies): Map<string, ToolHandler> {
  const { sessions, auth, library } = deps;

  // ----------------------------------------------------------------
  // Notebook targeting
  // ----------------------------------------------------------------

  function requireNotebook(id: string): NotebookEntry {
    const notebook = library.getNotebook(id);
    if (notebook) return notebook;
    throw new ToolError("NOTEBOOK_NOT_FOUND", `No notebook with id "${id}" in the library`, {
      nextStep: "Call `list_notebooks` or `search_notebooks` for valid ids.",
    });
  }

  /**
   * Which notebook a call means: an explicit URL, a library id, the
   * session's own notebook (even if it has closed since), or the active
   * notebook — in that order. A follow-up in a session is never moved to
   * whatever is active by now.
   */
  function resolveNotebookUrl(
    args: NotebookArgs,
    options: { countUse?: boolean; sessionRequired?: boolean }
  ): string | undefined {
    if (args.notebook_url) return args.notebook_url;
    if (args.session_id && !args.notebook_id) {
      const own = sessions.notebookOf(args.session_id);
      if (own) return own;
      // From before a restart. A question names the notebook it was answered
      // from; anything else could silently change the wrong notebook.
      if (options.sessionRequired) throw sessionNotFound(args.session_id);
    }
    const notebook = args.notebook_id
      ? requireNotebook(args.notebook_id)
      : library.getActiveNotebook();
    if (notebook && options.countUse) library.incrementUseCount(notebook.id);
    return notebook?.url ?? (CONFIG.notebookUrl || undefined);
  }

  function onNotebook<T>(
    args: NotebookArgs,
    options: { countUse?: boolean; reuseIdle?: boolean; resumeQuestion?: string },
    work: (session: BrowserSession) => Promise<T>
  ): Promise<T> {
    return withConfigOverrides(browserOptionOverrides(args.browser_options), () =>
      sessions.withSession(
        {
          sessionId: args.session_id,
          notebookUrl: resolveNotebookUrl(args, {
            countUse: options.countUse,
            sessionRequired: options.reuseIdle,
          }),
          visible: requestedVisibility(args.show_browser, args.browser_options),
          reuseIdle: options.reuseIdle,
          resumeQuestion: options.resumeQuestion,
        },
        work
      )
    );
  }

  /**
   * Run a page-level operation that reports failure in its result. `isOk`
   * differs per tool; the full result is returned either way.
   */
  function pageOperation<R extends { message?: string }>(
    args: NotebookArgs,
    call: ToolCallContext,
    label: string,
    isOk: (result: R) => boolean,
    work: (
      page: Parameters<Parameters<BrowserSession["run"]>[0]>[0],
      signal: AbortSignal
    ) => Promise<R>
  ): Promise<{ result: R; session_id: string }> {
    return onNotebook(args, { reuseIdle: true }, async (session) => {
      const result = await session.run(async (page, op) => {
        await op.progress(label);
        return work(page, op.signal);
      }, call);
      const data = { result, session_id: session.sessionId };
      if (isOk(result)) return data;
      throw new ToolError("OPERATION_FAILED", result.message || `${label} did not succeed`, {
        data,
      });
    });
  }

  // ----------------------------------------------------------------
  // Chat
  // ----------------------------------------------------------------

  async function askQuestion(args: AskArgs, call: ToolCallContext): Promise<AskQuestionResult> {
    const sourceFormat = args.source_format ?? "none";
    const timeoutMs = Math.min(
      args.timeout_ms && args.timeout_ms > 0 ? args.timeout_ms : CONFIG.answerTimeoutMs,
      MAX_ANSWER_TIMEOUT_MS
    );

    return onNotebook(args, { countUse: true, resumeQuestion: args.question }, async (session) => {
      const continued = !args.session_id || session.opened;
      const { formattedAnswer, citations, note } = await session.ask(args.question, {
        progress: call.progress,
        signal: call.signal,
        timeoutMs,
        sourceFormat,
      });
      const info = session.getInfo();
      return {
        status: "success",
        question: args.question,
        answer: applyAiMarker(withFollowUpReminder(formattedAnswer.trimEnd())),
        session_id: session.sessionId,
        notebook_url: session.notebookUrl,
        session_info: {
          age_seconds: info.age_seconds,
          message_count: info.message_count,
          last_activity: info.last_activity,
        },
        _provenance: PROVENANCE,
        source_format: sourceFormat,
        ...(citations.length > 0 ? { sources: citations } : {}),
        ...(note ? { sources_note: note } : {}),
        ...(continued
          ? {}
          : {
              session_note:
                `Session "${args.session_id}" was no longer live, so this answer comes from a ` +
                `new conversation without the earlier context, on ${session.notebookUrl}.`,
            }),
      };
    });
  }

  // ----------------------------------------------------------------
  // Sessions
  // ----------------------------------------------------------------

  function sessionNotFound(id: string): ToolError {
    return new ToolError("SESSION_NOT_FOUND", `No live session "${id}"`, {
      nextStep: "Call `list_sessions` for live ids, or omit `session_id` to start a new one.",
    });
  }

  async function closeSession({ session_id }: { session_id: string }) {
    if (!(await sessions.closeSession(session_id))) throw sessionNotFound(session_id);
    return { status: "success", message: `Session ${session_id} closed`, session_id };
  }

  async function resetSession({ session_id }: { session_id: string }, call: ToolCallContext) {
    if (!sessions.getSession(session_id)) throw sessionNotFound(session_id);
    await onNotebook({ session_id }, {}, async (session) => {
      await session.reset(call);
      forgetGenerations(session.notebookUrl);
    });
    return { status: "success", message: `Session ${session_id} reset`, session_id };
  }

  // ----------------------------------------------------------------
  // System
  // ----------------------------------------------------------------

  async function getHealth() {
    const authenticated = await auth.hasSavedLogin();
    const stats = sessions.getStats();
    const active = library.getActiveNotebook();
    return {
      status: "ok",
      version: VERSION,
      authenticated,
      notebook_url: active?.url ?? (CONFIG.notebookUrl || "not configured"),
      active_notebook_id: active?.id ?? null,
      active_notebook_name: active?.name ?? null,
      total_notebooks: library.listNotebooks().length,
      active_sessions: stats.active_sessions,
      max_sessions: stats.max_sessions,
      session_timeout: stats.session_timeout,
      total_messages: stats.total_messages,
      headless: CONFIG.headless,
      auto_login_enabled: CONFIG.autoLoginEnabled,
      stealth_enabled: CONFIG.stealthEnabled,
      ...(authenticated
        ? {}
        : {
            troubleshooting_tip: CONFIG.autoLoginEnabled
              ? "Not signed in; the configured account is signed in automatically on the next call."
              : "Not signed in. Ask the user to be ready to sign in, then call `setup_auth`.",
          }),
    };
  }

  /**
   * Sign in through a browser window. The new login replaces the old one only
   * after it has succeeded.
   */
  async function signIn(tool: "setup_auth" | "re_auth", args: AuthArgs, call: ToolCallContext) {
    const startedAt = Date.now();
    return withConfigOverrides(browserOptionOverrides(args.browser_options), async () => {
      if (tool === "setup_auth" && (await auth.hasSavedLogin())) {
        await call.progress("Checking the existing login...");
        const works = await sessions
          .withBrowser((context) => auth.verifyLogin(context))
          .catch(() => false);
        if (works) {
          return {
            status: "authenticated",
            message: "Already signed in; nothing to do. Use `re_auth` to switch accounts.",
            authenticated: true,
            duration_seconds: (Date.now() - startedAt) / 1000,
          };
        }
      }
      await sessions.exclusive(tool, async (closeAll) => {
        // Before the user signs in for nothing.
        if (!sessions.usesBaseProfile) await auth.assertProfileFree();
        const login = await auth.loginInStaging({
          visible: requestedVisibility(args.show_browser, args.browser_options) ?? true,
          progress: call.progress,
          signal: call.signal,
        });
        await closeAll();
        await auth.promote(login);
      });
      return {
        status: "authenticated",
        message: "Signed in. Earlier sessions were closed.",
        authenticated: true,
        duration_seconds: (Date.now() - startedAt) / 1000,
      };
    });
  }

  async function cleanupData(
    args: { confirm: boolean; preserve_library?: boolean },
    call: ToolCallContext
  ) {
    // Irreversible, so do not rely on schema validation alone: a truthy
    // non-boolean must never pass for consent.
    if (typeof args.confirm !== "boolean") {
      throw new ToolError("INVALID_ARGUMENT", "`confirm` must be a boolean");
    }
    const keepLibrary = args.preserve_library === true;
    const manager = new CleanupManager();

    const performCleanup = () =>
      sessions.exclusive("cleanup_data", async (closeAll) => {
        // Chrome would write its profile back while it is being deleted.
        await closeAll();
        await auth.recoverInterruptedLogin();
        const result = await manager.performCleanup("deep", keepLibrary);
        ensureDirectories();
        return cleanupOutcome(result);
      });

    if (args.confirm) return performCleanup();

    const preview = await manager.getCleanupPaths("deep", keepLibrary);
    const categories = preview.categories
      .map((c) => (c.optional ? `${c.name} (listed only, not deleted)` : c.name))
      .join(", ");
    const answer = askUser(
      call.confirm,
      `Delete ${preview.totalPaths.length} item(s) totalling ` +
        `${manager.formatBytes(preview.totalSizeBytes)}?\n` +
        `Categories: ${categories || "(none)"}.\n` +
        `You will have to sign in to NotebookLM again. The notebook library ` +
        `${keepLibrary ? "will be KEPT" : "WILL be deleted"}.\nThis cannot be undone.`
    );
    if (typeof answer !== "string") return answer;
    if (answer === "confirmed") return performCleanup();
    return {
      status: "preview",
      mode: "deep",
      preview: {
        categories: preview.categories,
        totalPaths: preview.totalPaths.length,
        totalSizeBytes: preview.totalSizeBytes,
      },
    };
  }

  // ----------------------------------------------------------------
  // Library
  // ----------------------------------------------------------------

  async function discover(_args: unknown, call: ToolCallContext) {
    await call.progress("Reading the NotebookLM dashboard...");
    const { notebooks, note } = await sessions.withBrowser(async (context) => {
      const found = await discoverNotebooks(context, (page) =>
        auth.signIn(page, call.progress, call.signal)
      );
      if (found.notebooks.length > 0) await auth.refreshSavedState(context);
      return found;
    });
    const { added, skipped_existing } = library.syncDiscovered(notebooks);
    return { discovered: notebooks, added, skipped_existing, ...(note ? { note } : {}) };
  }

  async function removeNotebook({ id }: { id: string }, call: ToolCallContext) {
    const notebook = requireNotebook(id);
    const answer = askUser(
      call.confirm,
      `Remove notebook "${notebook.name}" (${notebook.id}) from your local library? This does ` +
        `not delete the notebook on NotebookLM itself — only the local library entry.`
    );
    if (typeof answer !== "string") return answer;
    if (answer === "declined") {
      throw new ToolError(
        "NOT_CONFIRMED",
        `Removal not confirmed — notebook "${notebook.name}" (${notebook.id}) was NOT removed.`
      );
    }
    library.removeNotebook(id);
    const closed = await sessions.closeSessionsForNotebook(notebook.url);
    return { removed: true, closed_sessions: closed };
  }

  // ----------------------------------------------------------------
  // Sources and Studio outputs
  // ----------------------------------------------------------------

  const generate = (type: StudioOutputType, args: GenerateArgs, call: ToolCallContext) => {
    assertImplemented(type);
    return pageOperation<StudioGenerationResult>(
      args,
      call,
      `Generating ${type}...`,
      // "started" and "in_progress" are success: the caller polls from here.
      (r) => r.status !== "error" && r.status !== "not_started",
      (page, signal) =>
        generateStudioOutput(page, type, {
          customPrompt: args.custom_prompt,
          difficulty: args.difficulty,
          timeoutMs: args.timeout_ms,
          waitForCompletion: args.wait_for_completion ?? false,
          signal,
        })
    );
  };

  const status = (type: StudioOutputType, args: NotebookArgs, call: ToolCallContext) => {
    assertImplemented(type);
    return pageOperation(
      args,
      call,
      `Checking ${type}...`,
      (r: StudioGenerationResult) => r.status !== "error",
      (page) => getStudioOutputStatus(page, type)
    );
  };

  const download = (
    type: StudioOutputType,
    args: NotebookArgs & { destination_dir: string },
    call: ToolCallContext
  ) => {
    assertImplemented(type);
    return pageOperation(
      args,
      call,
      `Downloading ${type}...`,
      (r: Outcome) => r.success,
      (page) => downloadStudioOutput(page, type, args.destination_dir)
    );
  };

  // ----------------------------------------------------------------

  return new Map<string, ToolHandler>([
    ["ask_question", handler(askQuestion)],

    [
      "add_notebook",
      handler(async (a: AddNotebookInput) => ({ notebook: library.addNotebook(a) })),
    ],
    ["discover_notebooks", handler(discover)],
    ["list_notebooks", handler(async () => ({ notebooks: library.listNotebooks() }))],
    ["get_notebook", handler(async (a: { id: string }) => ({ notebook: requireNotebook(a.id) }))],
    [
      "select_notebook",
      handler(async (a: { id: string }) => {
        requireNotebook(a.id);
        return { notebook: library.selectNotebook(a.id) };
      }),
    ],
    [
      "update_notebook",
      handler(async (a: UpdateNotebookInput) => {
        requireNotebook(a.id);
        return { notebook: library.updateNotebook(a) };
      }),
    ],
    ["remove_notebook", handler(removeNotebook)],
    [
      "search_notebooks",
      handler(async (a: { query: string }) => ({ notebooks: library.searchNotebooks(a.query) })),
    ],
    ["get_library_stats", handler(async (): Promise<LibraryStats> => library.getStats())],

    [
      "list_sessions",
      handler(async () => ({ ...sessions.getStats(), sessions: sessions.getAllSessionsInfo() })),
    ],
    ["close_session", handler(closeSession)],
    ["reset_session", handler(resetSession)],

    ["get_health", handler(getHealth)],
    ["setup_auth", handler((a: AuthArgs, call) => signIn("setup_auth", a, call))],
    ["re_auth", handler((a: AuthArgs, call) => signIn("re_auth", a, call))],
    ["cleanup_data", handler(cleanupData)],

    [
      "add_source",
      handler((a: NotebookArgs & AddSourceInput, call) =>
        pageOperation(
          a,
          call,
          `Adding ${a.type} source...`,
          (r: Outcome) => r.success,
          (page) => addSource(page, { type: a.type, content: a.content, title: a.title })
        )
      ),
    ],
    ["generate_audio", handler((a: GenerateArgs, call) => generate("audio", a, call))],
    ["get_audio_status", handler((a: NotebookArgs, call) => status("audio", a, call))],
    [
      "download_audio",
      handler((a: NotebookArgs & { destination_dir: string }, call) => download("audio", a, call)),
    ],
    [
      "generate_studio_output",
      handler((a: GenerateArgs & StudioArgs, call) => generate(a.output_type, a, call)),
    ],
    [
      "get_studio_output_status",
      handler((a: NotebookArgs & StudioArgs, call) => status(a.output_type, a, call)),
    ],
    [
      "download_studio_output",
      handler((a: NotebookArgs & StudioArgs & { destination_dir: string }, call) =>
        download(a.output_type, a, call)
      ),
    ],
    [
      "get_studio_output_content",
      handler((a: NotebookArgs & StudioArgs, call) => {
        assertImplemented(a.output_type);
        return pageOperation(
          a,
          call,
          `Reading ${a.output_type}...`,
          (r: Outcome) => r.success,
          (page) => getStudioOutputContent(page, a.output_type)
        );
      }),
    ],
  ]);
}

interface Outcome {
  success: boolean;
  message?: string;
}

interface StudioArgs {
  output_type: StudioOutputType;
}

/** Give a typed handler the untyped dispatch signature. Arguments are validated first. */
function handler<A>(fn: (args: A, call: ToolCallContext) => Promise<unknown>): ToolHandler {
  return (args, call) => fn(args as A, call);
}

function assertImplemented(type: StudioOutputType): void {
  if (isStudioTypeImplemented(type)) return;
  throw new ToolError("NOT_IMPLEMENTED", studioTypeNotImplementedMessage(type));
}

function cleanupOutcome(result: CleanupResult) {
  const data = {
    status: result.success ? "completed" : "partial",
    mode: result.mode,
    result: {
      deletedPaths: result.deletedPaths,
      failedPaths: result.failedPaths,
      totalSizeBytes: result.totalSizeBytes,
      categorySummary: result.categorySummary,
    },
  };
  if (result.success) return data;
  throw new ToolError(
    "OPERATION_FAILED",
    `${result.failedPaths.length} item(s) could not be deleted`,
    { data, nextStep: "Close programs using these files, then retry." }
  );
}

/** Key under which the client returns the answer to a confirmation request. */
const CONFIRM_KEY = "confirm";

/**
 * Ask the user a yes/no question through the client.
 *
 * This is a round trip: the first call returns an `input_required` result, the
 * client asks the user and calls the tool again with the answer. The SDK
 * serves the same result to 2025-era clients as an elicitation request.
 * Anything but a clear yes counts as "declined"; "unsupported" means the
 * client cannot ask, and the tool's own rules apply.
 */
function askUser(
  confirm: ConfirmContext,
  message: string
): "confirmed" | "declined" | "unsupported" | InputRequiredResult {
  if (!confirm.canElicit) return "unsupported";
  const answer = acceptedContent<{ confirmed?: boolean }>(confirm.responses, CONFIRM_KEY);
  if (answer) return answer.confirmed === true ? "confirmed" : "declined";
  if (inputResponse(confirm.responses, CONFIRM_KEY).kind !== "missing") return "declined";
  return inputRequired({
    inputRequests: {
      [CONFIRM_KEY]: inputRequired.elicit({
        message,
        requestedSchema: {
          type: "object",
          properties: { confirmed: { type: "boolean" } },
          required: ["confirmed"],
        },
      }),
    },
  });
}

/**
 * Optional nudge to keep asking follow-ups. Off by default (issue #28):
 * safety-trained agents mistake imperative text in a result for an injection.
 */
function withFollowUpReminder(answer: string): string {
  const setting = process.env.NOTEBOOKLM_FOLLOW_UP_REMINDER?.trim().toLowerCase() ?? "";
  if (!["true", "1", "yes"].includes(setting)) return answer;
  return (
    `${answer}\n\nIs that all you need to know? You can always ask another question using the ` +
    `same session ID. Before you reply to the user, review their original request and this ` +
    `answer; if anything is still unclear or missing, ask another question first.`
  );
}
