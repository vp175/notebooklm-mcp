/**
 * Google sign-in for the automated browser.
 *
 * The Chrome profile is the primary home of the login; `state.json` is a
 * backup of its cookies, used to restore session cookies Chrome drops on exit
 * and to sign in private per-process profiles.
 *
 * A new login always happens in a separate staging profile and replaces the
 * current one only once it has succeeded, so a cancelled or failed login can
 * never destroy a working one.
 */

import type { BrowserContext, Page } from "patchright";
import fs from "fs/promises";
import path from "path";
import {
  isProcessAlive,
  isProfileInUse,
  isProfileLocked,
  launchProfile,
} from "../browser/launch.js";
import { CONFIG, NOTEBOOKLM_AUTH_URL, isGoogleLoginUrl, isNotebookAppUrl } from "../config.js";
import { AuthRequiredError, ToolError, errorMessage } from "../errors.js";
import type { ProgressCallback } from "../types.js";
import { sleep } from "../utils/async.js";
import { log } from "../utils/logger.js";
import { humanType, randomDelay, realisticClick } from "../utils/stealth-utils.js";

/** Cookies that carry a Google or NotebookLM sign-in. */
const AUTH_COOKIE_NAMES = new Set([
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "OSID",
  "__Secure-OSID",
  "__Secure-1PSID",
  "__Secure-3PSID",
]);

const MANUAL_LOGIN_TIMEOUT_MS = 10 * 60_000;
/** How long Google may take to react to a submitted password. */
const PASSWORD_REACTION_MS = 15_000;
/** Minimum time between refreshes of the saved cookies during normal use. */
const STATE_REFRESH_INTERVAL_MS = 10 * 60_000;

type Cookie = Awaited<ReturnType<BrowserContext["cookies"]>>[number];

/** `state.json`: Playwright's storage-state format, of which only cookies are used. */
interface SavedState {
  cookies: Cookie[];
  origins: [];
}

/** A finished login that has not replaced the current one yet. */
export interface StagedLogin {
  profileDir: string;
  state: SavedState;
}

export class AuthManager {
  private readonly stateFile = path.join(CONFIG.browserStateDir, "state.json");
  private lastStateRefresh = 0;
  /** Which content of the state file this process's browser is based on. */
  private knownState: string | null = null;
  /** Google refused the saved login since it last worked. */
  private rejected = false;

  // ------------------------------------------------------------------
  // Login state
  // ------------------------------------------------------------------

  /**
   * Whether there is a saved login that should work: its cookies have not
   * expired and Google has not turned it down.
   */
  async hasSavedLogin(): Promise<boolean> {
    if (this.rejected) return false;
    return hasAuthCookies((await this.readState())?.cookies ?? []);
  }

  /** Whether `context` holds unexpired Google cookies. */
  async isSignedIn(context: BrowserContext): Promise<boolean> {
    return hasAuthCookies(await context.cookies().catch(() => []));
  }

  /** Ask NotebookLM itself, by opening its home page in a spare tab. */
  async verifyLogin(context: BrowserContext): Promise<boolean> {
    if (!(await this.isSignedIn(context))) return false;
    const page = await context.newPage();
    try {
      await page.goto("https://notebook.google.com/", {
        waitUntil: "domcontentloaded",
        timeout: CONFIG.browserTimeout,
      });
      const accepted = isNotebookAppUrl(page.url());
      if (accepted) await this.refreshSavedState(context);
      else this.rejected = true;
      return accepted;
    } catch (error) {
      log.warning(`⚠️  Could not verify the login: ${errorMessage(error)}`);
      return false;
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /**
   * Add saved cookies the context lacks. Cookies it already has are newer than
   * the backup (Google rotates them), so they are never overwritten.
   */
  async restoreCookies(context: BrowserContext): Promise<number> {
    this.knownState = await this.stateVersion();
    const saved = (await this.readState())?.cookies.filter(isUnexpired) ?? [];
    if (saved.length === 0) return 0;
    try {
      const present = new Set((await context.cookies()).map(cookieKey));
      const missing = saved.filter((c) => !present.has(cookieKey(c)));
      if (missing.length > 0) {
        await context.addCookies(missing);
        log.info(`🔑 Restored ${missing.length} saved cookies`);
      }
      return missing.length;
    } catch (error) {
      log.warning(`⚠️  Could not restore saved cookies: ${errorMessage(error)}`);
      return 0;
    }
  }

  /** Note that the login works and keep its backup current. Throttled; never throws. */
  async refreshSavedState(context: BrowserContext, force = false): Promise<void> {
    this.rejected = false;
    if (!force && Date.now() - this.lastStateRefresh < STATE_REFRESH_INTERVAL_MS) return;
    try {
      if (!force && (await this.stateVersion()) !== this.knownState) {
        // Another server process has saved a login since our browser started,
        // perhaps for another account. Ours is not newer.
        this.lastStateRefresh = Date.now();
        return;
      }
      const state = await captureState(context);
      if (!hasAuthCookies(state.cookies)) return;
      this.lastStateRefresh = Date.now();
      await this.writeState(state);
    } catch (error) {
      log.warning(`⚠️  Could not refresh the saved login: ${errorMessage(error)}`);
    }
  }

  private async readState(): Promise<SavedState | null> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.stateFile, "utf-8")) as SavedState;
      return Array.isArray(parsed.cookies) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async writeState(state: SavedState): Promise<void> {
    await fs.mkdir(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.stateFile}.tmp-${process.pid}`;
    await fs.writeFile(tmp, JSON.stringify(state), { encoding: "utf-8", mode: 0o600 });
    await fs.rename(tmp, this.stateFile);
    this.knownState = await this.stateVersion();
  }

  private async stateVersion(): Promise<string | null> {
    const stat = await fs.stat(this.stateFile).catch(() => null);
    return stat && `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  }

