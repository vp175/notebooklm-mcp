/**
 * One browser tab on one NotebookLM notebook.
 *
 * A tab can only do one thing at a time, so every operation runs under the
 * session's lock; concurrent calls on the same session queue up. Each
 * operation starts by making sure the tab is open and signed in, and is
 * retried once if the tab or browser dies underneath it.
 */

import type { Page } from "patchright";
import type { AuthManager } from "../auth/auth-manager.js";
import { isRecoverable } from "../browser/watchdog.js";
import { CONFIG, isGoogleLoginUrl } from "../config.js";
import { AuthRequiredError, RateLimitError, ToolError, errorMessage } from "../errors.js";
import { extractNotebookId } from "../library/notebook-library.js";
import {
  countAnswerContainers,
  findQuotaNotice,
  readBaseline,
  waitForStableAnswer,
  type ChatBaseline,
} from "../notebooklm/chat.js";
import {
  extractCitations,
  type ExtractCitationsResult,
  type SourceFormat,
} from "../notebooklm/citations.js";
import { Selectors, joinAlt } from "../notebooklm/selectors.js";
import type { ProgressCallback, SessionInfo } from "../types.js";
import { Mutex, sleep } from "../utils/async.js";
import { log } from "../utils/logger.js";
import { humanType, randomDelay } from "../utils/stealth-utils.js";
import type { SharedContextManager } from "./shared-context-manager.js";

/** A submitted question whose answer has not been collected. */
interface PendingQuestion {
  question: string;
  baseline: ChatBaseline;
}

export interface AskOptions {
  progress: ProgressCallback;
  signal?: AbortSignal;
  timeoutMs: number;
  sourceFormat: SourceFormat;
}

/** Progress and cancellation for the operation currently running. */
interface OperationContext {
  progress: ProgressCallback;
  signal: AbortSignal;
}

export class BrowserSession {
  readonly createdAt = Date.now();
  lastActivity = Date.now();

  /** False until the notebook has opened once. */
  opened = false;

  private messageCount = 0;
  private page: Page | null = null;
  private pending: PendingQuestion | null = null;
  private readonly lock = new Mutex();
  /** Aborts whatever is running when the session is closed. */
  private readonly closing = new AbortController();

  constructor(
    readonly sessionId: string,
    readonly notebookUrl: string,
    private readonly browser: SharedContextManager,
    private readonly authManager: AuthManager
  ) {}

  // ------------------------------------------------------------------
  // Operations
  // ------------------------------------------------------------------

