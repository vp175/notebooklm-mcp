/**
 * Keeps track of the live sessions and decides which one a call runs on.
 *
 * Every tool that touches the browser goes through {@link withSession},
 * {@link withBrowser} or {@link exclusive}. They register the call before any
 * browser work starts, so nothing in use is ever evicted, expired, or closed
 * by a browser restart.
 */

import type { BrowserContext } from "patchright";
import { randomBytes } from "crypto";
import type { AuthManager } from "../auth/auth-manager.js";
import { CONFIG } from "../config.js";
import { ToolError } from "../errors.js";
import { extractNotebookId, parseNotebookUrl } from "../library/notebook-library.js";
import type { SessionInfo } from "../types.js";
import { Mutex } from "../utils/async.js";
import { log } from "../utils/logger.js";
import { BrowserSession, normalizeQuestion } from "./browser-session.js";
import { SharedContextManager } from "./shared-context-manager.js";

export interface SessionTarget {
  /** Continue this session, or create one under this id. */
  sessionId?: string;
  /** Required unless `sessionId` names a live session. */
  notebookUrl?: string;
  /** Window mode; `undefined` keeps whatever is running. */
  visible?: boolean;
  /**
   * Without a `sessionId`, borrow an idle session already open on the notebook
   * instead of opening another tab. For calls that do not touch the chat.
   */
  reuseIdle?: boolean;
  /**
   * Without a `sessionId`, return to the session still waiting for the answer
   * to this question. A client that gave up on the first question of a
   * conversation never learned the session's id.
   */
  resumeQuestion?: string;
}

/** How many closed sessions' notebooks are remembered. */
const MAX_REMEMBERED = 200;

export class SessionManager {
  private readonly sessions = new Map<string, BrowserSession>();
  /** Notebooks of closed sessions, so a late follow-up does not land elsewhere. */
  private readonly formerNotebooks = new Map<string, string>();
  /** How many calls are using each session. */
  private readonly holds = new Map<string, number>();
  /** Calls using the browser without a session. */
  private browserHolds = 0;
  /** What currently has the browser to itself, if anything. */
  private exclusiveOwner: string | null = null;
  /** Serialises opening, choosing and closing sessions. */
  private readonly structure = new Mutex();
  private readonly browser: SharedContextManager;
  private readonly sweeper: NodeJS.Timeout;
  private lastUse = Date.now();

  constructor(private readonly authManager: AuthManager) {
    this.browser = new SharedContextManager(authManager);
    const everySeconds = Math.max(15, Math.min(CONFIG.sessionTimeout / 2, 300));
    this.sweeper = setInterval(() => {
      this.sweep().catch((error) => log.warning(`⚠️  Idle cleanup failed: ${error}`));
    }, everySeconds * 1000);
    this.sweeper.unref();
  }

  // ------------------------------------------------------------------
  // Running work
  // ------------------------------------------------------------------

  /** Run `work` on the session `target` describes, creating it when needed. */
  async withSession<T>(
    target: SessionTarget,
    work: (session: BrowserSession) => Promise<T>
  ): Promise<T> {
    const session = await this.structure.run(async () => {
      this.assertNotExclusive();
      await this.applyVisibility(target.visible);
      const chosen = await this.chooseSession(target);
      this.holds.set(chosen.sessionId, this.holdsOn(chosen.sessionId) + 1);
      return chosen;
    });
    try {
      return await work(session);
    } finally {
      const left = this.holdsOn(session.sessionId) - 1;
      if (left > 0) this.holds.set(session.sessionId, left);
      else this.holds.delete(session.sessionId);
      this.lastUse = Date.now();
      // Never opened: there is nothing to come back to.
      if (left <= 0 && !session.opened) await this.remove(session);
    }
  }

  /** Run `work` with the signed-in browser, for calls not tied to a notebook. */
  async withBrowser<T>(work: (context: BrowserContext) => Promise<T>): Promise<T> {
    await this.structure.run(async () => {
      this.assertNotExclusive();
      this.browserHolds++;
    });
    try {
      return await work(await this.browser.getOrCreateContext());
    } finally {
      this.browserHolds--;
      this.lastUse = Date.now();
    }
  }

