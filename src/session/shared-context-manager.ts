/**
 * Owns the ONE persistent browser context every session shares.
 *
 * Google fingerprints browsers, so all sessions are tabs of a single Chrome
 * profile that persists across restarts. Launching and closing are serialised:
 * concurrent callers share one launch instead of racing for the profile lock.
 */

import type { BrowserContext } from "patchright";
import fs from "fs";
import path from "path";
import type { AuthManager } from "../auth/auth-manager.js";
import { isProcessAlive, isProfileInUse, launchProfile } from "../browser/launch.js";
import { CONFIG } from "../config.js";
import { Mutex } from "../utils/async.js";
import { log } from "../utils/logger.js";

interface LiveContext {
  context: BrowserContext;
  headless: boolean;
  /** Set when this process runs on a private copy instead of the base profile. */
  isolatedDir: string | null;
}

export class SharedContextManager {
  private live: LiveContext | null = null;
  private readonly lock = new Mutex();

  constructor(private readonly authManager: AuthManager) {
    if (CONFIG.cleanupInstancesOnStartup) void this.pruneIsolatedProfiles();
  }

  /** True while a browser is running. */
  get isOpen(): boolean {
    return this.live !== null;
  }

  /** True while the running browser is on the base profile, not a private copy. */
  get usesBaseProfile(): boolean {
    return this.live !== null && this.live.isolatedDir === null;
  }

  /**
   * Whether honouring `visible` means restarting the browser. `undefined`
   * expresses no preference, so it never does.
   */
  needsRestartFor(visible: boolean | undefined): boolean {
    return visible !== undefined && this.live !== null && this.live.headless === visible;
  }

  /**
   * The running context, launched on first use. `visible` picks the window
   * mode; omitted, a running browser is used as it is and a new one follows
   * the configured default.
   */
  async getOrCreateContext(visible?: boolean): Promise<BrowserContext> {
    return this.lock.run(async () => {
      if (this.live && this.needsRestartFor(visible)) await this.closeLive();
      if (this.live && !(await isUsable(this.live.context))) this.live = null;
      this.live ??= await this.launch(visible === undefined ? CONFIG.headless : !visible);
      return this.live.context;
    });
  }

  /** Close the browser (all tabs). Chrome saves the profile as it exits. */
  async closeContext(): Promise<void> {
    await this.lock.run(async () => {
      await this.closeLive();
      if (CONFIG.cleanupInstancesOnShutdown) await this.pruneIsolatedProfiles();
    });
  }

  private async closeLive(): Promise<void> {
    const live = this.live;
    if (!live) return;
    this.live = null;
    try {
      await live.context.close();
      log.success("✅ Browser closed");
    } catch (error) {
      log.warning(`⚠️  Error closing browser: ${error}`);
    }
    if (live.isolatedDir && CONFIG.cleanupInstancesOnShutdown) {
      await removeDir(live.isolatedDir);
    }
  }

  private async launch(headless: boolean): Promise<LiveContext> {
    await this.authManager.recoverInterruptedLogin();
    const { context, isolatedDir } = await this.openProfile(headless);
    const live: LiveContext = { context, headless, isolatedDir };
    context.on("close", () => {
      // Only forget the context that actually closed, never its replacement.
      if (this.live === live) {
        log.warning("🛑 The browser was closed from outside; it restarts on the next call");
        this.live = null;
      }
    });
    await this.authManager.restoreCookies(context);
    return live;
  }

  private async openProfile(
    headless: boolean
  ): Promise<{ context: BrowserContext; isolatedDir: string | null }> {
    if (CONFIG.profileStrategy !== "isolated") {
      try {
        return {
          context: await launchProfile(CONFIG.chromeProfileDir, headless),
          isolatedDir: null,
        };
      } catch (error) {
        if (CONFIG.profileStrategy === "single" || !isProfileInUse(error)) throw error;
        log.warning("⚠️  Chrome profile in use by another process — using a private one");
      }
    }
    const isolatedDir = await this.prepareIsolatedProfile();
    try {
      return { context: await launchProfile(isolatedDir, headless), isolatedDir };
    } catch (error) {
      await removeDir(isolatedDir);
      throw error;
    }
  }

  private async prepareIsolatedProfile(): Promise<string> {
    const dir = path.join(CONFIG.chromeInstancesDir, `instance-${process.pid}-${Date.now()}`);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    if (CONFIG.cloneProfileOnIsolated && fs.existsSync(CONFIG.chromeProfileDir)) {
      log.info("🧬 Cloning the base Chrome profile (may take a moment)...");
      try {
        await fs.promises.cp(CONFIG.chromeProfileDir, dir, {
          recursive: true,
          filter: (src) => !/^Singleton|\.(lock|tmp)$/i.test(path.basename(src)),
        });
      } catch (error) {
        log.warning(`⚠️  Profile clone incomplete, continuing: ${error}`);
      }
    }
    return dir;
  }

  /** Drop private profiles that are old or surplus and that no process is using. */
  private async pruneIsolatedProfiles(): Promise<void> {
    const root = CONFIG.chromeInstancesDir;
    const names = await fs.promises.readdir(root).catch(() => [] as string[]);
    const idle: Array<{ dir: string; mtimeMs: number }> = [];
    for (const name of names) {
      if (ownerIsAlive(name)) continue;
      const dir = path.join(root, name);
      const stat = await fs.promises.stat(dir).catch(() => null);
      if (stat?.isDirectory()) idle.push({ dir, mtimeMs: stat.mtimeMs });
    }
    idle.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const ttlMs = CONFIG.instanceProfileTtlHours * 3_600_000;
    const keep = Math.max(0, CONFIG.instanceProfileMaxCount);
    for (const [i, { dir, mtimeMs }] of idle.entries()) {
      const expired = ttlMs > 0 && Date.now() - mtimeMs > ttlMs;
      if (expired || i >= keep) await removeDir(dir);
    }
  }
}

async function isUsable(context: BrowserContext): Promise<boolean> {
  try {
    await context.cookies();
    return true;
  } catch {
    return false;
  }
}

/** Private profiles are named `instance-<pid>-<timestamp>` after their owner. */
function ownerIsAlive(name: string): boolean {
  return isProcessAlive(Number(/^instance-(\d+)-/.exec(name)?.[1]));
}

async function removeDir(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (error) {
    log.warning(`⚠️  Could not remove ${dir}: ${error}`);
  }
}