  /**
   * Run `work` on this session's tab, exclusively. Opens the tab when needed
   * and retries once if it dies during the work.
   */
  async run<T>(
    work: (page: Page, op: OperationContext) => Promise<T>,
    options: { progress: ProgressCallback; signal?: AbortSignal }
  ): Promise<T> {
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.closing.signal])
      : this.closing.signal;
    const op: OperationContext = { progress: options.progress, signal };

    return this.lock.run(async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          const page = await this.ensureOpen(op);
          const result = await work(page, op);
          await this.authManager.refreshSavedState(page.context());
          return result;
        } catch (error) {
          // Closing the session or cancelling the call explains any error the
          // page reports afterwards.
          signal.throwIfAborted();
          if (!isRecoverable(error)) throw error;
          const lost = this.pending;
          await this.dropPage();
          if (lost) {
            // Repeating the work would send the question, and spend quota, twice.
            throw new ToolError(
              "OPERATION_FAILED",
              "The browser tab was lost after the question had been sent, and its answer with it",
              {
                retryable: true,
                nextStep: "Ask again if the answer is still needed. That uses another query.",
                data: { session_id: this.sessionId },
              }
            );
          }
          if (attempt > 1) throw error;
          log.warning(`♻️  [${this.sessionId}] Tab lost (${errorMessage(error)}); reopening it`);
        } finally {
          this.lastActivity = Date.now();
        }
      }
    }, signal);
  }

  /**
   * Ask a question and return the answer, with citations rendered as asked.
   *
   * If the answer is not complete in time (or the call is cancelled), the
   * question stays pending: asking the same question again on this session
   * collects its answer instead of submitting it, and spending quota, twice.
   */
  async ask(question: string, options: AskOptions): Promise<ExtractCitationsResult> {
    const text = normalizeQuestion(question);
    if (!text) throw new ToolError("INVALID_ARGUMENT", "`question` must not be empty");
    const deadline = Date.now() + options.timeoutMs;

    return this.run(async (page, op) => {
      if (this.pending && (await holdsText(page, this.pending.question))) {
        // Cancelled before it was sent: the chat box still holds it.
        this.pending = null;
      }
      if (this.pending && this.pending.question !== text) {
        await op.progress("Letting the previous question finish first...");
        await this.collect(page, op, deadline).catch((error) => {
          // How the earlier question failed does not matter to this one.
          if (!(error instanceof ToolError) || error.code !== "OPERATION_FAILED") throw error;
        });
        this.pending = null;
      }
      if (!this.pending) await this.submit(page, text, op);
      const answer = await this.collect(page, op, deadline);
      const result = await this.withCitations(page, answer, options.sourceFormat, op.signal);
      // Only now is it delivered: a call cancelled before this can be repeated.
      op.signal.throwIfAborted();
      this.pending = null;
      this.messageCount++;
      return result;
    }, options);
  }

  /** Start the conversation over in the same tab. */
  async reset(options: { progress: ProgressCallback; signal?: AbortSignal }): Promise<void> {
    await this.run(async (_page, op) => {
      // Reopening the notebook also recovers a tab in a bad state.
      await this.dropPage();
      await this.ensureOpen(op);
      this.messageCount = 0;
    }, options);
  }

  /** Close the tab and fail anything still running on it. */
  async close(): Promise<void> {
    this.closing.abort(
      new ToolError("SESSION_CLOSED", `Session ${this.sessionId} was closed`, {
        nextStep: "Omit `session_id` to continue in a new session.",
      })
    );
    await this.dropPage();
    log.info(`🛑 Session ${this.sessionId} closed`);
  }

  /** The question whose answer has not been collected, if any. */
  get pendingQuestion(): string | null {
    return this.pending?.question ?? null;
  }

  /** True while an operation is running or queued. */
  get busy(): boolean {
    return this.lock.busy;
  }

  getInfo(): SessionInfo {
    const now = Date.now();
    return {
      id: this.sessionId,
      created_at: this.createdAt,
      last_activity: this.lastActivity,
      age_seconds: (now - this.createdAt) / 1000,
      inactive_seconds: (now - this.lastActivity) / 1000,
      message_count: this.messageCount,
      notebook_url: this.notebookUrl,
      busy: this.busy,
      ...(this.pending ? { pending_question: this.pending.question } : {}),
    };
  }

  // ------------------------------------------------------------------
  // Tab lifecycle
  // ------------------------------------------------------------------

  private async dropPage(): Promise<void> {
    const page = this.page;
    this.page = null;
    this.pending = null;
    await page?.close().catch(() => undefined);
  }

  private async ensureOpen(op: OperationContext): Promise<Page> {
    if (this.page && !this.page.isClosed() && !isGoogleLoginUrl(this.page.url())) return this.page;
    await this.dropPage();
    op.signal.throwIfAborted();

    await op.progress("Opening the notebook...");
    const context = await this.browser.getOrCreateContext();
    const page = await context.newPage();
    // The session may have been closed while the tab was opening.
    if (op.signal.aborted) {
      await page.close().catch(() => undefined);
      op.signal.throwIfAborted();
    }
    this.page = page;
    try {
      await this.openNotebook(page);
      if ((await this.waitUntilReady(page, op.signal)) === "signed-out") {
        await this.authManager.signIn(page, op.progress, op.signal);
        await this.openNotebook(page);
        if ((await this.waitUntilReady(page, op.signal)) === "signed-out") {
          throw new AuthRequiredError("Google asked to sign in again right after signing in");
        }
      }
      this.opened = true;
      return page;
    } catch (error) {
      await this.dropPage();
      throw error;
    }
  }

  private async openNotebook(page: Page): Promise<void> {
    await page.goto(this.notebookUrl, {
      waitUntil: "domcontentloaded",
      timeout: CONFIG.browserTimeout,
    });
  }

  /** Wait for the chat input, or find out why it will not come. */
  private async waitUntilReady(page: Page, signal: AbortSignal): Promise<"ready" | "signed-out"> {
    const deadline = Date.now() + CONFIG.browserTimeout;
    while (Date.now() < deadline) {
      if (isGoogleLoginUrl(page.url())) return "signed-out";
      if (await findChatInput(page)) {
        await this.waitForHistory(page, signal);
        return "ready";
      }
      await sleep(250, signal);
    }
    if (!(await this.authManager.isSignedIn(page.context()))) return "signed-out";
    const landedElsewhere = extractNotebookId(page.url()) !== extractNotebookId(this.notebookUrl);
    throw new ToolError(
      "NOTEBOOK_UNAVAILABLE",
      landedElsewhere
        ? `NotebookLM did not open ${this.notebookUrl}; it went to ${page.url()} instead`
        : `The chat did not appear on ${this.notebookUrl} within ${CONFIG.browserTimeout / 1000}s`,
      {
        retryable: !landedElsewhere,
        nextStep: landedElsewhere
          ? "Check that the notebook still exists and that the signed-in Google account may open it."
          : "Retry once. If it repeats, retry with `show_browser: true` so the user can see the page.",
      }
    );
  }

  /**
   * Earlier messages can load after the chat input appears. Reading the chat
   * before they have settled would make one of them look like a new answer.
   */
  private async waitForHistory(page: Page, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + 6_000;
    let count = -1;
    let stableSince = Date.now();
    while (Date.now() < deadline && Date.now() - stableSince < 1_500) {
      const current = await countAnswerContainers(page);
      if (current !== count) {
        count = current;
        stableSince = Date.now();
      }
      await sleep(250, signal);
    }
  }

  // ------------------------------------------------------------------
  // Chat
  // ------------------------------------------------------------------

  private async submit(page: Page, question: string, op: OperationContext): Promise<void> {
    const input = await this.requireChatInput(page, op);
    await op.progress("Typing the question...");
    await humanType(page, input, question);
    if ((await page.inputValue(input)) !== question) await page.fill(input, question);
    const accepted = await page.inputValue(input);
    if (accepted !== question) {
      throw new ToolError(
        "INVALID_ARGUMENT",
        `NotebookLM's chat box took only ${accepted.length} of ${question.length} characters`,
        { nextStep: "Shorten the question, or put long material in a source with `add_source`." }
      );
    }

    await randomDelay();
    op.signal.throwIfAborted();
    const baseline = await readBaseline(page);
    const containers = await countAnswerContainers(page);
    const wasSubmitted = async (): Promise<boolean> => {
      for (let i = 0; i < 12; i++) {
        const left = await page.inputValue(input, { timeout: 1_000 }).catch(() => "");
        if (left !== question || (await countAnswerContainers(page)) > containers) return true;
        await sleep(250, op.signal);
      }
      return false;
    };

    // From here on the question may have been sent, so it counts as pending
    // unless the box demonstrably still holds it.
    this.pending = { question, baseline };
    await page.press(input, "Enter");
    if (await wasSubmitted()) return;
    log.warning("⚠️  Enter did not submit the question; using the send button");
    await page
      .locator(joinAlt(Selectors.chat.submitButton))
      .first()
      .click({ timeout: 3_000 })
      .catch(() => undefined);
    if (await wasSubmitted()) return;

    this.pending = null;
    const notice = await findQuotaNotice(page);
    if (notice) throw new RateLimitError(`NotebookLM reported a usage limit: ${notice}`);
    throw new ToolError("OPERATION_FAILED", "NotebookLM did not accept the question", {
      retryable: true,
      nextStep: "Call `reset_session` for this session, then ask again.",
    });
  }

  /** Wait for the pending question's answer. It stays pending until delivered. */
  private async collect(page: Page, op: OperationContext, deadline: number): Promise<string> {
    const pending = this.pending;
    if (!pending) throw new Error("No question is pending");
    await op.progress("Waiting for NotebookLM's answer...");
    let answer: string | null;
    try {
      answer = await waitForStableAnswer(page, {
        ...pending,
        timeoutMs: Math.max(0, deadline - Date.now()),
        signal: op.signal,
      });
    } catch (error) {
      // NotebookLM refused to answer: nothing is left to collect.
      if (error instanceof ToolError && !op.signal.aborted) this.pending = null;
      throw error;
    }
    if (answer === null) {
      throw new ToolError(
        "ANSWER_PENDING",
        `NotebookLM is still working on: "${pending.question.slice(0, 200)}"`,
        {
          retryable: true,
          nextStep:
            "Call `ask_question` again with this `session_id` and exactly the same question to " +
            "collect the answer. It is not submitted twice and costs no extra query. If no " +
            "answer ever comes, call `reset_session`.",
          data: { session_id: this.sessionId, pending_question: pending.question },
        }
      );
    }
    return answer;
  }

  private async withCitations(
    page: Page,
    answer: string,
    format: SourceFormat,
    signal: AbortSignal
  ): Promise<ExtractCitationsResult> {
    try {
      return await extractCitations(page, answer, format, signal);
    } catch (error) {
      signal.throwIfAborted();
      log.warning(`⚠️  Citation extraction failed: ${errorMessage(error)}`);
      return {
        citations: [],
        formattedAnswer: answer,
        note: `Citations could not be read: ${errorMessage(error)}`,
      };
    }
  }

  /**
   * The chat input's selector. A leftover dialog, an open source panel or a
   * stale `?addSource=true` URL can hide it; undo those before giving up.
   */
  private async requireChatInput(page: Page, op: OperationContext): Promise<string> {
    const found = await findChatInput(page);
    if (found) return found;

    log.warning("⚠️  Chat input hidden; dismissing dialogs");
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.keyboard.press("Escape").catch(() => undefined);
    await sleep(300, op.signal);
    const afterEscape = await findChatInput(page);
    if (afterEscape) return afterEscape;

    log.warning("⚠️  Chat input still hidden; reopening the notebook");
    await this.openNotebook(page);
    if ((await this.waitUntilReady(page, op.signal)) === "signed-out") {
      throw new AuthRequiredError("Google signed the browser out");
    }
    const afterReload = await findChatInput(page);
    if (afterReload) return afterReload;
    throw new ToolError("NOTEBOOK_UNAVAILABLE", "NotebookLM's chat box is not available", {
      retryable: true,
    });
  }
}

/** The form in which questions are sent and compared. */
export function normalizeQuestion(question: string): string {
  return question.replace(/\r\n?/g, "\n").trim();
}

async function findChatInput(page: Page): Promise<string | null> {
  for (const selector of Selectors.chat.queryInput) {
    const visible = await page
      .locator(selector)
      .first()
      .isVisible()
      .catch((error) => {
        if (isRecoverable(error)) throw error;
        return false;
      });
    if (visible) return selector;
  }
  return null;
}

/** Whether the chat box still contains exactly `text`. */
async function holdsText(page: Page, text: string): Promise<boolean> {
  const input = await findChatInput(page);
  if (!input) return false;
  return (await page.inputValue(input, { timeout: 1_000 }).catch(() => "")) === text;
}
