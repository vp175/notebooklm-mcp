/**
 * Configuration for NotebookLM MCP Server
 *
 * Config Priority (highest to lowest):
 * 1. Tool Parameters (per call)
 * 2. Environment Variables
 * 3. Hardcoded Defaults (works out of the box!)
 *
 * No config.json file needed - all settings via ENV or tool parameters!
 */

import { AsyncLocalStorage } from "async_hooks";
import envPaths from "env-paths";
import fs from "fs";
import path from "path";

// Cross-platform data paths (unified without -nodejs suffix)
// Linux: ~/.local/share/notebooklm-mcp/
// macOS: ~/Library/Application Support/notebooklm-mcp/
// Windows: %APPDATA%\notebooklm-mcp\
// IMPORTANT: Pass empty string suffix to disable envPaths' default '-nodejs' suffix!
const paths = envPaths("notebooklm-mcp", { suffix: "" });

/**
 * Google NotebookLM Auth URL (used by setup_auth)
 * This is the base Google login URL that redirects to NotebookLM.
 *
 * Google renamed the product to "Gemini Notebook" and moved the app to
 * notebook.google.com (confirmed live 2026-08-23 — the old domain still
 * 302s to the new one, but continue= points straight at the live domain
 * to avoid depending on that redirect staying in place).
 */
export const NOTEBOOKLM_AUTH_URL =
  "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fnotebook.google.com%2F&flowName=GlifWebSignIn&flowEntry=ServiceLogin";

/**
 * Both domains the app is reachable at. notebooklm.google.com (legacy,
 * still redirects) and notebook.google.com (current, post-rename). Treat
 * a URL as "on the app" if it starts with either — never match on just
 * one, since the redirect target has already changed once.
 */
export const NOTEBOOK_APP_DOMAINS = [
  "https://notebook.google.com/",
  "https://notebooklm.google.com/",
] as const;

/** Google's sign-in host: a notebook page that lands here is signed out. */
export function isGoogleLoginUrl(url: string): boolean {
  return url.startsWith("https://accounts.google.com/");
}

export function isNotebookAppUrl(url: string): boolean {
  return NOTEBOOK_APP_DOMAINS.some((domain) => url.startsWith(domain));
}

export interface Config {
  // NotebookLM - optional, used for legacy default notebook
  notebookUrl: string;

  // Browser Settings
  headless: boolean;
  browserTimeout: number;
  /**
   * Hard ceiling on the wait for a NotebookLM answer (issue #14 + #27).
   * Long-form queries on notebooks with many sources legitimately exceed
   * 2 min. Set with the `ANSWER_TIMEOUT_MS` env var ONLY — a caller's
   * `browser_options.timeout_ms` maps to `browserTimeout` (the per-action
   * Playwright timeout) and has never affected this value.
   */
  answerTimeoutMs: number;
  viewport: { width: number; height: number };

  // Session Management
  maxSessions: number;
  sessionTimeout: number; // in seconds

  // Authentication
  autoLoginEnabled: boolean;
  loginEmail: string;
  loginPassword: string;
  autoLoginTimeoutMs: number;

  // Stealth Settings
  stealthEnabled: boolean;
  stealthRandomDelays: boolean;
  stealthHumanTyping: boolean;
  stealthMouseMovements: boolean;
  typingWpmMin: number;
  typingWpmMax: number;
  minDelayMs: number;
  maxDelayMs: number;
  /**
   * Ceiling on time spent typing one text keystroke by keystroke; whatever is
   * left is pasted in one go, as a person would with a long prompt.
   */
  typingMaxMs: number;

  // Browser locale. An empty timezone means "use this machine's".
  timezoneId: string;

  // Paths
  configDir: string;
  dataDir: string;
  browserStateDir: string;
  chromeProfileDir: string;
  chromeInstancesDir: string;

  // Library Configuration (optional, for default notebook metadata)
  notebookDescription: string;
  notebookTopics: string[];
  notebookContentTypes: string[];
  notebookUseCases: string[];

  // Multi-instance profile strategy
  profileStrategy: "auto" | "single" | "isolated";
  cloneProfileOnIsolated: boolean;
  cleanupInstancesOnStartup: boolean;
  cleanupInstancesOnShutdown: boolean;
  instanceProfileTtlHours: number;
  instanceProfileMaxCount: number;
}

/**
 * Default Configuration (works out of the box!)
 */
