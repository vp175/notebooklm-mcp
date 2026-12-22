/**
 * The one place a Chrome profile is launched, for both normal use and login,
 * so the two always present the same browser to Google.
 */

import type { BrowserContext } from "patchright";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { chromium } from "patchright";
import { CONFIG } from "../config.js";
import { log } from "../utils/logger.js";
import { getPreferredChannel, isChannelFailure, withChannel } from "./chromium-fallback.js";

/** Launch `userDataDir`, falling back from system Chrome to bundled Chromium. */
export async function launchProfile(
  userDataDir: string,
  headless: boolean
): Promise<BrowserContext> {
  const options = {
    headless,
    viewport: CONFIG.viewport,
    locale: "en-US",
    ...(CONFIG.timezoneId ? { timezoneId: CONFIG.timezoneId } : {}),
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  };
  const preferred = getPreferredChannel();
  log.info(`🚀 Launching browser (${headless ? "headless" : "visible"}) on ${userDataDir}`);
  try {
    return await chromium.launchPersistentContext(userDataDir, withChannel(options, preferred));
  } catch (error) {
    if (preferred !== "chrome" || isProfileInUse(error) || !isChannelFailure(error)) throw error;
    log.warning(
      "⚠️  System Chrome failed to launch — using bundled Chromium (set BROWSER_CHANNEL=chromium to skip this retry)"
    );
    return await chromium.launchPersistentContext(userDataDir, withChannel(options, "chromium"));
  }
}

/** True when a launch failed because another browser already has the profile open. */
export function isProfileInUse(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ProcessSingleton|SingletonLock|profile is already in use/i.test(message);
}

export function isProcessAlive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Whether a running Chrome has `userDataDir` open. On Linux and macOS its lock
 * is a link named after host and process, and does not stop the directory from
 * being renamed. On Windows open files do that, so nothing is detected here.
 */
export async function isProfileLocked(userDataDir: string): Promise<boolean> {
  const link = await fs.readlink(path.join(userDataDir, "SingletonLock")).catch(() => null);
  const match = link && /^(.*)-(\d+)$/.exec(link);
  if (!match) return false;
  // A lock from another machine (shared home directory) cannot be checked.
  return match[1] !== os.hostname() || isProcessAlive(Number(match[2]));
}