  /**
   * Run `work` while no other call uses the browser, for operations that
   * replace or delete the Chrome profile. Refuses when something is running.
   * `work` receives a function that closes every session and the browser.
   */
  async exclusive<T>(
    label: string,
    work: (closeAll: () => Promise<void>) => Promise<T>
  ): Promise<T> {
    await this.structure.run(async () => {
      this.assertNotExclusive();
      this.assertIdle(`run ${label}`);
      this.exclusiveOwner = label;
    });
    try {
      return await work(() => this.closeEverything());
    } finally {
      this.exclusiveOwner = null;
    }
  }

  private assertNotExclusive(): void {
    if (!this.exclusiveOwner) return;
    throw new ToolError("BUSY", `\`${this.exclusiveOwner}\` is in progress`, {
      retryable: true,
      nextStep: `Wait for \`${this.exclusiveOwner}\` to finish, then retry.`,
    });
  }

  private assertIdle(purpose: string): void {
    const active = this.holds.size + this.browserHolds;
    if (active === 0) return;
    const ids = [...this.holds.keys()];
    throw new ToolError("BUSY", `Cannot ${purpose} while ${active} operation(s) are running`, {
      retryable: true,
      nextStep: ids.length
        ? `Wait for them to finish, or stop them with \`close_session\` (${ids.join(", ")}).`
        : "Wait for them to finish, then retry.",
    });
  }

  /** Switching between a visible and a hidden browser restarts it. */
  private async applyVisibility(visible: boolean | undefined): Promise<void> {
    if (this.browser.needsRestartFor(visible)) {
      const mode = visible ? "visible" : "hidden";
      this.assertIdle(`switch to a ${mode} browser`);
      const waiting = [...this.sessions.values()].find((s) => s.pendingQuestion !== null);
      if (waiting) {
        throw new ToolError(
          "BUSY",
          `Switching to a ${mode} browser would lose the pending answer in session ${waiting.sessionId}`,
          {
            retryable: true,
            nextStep:
              "Collect it first by repeating its question without `show_browser`, or drop it with " +
              "`reset_session`.",
            data: { session_id: waiting.sessionId, pending_question: waiting.pendingQuestion },
          }
        );
      }
      await this.closeEverything();
    }
    // Launch now, while the preference is known. Sessions take what is running.
    if (visible !== undefined) await this.browser.getOrCreateContext(visible);
  }

  private async chooseSession(target: SessionTarget): Promise<BrowserSession> {
    const existing = target.sessionId ? this.sessions.get(target.sessionId) : undefined;
    const requested = target.notebookUrl ?? existing?.notebookUrl;
    if (!requested) {
      throw new ToolError("INVALID_ARGUMENT", "No notebook to work on", {
        nextStep:
          "Pass `notebook_id` or `notebook_url`, or make one the default with `select_notebook`. " +
          "`discover_notebooks` finds the notebooks in the user's account.",
      });
    }
    // Hard allowlist: this browser is signed in to the user's Google account
    // and must never be pointed at an arbitrary site.
    const notebook = parseNotebookUrl(requested);
    if (!notebook) {
      throw new ToolError("INVALID_ARGUMENT", `Not a NotebookLM notebook URL: "${requested}"`, {
        nextStep: "Use the form https://notebook.google.com/notebook/<uuid>.",
      });
    }

    if (existing) {
      if (extractNotebookId(existing.notebookUrl) === notebook.notebookId) return existing;
      if (this.holdsOn(existing.sessionId) > 0) {
        throw new ToolError("BUSY", `Session ${existing.sessionId} is busy on another notebook`, {
          retryable: true,
          nextStep: "Omit `session_id` to work on this notebook in a new session.",
        });
      }
      await this.remove(existing);
    } else if (!target.sessionId && target.resumeQuestion !== undefined) {
      const question = normalizeQuestion(target.resumeQuestion);
      const waiting = [...this.sessions.values()].find(
        (s) =>
          s.pendingQuestion === question &&
          extractNotebookId(s.notebookUrl) === notebook.notebookId &&
          this.holdsOn(s.sessionId) === 0
      );
      if (waiting) return waiting;
    } else if (!target.sessionId && target.reuseIdle) {
      const idle = [...this.sessions.values()]
        .filter((s) => extractNotebookId(s.notebookUrl) === notebook.notebookId)
        .filter((s) => this.holdsOn(s.sessionId) === 0)
        .sort((a, b) => b.lastActivity - a.lastActivity)[0];
      if (idle) return idle;
    }

    if (this.sessions.size >= CONFIG.maxSessions) await this.evictOne();
    const session = new BrowserSession(
      target.sessionId ?? randomBytes(4).toString("hex"),
      notebook.url,
      this.browser,
      this.authManager
    );
    // Registered before its tab opens, so concurrent calls see it and the
    // session limit holds.
    this.sessions.set(session.sessionId, session);
    log.info(`🆕 Session ${session.sessionId} (${this.sessions.size}/${CONFIG.maxSessions})`);
    return session;
  }