const DEFAULTS: Config = {
  // NotebookLM
  notebookUrl: "",

  // Browser Settings
  headless: true,
  browserTimeout: 30000,
  answerTimeoutMs: 600000, // 10 minutes — was hardcoded 120 s (issue #14)
  // CRITICAL: NotebookLM switches to a tab-based mobile layout below
  // ~1280px. The Studio panel is then offscreen on a non-active tab and
  // selectors that rely on `isVisible()` falsely report "not started".
  // Use a desktop-class viewport so the three-pane layout always renders.
  viewport: { width: 1920, height: 1080 },

  // Session Management
  maxSessions: 10,
  sessionTimeout: 900, // 15 minutes

  // Authentication
  autoLoginEnabled: false,
  loginEmail: "",
  loginPassword: "",
  autoLoginTimeoutMs: 120000, // 2 minutes

  // Stealth Settings
  stealthEnabled: true,
  stealthRandomDelays: true,
  stealthHumanTyping: true,
  stealthMouseMovements: true,
  typingWpmMin: 160,
  typingWpmMax: 240,
  minDelayMs: 100,
  maxDelayMs: 400,
  typingMaxMs: 4000,
  timezoneId: "",

  // Paths (cross-platform via env-paths)
  configDir: paths.config,
  dataDir: paths.data,
  browserStateDir: path.join(paths.data, "browser_state"),
  chromeProfileDir: path.join(paths.data, "chrome_profile"),
  chromeInstancesDir: path.join(paths.data, "chrome_profile_instances"),

  // Library Configuration
  notebookDescription: "General knowledge base",
  notebookTopics: ["General topics"],
  notebookContentTypes: ["documentation", "examples"],
  notebookUseCases: ["General research"],

  // Multi-instance strategy
  profileStrategy: "auto",
  cloneProfileOnIsolated: false,
  cleanupInstancesOnStartup: true,
  cleanupInstancesOnShutdown: true,
  instanceProfileTtlHours: 72,
  instanceProfileMaxCount: 20,
};

/**
 * Parse boolean from string (for env vars)
 */
function parseBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  const lower = value.toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  return defaultValue;
}

/**
 * Parse integer from string (for env vars)
 */
function parseInteger(value: string | undefined, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? defaultValue : parsed;
}

/**
 * Parse comma-separated array (for env vars)
 */
function parseArray(value: string | undefined, defaultValue: string[]): string[] {
  if (!value) return defaultValue;
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Parse the multi-instance profile strategy from env, falling back to the
 * default when the value is missing or unrecognised.
 */
function parseProfileStrategy(
  value: string | undefined,
  fallback: Config["profileStrategy"]
): Config["profileStrategy"] {
  if (value === "auto" || value === "single" || value === "isolated") return value;
  return fallback;
}

/**
 * Apply environment variable overrides (legacy support)
 */
function applyEnvOverrides(config: Config): Config {
  return {
    ...config,
    // Override with env vars if present
    notebookUrl: process.env.NOTEBOOK_URL || config.notebookUrl,
    headless: parseBoolean(process.env.HEADLESS, config.headless),
    browserTimeout: parseInteger(process.env.BROWSER_TIMEOUT, config.browserTimeout),
    answerTimeoutMs: parseInteger(process.env.ANSWER_TIMEOUT_MS, config.answerTimeoutMs),
    maxSessions: parseInteger(process.env.MAX_SESSIONS, config.maxSessions),
    sessionTimeout: parseInteger(process.env.SESSION_TIMEOUT, config.sessionTimeout),
    autoLoginEnabled: parseBoolean(process.env.AUTO_LOGIN_ENABLED, config.autoLoginEnabled),
    loginEmail: process.env.LOGIN_EMAIL || config.loginEmail,
    loginPassword: process.env.LOGIN_PASSWORD || config.loginPassword,
    autoLoginTimeoutMs: parseInteger(process.env.AUTO_LOGIN_TIMEOUT_MS, config.autoLoginTimeoutMs),
    stealthEnabled: parseBoolean(process.env.STEALTH_ENABLED, config.stealthEnabled),
    stealthRandomDelays: parseBoolean(
      process.env.STEALTH_RANDOM_DELAYS,
      config.stealthRandomDelays
    ),
    stealthHumanTyping: parseBoolean(process.env.STEALTH_HUMAN_TYPING, config.stealthHumanTyping),
    stealthMouseMovements: parseBoolean(
      process.env.STEALTH_MOUSE_MOVEMENTS,
      config.stealthMouseMovements
    ),
    typingWpmMin: parseInteger(process.env.TYPING_WPM_MIN, config.typingWpmMin),
    typingWpmMax: parseInteger(process.env.TYPING_WPM_MAX, config.typingWpmMax),
    minDelayMs: parseInteger(process.env.MIN_DELAY_MS, config.minDelayMs),
    maxDelayMs: parseInteger(process.env.MAX_DELAY_MS, config.maxDelayMs),
    typingMaxMs: parseInteger(process.env.TYPING_MAX_MS, config.typingMaxMs),
    timezoneId: process.env.BROWSER_TIMEZONE || config.timezoneId,
    notebookDescription: process.env.NOTEBOOK_DESCRIPTION || config.notebookDescription,
    notebookTopics: parseArray(process.env.NOTEBOOK_TOPICS, config.notebookTopics),
    notebookContentTypes: parseArray(
      process.env.NOTEBOOK_CONTENT_TYPES,
      config.notebookContentTypes
    ),
    notebookUseCases: parseArray(process.env.NOTEBOOK_USE_CASES, config.notebookUseCases),
    profileStrategy: parseProfileStrategy(
      process.env.NOTEBOOK_PROFILE_STRATEGY,
      config.profileStrategy
    ),
    cloneProfileOnIsolated: parseBoolean(
      process.env.NOTEBOOK_CLONE_PROFILE,
      config.cloneProfileOnIsolated
    ),
    cleanupInstancesOnStartup: parseBoolean(
      process.env.NOTEBOOK_CLEANUP_ON_STARTUP,
      config.cleanupInstancesOnStartup
    ),
    cleanupInstancesOnShutdown: parseBoolean(
      process.env.NOTEBOOK_CLEANUP_ON_SHUTDOWN,
      config.cleanupInstancesOnShutdown
    ),
    instanceProfileTtlHours: parseInteger(
      process.env.NOTEBOOK_INSTANCE_TTL_HOURS,
      config.instanceProfileTtlHours
    ),
    instanceProfileMaxCount: parseInteger(
      process.env.NOTEBOOK_INSTANCE_MAX_COUNT,
      config.instanceProfileMaxCount
    ),
  };
}

/**
 * Build final configuration
 * Priority: Defaults → Environment Variables → Tool Parameters (at runtime)
 * No config.json files - everything via ENV or tool parameters!
 */
function buildConfig(): Config {
  return applyEnvOverrides(DEFAULTS);
}

/** Overrides belonging to the tool call currently executing. */
const callOverrides = new AsyncLocalStorage<Partial<Config>>();

/**
 * Global configuration.
 *
 * Reads resolve against the current call's overrides first (see
 * {@link withConfigOverrides}) and the process-wide values second, so the
 * browser layer can keep reading `CONFIG.x` while concurrent calls with
 * different `browser_options` stay isolated from each other.
 */
export const CONFIG: Config = new Proxy(buildConfig(), {
  get(target, key, receiver) {
    const overrides = callOverrides.getStore();
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) {
      return overrides[key as keyof Config];
    }
    return Reflect.get(target, key, receiver);
  },
});

