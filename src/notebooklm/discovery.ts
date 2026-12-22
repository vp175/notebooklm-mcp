/**
 * Notebook discovery — scrape the NotebookLM (Gemini Notebook) dashboard
 * for the account's existing notebooks, so notebooks the user created
 * directly in the web UI (never registered via add_notebook) can be found
 * and synced into the local library.
 *
 * Selector verified live 2026-08-23 against notebook.google.com: each row
 * in "My notebooks" renders as `a.project-table-title`, with
 * href="https://notebook.google.com/notebook/<uuid>" and innerText
 * "<emoji icon>\n<title>". No fallback selector is included — per this
 * repo's own convention (see docs/superpowers/plans, Tasks 8/9), a guessed
 * selector that was never checked against a live page is worse than a
 * clear failure. If Google changes the dashboard layout, this needs a
 * fresh live check, not a speculative patch.
 */

import type { BrowserContext, Page } from "patchright";
import { isGoogleLoginUrl } from "../config.js";
import { sleep } from "../utils/async.js";
import { log } from "../utils/logger.js";
import { extractNotebookId } from "../library/notebook-library.js";

export interface DiscoveredNotebook {
  id: string; // notebook UUID parsed from the tile's href
  url: string;
  title: string;
}

export interface DiscoveryResult {
  notebooks: DiscoveredNotebook[];
  /**
   * Set only when zero tiles were found, to disambiguate "this account
   * genuinely has no notebooks" from "the dashboard selector may have
   * rotted" — both currently return an empty list, but callers (and the
   * user) should see the difference rather than a silent empty success.
   */
  note?: string;
}

const DASHBOARD_URL = "https://notebook.google.com/";
const NOTEBOOK_TILE_SELECTOR = "a.project-table-title";

/**
 * Open the dashboard in a spare tab of the shared browser and read every
 * notebook tile. `signIn` is called when Google asks for a login instead.
 */
export async function discoverNotebooks(
  context: BrowserContext,
  signIn: (page: Page) => Promise<void>
): Promise<DiscoveryResult> {
  const page = await context.newPage();
  try {
    await page.goto(DASHBOARD_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    let count = await settledTileCount(page);
    if (isGoogleLoginUrl(page.url())) {
      await signIn(page);
      await page.goto(DASHBOARD_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
      count = await settledTileCount(page);
    }

    if (count === 0) {
      const note =
        `No notebook tiles found (selector: ${NOTEBOOK_TILE_SELECTOR}). Either the account ` +
        `genuinely has 0 notebooks, or the dashboard layout has changed since this selector ` +
        `was last verified (2026-08-23) — worth a manual check if you expected notebooks here.`;
      log.warning(`⚠️  ${note}`);
      return { notebooks: [], note };
    }

    const tiles = await page.locator(NOTEBOOK_TILE_SELECTOR).evaluateAll((els) =>
      els.map((el) => ({
        href: (el as HTMLAnchorElement).href,
        text: (el as HTMLElement).innerText || "",
      }))
    );

    const notebooks: DiscoveredNotebook[] = [];
    for (const tile of tiles) {
      const id = extractNotebookId(tile.href);
      if (!id) continue;

      // Tile text is "<emoji icon>\n<title>" — the icon is its own line;
      // drop it and keep the rest as the title.
      const lines = tile.text
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const title = lines.length > 1 ? lines.slice(1).join(" ") : lines[0] || "Untitled notebook";

      notebooks.push({ id, url: tile.href, title });
    }
    return { notebooks };
  } finally {
    await page.close().catch(() => undefined);
  }
}

/** Wait for tiles to appear and stop increasing; stops early on a login page. */
async function settledTileCount(page: Page): Promise<number> {
  const deadline = Date.now() + 30_000;
  let count = 0;
  let stableSince = Date.now();
  while (Date.now() < deadline && !isGoogleLoginUrl(page.url())) {
    const current = await page.locator(NOTEBOOK_TILE_SELECTOR).count();
    if (current !== count) {
      count = current;
      stableSince = Date.now();
    }
    if (count > 0 && Date.now() - stableSince > 1_500) break;
    await sleep(250);
  }
  return count;
}