  private async evictOne(): Promise<void> {
    const oldest = [...this.sessions.values()]
      .filter((s) => this.holdsOn(s.sessionId) === 0)
      .sort(
        (a, b) =>
          // Those with an answer to collect go last.
          Number(a.pendingQuestion !== null) - Number(b.pendingQuestion !== null) ||
          a.lastActivity - b.lastActivity
      )[0];
    if (!oldest) {
      throw new ToolError("BUSY", `All ${CONFIG.maxSessions} sessions are in use`, {
        retryable: true,
        nextStep: "Wait for one to finish, or close one with `close_session`.",
      });
    }
    log.warning(`🗑️  Session limit reached; closing least recently used ${oldest.sessionId}`);
    await this.remove(oldest);
  }

  private holdsOn(sessionId: string): number {
    return this.holds.get(sessionId) ?? 0;
  }

  // ------------------------------------------------------------------
  // Closing
  // ------------------------------------------------------------------

  private async remove(session: BrowserSession): Promise<void> {
    if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId);
    this.formerNotebooks.set(session.sessionId, session.notebookUrl);
    for (const id of this.formerNotebooks.keys()) {
      if (this.formerNotebooks.size <= MAX_REMEMBERED) break;
      this.formerNotebooks.delete(id);
    }
    await session.close();
  }

  /** Close one session, stopping whatever runs on it. */
  async closeSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    await this.remove(session);
    return true;
  }

  async closeSessionsForNotebook(url: string): Promise<number> {
    const id = extractNotebookId(url);
    const matching = [...this.sessions.values()].filter(
      (s) => extractNotebookId(s.notebookUrl) === id
    );
    await Promise.all(matching.map((s) => this.remove(s)));
    return matching.length;
  }

  private async closeEverything(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => this.remove(s)));
    await this.browser.closeContext();
  }

  /** Stop everything, for server shutdown. */
  async shutdown(): Promise<void> {
    clearInterval(this.sweeper);
    await this.closeEverything();
  }

  /**
   * Close sessions nobody has used for the timeout, and then the browser
   * itself, which frees its memory and lets other programs use the profile.
   */
  async sweep(): Promise<void> {
    await this.structure.run(async () => {
      if (this.exclusiveOwner) return;
      const cutoff = Date.now() - CONFIG.sessionTimeout * 1000;
      for (const session of [...this.sessions.values()]) {
        if (this.holdsOn(session.sessionId) === 0 && session.lastActivity < cutoff) {
          log.info(`🧹 Session ${session.sessionId} timed out`);
          await this.remove(session);
        }
      }
      const idle = this.sessions.size === 0 && this.browserHolds === 0 && this.lastUse < cutoff;
      if (idle && this.browser.isOpen) await this.browser.closeContext();
    });
  }

  // ------------------------------------------------------------------
  // Queries
  // ------------------------------------------------------------------

  /** The notebook a session works on, or worked on before it was closed. */
  notebookOf(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.notebookUrl ?? this.formerNotebooks.get(sessionId) ?? null;
  }

  /** Whether a browser of ours is running on the base Chrome profile. */
  get usesBaseProfile(): boolean {
    return this.browser.usesBaseProfile;
  }

  getSession(sessionId: string): BrowserSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  getAllSessionsInfo(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => s.getInfo());
  }

  getStats(): {
    active_sessions: number;
    max_sessions: number;
    session_timeout: number;
    oldest_session_seconds: number;
    total_messages: number;
  } {
    const infos = this.getAllSessionsInfo();
    return {
      active_sessions: infos.length,
      max_sessions: CONFIG.maxSessions,
      session_timeout: CONFIG.sessionTimeout,
      oldest_session_seconds: Math.max(0, ...infos.map((i) => i.age_seconds)),
      total_messages: infos.reduce((sum, i) => sum + i.message_count, 0),
    };
  }
}