  // ------------------------------------------------------------------
  // Interactive login
  // ------------------------------------------------------------------

  /**
   * Open a fresh browser window and wait for the user to sign in. The current
   * login is untouched; pass the result to {@link promote} to switch to it.
   */
  async loginInStaging(options: {
    visible: boolean;
    progress: ProgressCallback;
    signal?: AbortSignal;
  }): Promise<StagedLogin> {
    const { visible, progress, signal } = options;
    const profileDir = `${CONFIG.chromeProfileDir}.login-${process.pid}-${Date.now()}`;
    let context: BrowserContext | null = null;
    try {
      signal?.throwIfAborted();
      await progress("Opening a browser window for the Google sign-in...");
      context = await launchProfile(profileDir, !visible);
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(NOTEBOOKLM_AUTH_URL, { timeout: 60_000 });
      await this.waitForManualLogin(page, progress, signal);
      await progress("Signed in. Saving the login...");
      const state = await captureState(context);
      if (!hasAuthCookies(state.cookies)) {
        throw loginFailed("NotebookLM opened, but Google set no sign-in cookies");
      }
      await context.close();
      return { profileDir, state };
    } catch (error) {
      await context?.close().catch(() => undefined);
      await this.discard({ profileDir });
      signal?.throwIfAborted();
      throw error instanceof ToolError ? error : loginFailed(errorMessage(error), error);
    }
  }

  private async waitForManualLogin(
    page: Page,
    progress: ProgressCallback,
    signal?: AbortSignal
  ): Promise<void> {
    const startedAt = Date.now();
    let reportedAt = startedAt;
    while (Date.now() - startedAt < MANUAL_LOGIN_TIMEOUT_MS) {
      if (page.isClosed()) {
        throw loginFailed("the browser window was closed before the sign-in finished");
      }
      if (isNotebookAppUrl(page.url())) {
        // Let the redirect chain finish setting its cookies.
        await sleep(2_000, signal);
        return;
      }
      if (Date.now() - reportedAt >= 10_000) {
        reportedAt = Date.now();
        const seconds = Math.round((reportedAt - startedAt) / 1000);
        await progress(`Waiting for you to sign in (${seconds}s of up to 600s)...`);
      }
      await sleep(1_000, signal);
    }
    throw loginFailed("nobody signed in within 10 minutes");
  }

  /**
   * Fail if another program has the Chrome profile open. Replacing the profile
   * under it would leave two logins mixed up. `graceMs` allows a browser that
   * was just closed to exit.
   */
  async assertProfileFree(graceMs = 0): Promise<void> {
    const deadline = Date.now() + graceMs;
    while (await isProfileLocked(CONFIG.chromeProfileDir)) {
      if (Date.now() >= deadline) {
        throw new ToolError(
          "BUSY",
          "Another program, probably a second MCP client, has this server's Chrome profile open",
          {
            retryable: true,
            nextStep: "Ask the user to close the other MCP clients using NotebookLM, then retry.",
          }
        );
      }
      await sleep(250);
    }
  }