/** Run `fn` with `overrides` visible through {@link CONFIG}, for this call only. */
export function withConfigOverrides<T>(overrides: Partial<Config>, fn: () => T): T {
  return Object.keys(overrides).length === 0 ? fn() : callOverrides.run(overrides, fn);
}

/**
 * Ensure all required directories exist
 * NOTE: We do NOT create configDir - it's not needed!
 */
export function ensureDirectories(): void {
  const dirs = [
    CONFIG.dataDir,
    CONFIG.browserStateDir,
    CONFIG.chromeProfileDir,
    CONFIG.chromeInstancesDir,
  ];

  for (const dir of dirs) {
    // Owner-only: these hold live Google session cookies.
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

/**
 * Browser options that can be passed via tool parameters
 */
export interface BrowserOptions {
  show?: boolean;
  headless?: boolean;
  timeout_ms?: number;
  stealth?: {
    enabled?: boolean;
    random_delays?: boolean;
    human_typing?: boolean;
    mouse_movements?: boolean;
    typing_wpm_min?: number;
    typing_wpm_max?: number;
    delay_min_ms?: number;
    delay_max_ms?: number;
  };
  viewport?: {
    width?: number;
    height?: number;
  };
}

/**
 * Whether the caller asked for a visible browser. `undefined` means "no
 * preference": use whatever is already running. `show_browser` wins over
 * `browser_options`, and `show` wins over `headless`.
 */
export function requestedVisibility(
  showBrowser?: boolean,
  options?: BrowserOptions
): boolean | undefined {
  if (showBrowser !== undefined) return showBrowser;
  if (options?.show !== undefined) return options.show;
  if (options?.headless !== undefined) return !options.headless;
  return undefined;
}

/** Translate a call's `browser_options` into config overrides. */
export function browserOptionOverrides(options?: BrowserOptions): Partial<Config> {
  const out: Partial<Config> = {};
  if (!options) return out;

  // Only a positive, finite timeout is applied: 0 reaches Playwright as
  // "no timeout at all", which pinned the session forever.
  const timeout = options.timeout_ms;
  if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) {
    out.browserTimeout = timeout;
  }
  const s = options.stealth;
  if (s?.enabled !== undefined) out.stealthEnabled = s.enabled;
  if (s?.random_delays !== undefined) out.stealthRandomDelays = s.random_delays;
  if (s?.human_typing !== undefined) out.stealthHumanTyping = s.human_typing;
  if (s?.mouse_movements !== undefined) out.stealthMouseMovements = s.mouse_movements;
  if (s?.typing_wpm_min !== undefined) out.typingWpmMin = s.typing_wpm_min;
  if (s?.typing_wpm_max !== undefined) out.typingWpmMax = s.typing_wpm_max;
  if (s?.delay_min_ms !== undefined) out.minDelayMs = s.delay_min_ms;
  if (s?.delay_max_ms !== undefined) out.maxDelayMs = s.delay_max_ms;
  if (options.viewport) {
    out.viewport = {
      width: options.viewport.width ?? CONFIG.viewport.width,
      height: options.viewport.height ?? CONFIG.viewport.height,
    };
  }
  return out;
}

// Create directories on import
ensureDirectories();