  /**
   * Tidy up after a process that was killed while signing in: put the previous
   * profile back if its replacement never arrived, and delete the leftovers,
   * which can hold login cookies.
   */
  async recoverInterruptedLogin(): Promise<void> {
    const current = CONFIG.chromeProfileDir;
    const parent = path.dirname(current);
    const names = await fs.readdir(parent).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.startsWith(`${path.basename(current)}.`)) continue;
      const match = /\.(login|previous)-(\d+)-\d+$/.exec(name);
      if (!match || isProcessAlive(Number(match[2]))) continue;
      const leftover = path.join(parent, name);
      const hasCurrent = await fs.stat(current).then(
        () => true,
        () => false
      );
      if (match[1] === "previous" && !hasCurrent) {
        log.warning("♻️  Restoring the Chrome profile after an interrupted sign-in");
        await fs.rename(leftover, current).catch(() => undefined);
      } else {
        await fs.rm(leftover, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * Make a staged login the current one. The browser using the current profile
   * must be closed. If the swap fails, the previous login is put back.
   */
  async promote(login: StagedLogin): Promise<void> {
    const current = CONFIG.chromeProfileDir;
    const previous = `${current}.previous-${process.pid}-${Date.now()}`;
    let hadPrevious = false;
    try {
      await this.assertProfileFree(5_000);
      hadPrevious = await rename(current, previous);
      await fs.mkdir(path.dirname(current), { recursive: true });
      await fs.rename(login.profileDir, current);
      await this.writeState(login.state);
      this.lastStateRefresh = Date.now();
      this.rejected = false;
      // Written by older versions; it would belong to the previous account.
      await fs.rm(path.join(CONFIG.browserStateDir, "session.json"), { force: true });
    } catch (error) {
      if (hadPrevious) {
        await fs.rm(current, { recursive: true, force: true }).catch(() => undefined);
        await rename(previous, current).catch(() => undefined);
      }
      await this.discard(login);
      if (error instanceof ToolError) throw error;
      throw loginFailed(`the new login could not be saved: ${errorMessage(error)}`, error);
    }
    if (hadPrevious) await fs.rm(previous, { recursive: true, force: true }).catch(() => undefined);
    log.success("✅ Login saved");
  }

  /** Delete a staged login that will not be used. */
  async discard(login: Pick<StagedLogin, "profileDir">): Promise<void> {
    await fs.rm(login.profileDir, { recursive: true, force: true }).catch(() => undefined);
  }

  // ------------------------------------------------------------------
  // Automatic login (LOGIN_EMAIL / LOGIN_PASSWORD)
  // ------------------------------------------------------------------

  /** Sign in a tab Google redirected to its login page, if that can be automated. */
  async signIn(page: Page, progress: ProgressCallback, signal?: AbortSignal): Promise<void> {
    this.rejected = true;
    if (!CONFIG.autoLoginEnabled) throw new AuthRequiredError();
    await progress("Signing in to Google...");
    await this.loginWithCredentials(page, signal);
  }

  /**
   * Sign `page` in with the configured credentials. Each pass acts on whatever
   * page Google is showing, so skipped or repeated steps need no special case.
   */
  async loginWithCredentials(page: Page, signal?: AbortSignal): Promise<void> {
    const { loginEmail: email, loginPassword: password } = CONFIG;
    if (!email || !password) {
      throw loginFailed("automatic login is enabled but LOGIN_EMAIL or LOGIN_PASSWORD is not set");
    }
    log.info("🤖 Signing in with the configured credentials...");
    const deadline = Date.now() + CONFIG.autoLoginTimeoutMs;
    await page
      .goto(NOTEBOOKLM_AUTH_URL, { waitUntil: "domcontentloaded", timeout: CONFIG.browserTimeout })
      .catch((error) => log.warning(`⚠️  Slow sign-in page: ${errorMessage(error)}`));

    let emailSent = false;
    let passwordSentAt = 0;
    while (Date.now() < deadline) {
      const url = page.url();
      if (isNotebookAppUrl(url)) {
        await sleep(1_500, signal);
        await this.refreshSavedState(page.context(), true);
        log.success("✅ Automatic login succeeded");
        return;
      }
      // `/challenge/pwd` is the ordinary password page; every other challenge
      // (2-step verification, CAPTCHA, phone prompt) needs a person.
      if (/\/challenge\/(?!pwd)/.test(url)) {
        throw loginFailed("Google asks for extra verification, which only the user can complete");
      }

      const passwordField = await firstVisible(page, [
        "input[name='Passwd']",
        "input[type='password']",
      ]);
      if (passwordField && passwordSentAt === 0) {
        await fillAndSubmit(page, passwordField, password, "#passwordNext");
        passwordSentAt = Date.now();
      } else if (passwordField && Date.now() - passwordSentAt > PASSWORD_REACTION_MS) {
        throw loginFailed("Google did not accept the configured password");
      } else if (!passwordField && !emailSent) {
        const emailField = await firstVisible(page, [
          "input#identifierId",
          "input[name='identifier']",
          "input[type='email']",
        ]);
        if (emailField) {
          await fillAndSubmit(page, emailField, email, "#identifierNext");
          emailSent = true;
        } else {
          await chooseAccount(page, email);
        }
      }
      await sleep(500, signal);
    }
    throw loginFailed(
      `the sign-in did not finish within ${Math.round(CONFIG.autoLoginTimeoutMs / 1000)}s ` +
        `(stopped at ${isGoogleLoginUrl(page.url()) ? "Google's sign-in page" : "an unexpected page"})`
    );
  }
}

// --------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------

function loginFailed(reason: string, cause?: unknown): ToolError {
  const inUse = cause !== undefined && isProfileInUse(cause);
  return new ToolError("AUTH_FAILED", `Sign-in failed: ${reason}`, {
    cause,
    retryable: true,
    nextStep: inUse
      ? "Close other programs using this Chrome profile, then call `setup_auth` again."
      : "Tell the user why it failed, then call `setup_auth` when they are ready to try again. " +
        "Any previous login is still in place.",
  });
}

async function captureState(context: BrowserContext): Promise<SavedState> {
  return { cookies: await context.cookies(), origins: [] };
}

function isUnexpired(cookie: Pick<Cookie, "expires">): boolean {
  // -1 (or absent) marks a session cookie.
  return (cookie.expires ?? -1) === -1 || cookie.expires > Date.now() / 1000;
}

function hasAuthCookies(cookies: readonly Cookie[]): boolean {
  return cookies.some(
    (c) =>
      AUTH_COOKIE_NAMES.has(c.name) && /(^|\.)google\.com$/.test(c.domain ?? "") && isUnexpired(c)
  );
}

function cookieKey(c: Pick<Cookie, "name" | "domain" | "path">): string {
  return `${c.name}\n${c.domain}\n${c.path}`;
}

/** Rename, reporting `false` when there is nothing at `from`. */
async function rename(from: string, to: string): Promise<boolean> {
  try {
    await fs.rename(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw loginFailed(
      `the current Chrome profile is locked, probably by another running program ` +
        `(${errorMessage(error)})`,
      error
    );
  }
}

async function firstVisible(page: Page, selectors: readonly string[]): Promise<string | null> {
  for (const selector of selectors) {
    const visible = await page
      .locator(selector)
      .first()
      .isVisible()
      .catch(() => false);
    if (visible) return selector;
  }
  return null;
}

async function fillAndSubmit(
  page: Page,
  field: string,
  value: string,
  nextButton: string
): Promise<void> {
  await humanType(page, field, value);
  await randomDelay(300, 900);
  const next = await firstVisible(page, [
    nextButton,
    "button:has-text('Next')",
    "button:has-text('Weiter')",
  ]);
  if (next) await realisticClick(page, next);
  else await page.press(field, "Enter");
  await randomDelay(800, 1_500);
}

/** Pick `email` in Google's account chooser, or go on to "another account". */
async function chooseAccount(page: Page, email: string): Promise<void> {
  const accounts = page.locator("div[data-identifier], li[data-identifier]");
  const count = await accounts.count().catch(() => 0);
  if (count === 0) return;
  for (let i = 0; i < count; i++) {
    const account = accounts.nth(i);
    const identifier = await account.getAttribute("data-identifier").catch(() => null);
    if (identifier?.toLowerCase() === email.toLowerCase()) {
      await account.click().catch(() => undefined);
      return;
    }
  }
  const other = await firstVisible(page, [
    'text="Use another account"',
    'text="Weiteres Konto hinzufügen"',
    'text="Anderes Konto verwenden"',
  ]);
  if (other) await realisticClick(page, other);
}
