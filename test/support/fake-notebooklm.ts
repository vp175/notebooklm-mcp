/**
 * A stand-in for NotebookLM and Google sign-in, served inside real Chromium.
 *
 * Tests run the actual server against it: only the network is replaced. It
 * reproduces the parts of the page the server depends on, with the selectors
 * in src/notebooklm/selectors.ts. It cannot tell whether Google has changed
 * the real page; tools/harness does that against a live account.
 *
 * Importing this module points all data directories at a temporary folder, so
 * it must come before anything from src/.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserContext } from "patchright";

const root = mkdtempSync(path.join(os.tmpdir(), "nblm-test-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, {
  HOME: root,
  XDG_DATA_HOME: path.join(root, "data"),
  XDG_CONFIG_HOME: path.join(root, "config"),
  XDG_CACHE_HOME: path.join(root, "cache"),
  XDG_STATE_HOME: path.join(root, "state"),
  LOCALAPPDATA: path.join(root, "local"),
  APPDATA: path.join(root, "roaming"),
  BROWSER_CHANNEL: "chromium",
  BROWSER_TIMEOUT: "6000",
  STEALTH_RANDOM_DELAYS: "false",
  MIN_DELAY_MS: "0",
  MAX_DELAY_MS: "0",
  LOGIN_EMAIL: "someone@example.com",
  LOGIN_PASSWORD: "correct",
  AUTO_LOGIN_TIMEOUT_MS: "40000",
});
for (const name of ["NOTEBOOK_URL", "HEADLESS", "NOTEBOOKLM_PROFILE", "NOTEBOOKLM_AI_MARKER"]) {
  delete process.env[name];
}

const { chromium } = await import("patchright");
const { Client } = await import("@modelcontextprotocol/client");
const { InMemoryTransport } = await import("@modelcontextprotocol/server");
const { NotebookLMServer } = await import("../../src/server.js");

export const notebookUrl = (n: number) =>
  `https://notebook.google.com/notebook/${String(n).repeat(8)}-0000-4000-8000-000000000000`;

/** How the fake behaves. Tests change it between calls. */
export const google = {
  signedIn: true,
  /** What Google does when signing in: ask as usual, reject, or want a phone prompt. */
  login: "normal" as "normal" | "wrong-password" | "extra-verification",
  /** A person completes the login window by themselves. */
  userSignsIn: false,
  answerDelayMs: 300,
  /** Milliseconds the answer pauses halfway, after "Here are the rates:". */
  pauseMs: 0,
  /** The page stops responding for this long after a question. */
  freezeMs: 0,
  /** Text instead of a real answer. */
  reply: null as string | null,
  /** Shown as a toast instead of any answer. */
  toast: null as string | null,
  enterWorks: true,
  maxLength: 0,
  /** Messages already in the notebook, and how late they appear. */
  history: [] as string[],
  historyDelayMs: 700,
  /** A notice that is on the page from the start. */
  notice: null as string | null,
  /** While thinking, the page shows nothing but the "Thoughts" heading. */
  quietThinking: false,
  /** Sources cited at the end of the answer; the pop-up shows `passage`. */
  citations: [] as Array<{ source: string; passage: string }>,
  /** Whether a clicked marker opens a pop-up, or only the source viewer. */
  popups: true,
  /** Clicking a Studio tile opens its dialog. */
  studioWorks: true,
  notebooks: [] as Array<{ url: string; title: string }>,
  audio: "none" as "none" | "ready",
};
const defaults = structuredClone(google);

/** What happened, across all browsers. */
export const seen = {
  launches: [] as Array<{ dir: string; headless: boolean }>,
  open: 0,
  asked: [] as string[],
  generated: 0,
};

export let context: BrowserContext | null = null;

export function resetFake(): void {
  Object.assign(google, structuredClone(defaults));
  seen.launches.length = 0;
  seen.asked.length = 0;
  seen.generated = 0;
}

function notebookPage(): string {
  return `<!doctype html><title>Notebook</title><body>
<div id="chat"></div><div id="viewer"></div><div id="toasts">${google.notice ? `<div role="alert">${google.notice}</div>` : ""}</div>
<textarea class="query-box-input" ${google.maxLength ? `maxlength="${google.maxLength}"` : ""}></textarea>
<button class="submit-button" aria-label="Submit">Send</button>
<div class="studio-panel">
  <div role="button" class="create-artifact-button-container"><mat-icon>audio_magic_eraser</mat-icon></div>
  ${google.audio === "ready" ? '<button class="artifact-item-button"><mat-icon>audio_magic_eraser</mat-icon> Overview</button>' : ""}
</div>
<script>
const box = document.querySelector("textarea"), chat = document.querySelector("#chat");
const g = ${JSON.stringify(google)};
const echo = (text) => {
  const el = document.createElement("div");
  el.innerHTML = "<div><p></p></div>";
  el.querySelector("p").textContent = text;
  return el;
};
const message = (text) => {
  const el = document.createElement("div");
  el.className = "to-user-container";
  el.innerHTML =
    '<div class="message-text-content"><thinking-chain-view><button><div>Thoughts</div>' +
    "<div>expand_more</div></button></thinking-chain-view><div></div></div>";
  const body = el.firstChild.lastChild;
  body.textContent = text;
  chat.append(el);
  return body;
};
const cite = (body) => {
  g.citations.forEach(({ source, passage }, i) => {
    const marker = document.createElement("button");
    marker.className = "citation-marker";
    marker.innerHTML = "<span>" + (i + 1) + "</span>";
    marker.firstChild.setAttribute("aria-label", i + 1 + ": " + source);
    marker.style.display = "block";
    marker.onclick = () => {
      const popup = document.createElement("div");
      popup.className = "popup";
      popup.innerHTML = '<div class="citation-tooltip-title"></div><div class="citation-tooltip-text"></div>';
      popup.firstChild.textContent = source;
      if (g.popups) document.body.append(popup);
      setTimeout(() => (popup.lastChild.textContent = passage), 200);
      // The viewer is slow and freezes the page while it renders.
      setTimeout(() => {
        const end = Date.now() + 1500;
        while (Date.now() < end);
        document.querySelector("#viewer").innerHTML = '<div class="paragraph"><span class="highlighted"></span></div>';
        document.querySelector(".highlighted").textContent = "Viewer: " + passage;
      }, 1000);
    };
    body.append(marker);
  });
};
addEventListener("keydown", (e) => {
  // Closing takes a moment, as it does on the real page.
  if (e.key === "Escape") document.querySelectorAll(".popup").forEach((p) => setTimeout(() => p.remove(), 300));
});
setTimeout(() => {
  const later = [...chat.childNodes];
  g.history.forEach((text) => {
    chat.append(echo("An earlier question"));
    message(text);
  });
  chat.append(...later);
}, g.historyDelayMs);
async function send() {
  const q = box.value;
  if (!q) return;
  box.value = "";
  chat.append(echo(q));
  const { answerDelayMs, pauseMs, reply, toast } = await (await fetch("/fake/ask", { method: "POST", body: q })).json();
  if (toast) {
    document.querySelector("#toasts").innerHTML = '<div role="alert"></div>';
    document.querySelector("[role=alert]").textContent = toast;
    return;
  }
  const el = message(g.quietThinking ? "" : "Thinking...");
  if (g.freezeMs) setTimeout(() => { const end = Date.now() + g.freezeMs; while (Date.now() < end); }, 100);
  setTimeout(() => {
    if (reply) return void (el.textContent = reply);
    if (!pauseMs) {
      el.textContent = "Answer to: " + q + ".";
      return cite(el);
    }
    el.textContent = "Here are the rates:";
    setTimeout(() => (el.textContent += " 18% for " + q + "."), pauseMs);
  }, answerDelayMs);
}
box.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  if (g.enterWorks) send();
});
document.querySelector(".submit-button").addEventListener("click", send);
document.querySelector(".create-artifact-button-container").addEventListener("click", () => {
  if (!g.studioWorks) return;
  const dialog = document.createElement("mat-dialog-container");
  dialog.setAttribute("role", "dialog");
  dialog.innerHTML = "<button>Generate</button>";
  dialog.firstChild.onclick = async () => {
    await fetch("/fake/generate", { method: "POST" });
    dialog.remove();
  };
  document.body.append(dialog);
});
</script>`;
}

const goTo = (url: string) => `onclick="location='${url}'"`;

function signInPage(url: string): string {
  if (google.userSignsIn)
    return `<script>setTimeout(() => (location = "/fake/signed-in"), 300)</script>`;
  if (url.includes("/challenge/ipp")) return "<p>Check your phone</p>";
  if (url.includes("/challenge/pwd")) {
    const next =
      google.login === "extra-verification" ? "/v3/signin/challenge/ipp" : "/fake/signed-in";
    return `<input type="password" name="Passwd"><button id="passwordNext">Next</button>
<script>document.querySelector("button").onclick = () => {
  if (${google.login === "wrong-password"} || document.querySelector("input").value !== "correct") return;
  location = "${next}";
}</script>`;
  }
  return `<input id="identifierId" type="email"><button id="identifierNext" ${goTo(
    "/v3/signin/challenge/pwd"
  )}>Next</button>`;
}

async function serve(ctx: BrowserContext): Promise<void> {
  await ctx.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const html = (body: string) => route.fulfill({ contentType: "text/html", body });
    const redirect = (to: string) => html(`<script>location.replace("${to}")</script>`);
    if (url.pathname === "/fake/ask") {
      seen.asked.push(route.request().postData() ?? "");
      return route.fulfill({ json: google });
    }
    if (url.pathname === "/fake/generate") {
      seen.generated++;
      return route.fulfill({ json: {} });
    }
    if (url.pathname === "/fake/signed-in") {
      google.signedIn = true;
      await ctx.addCookies([authCookie()]);
      return redirect("https://notebook.google.com/");
    }
    if (url.hostname === "accounts.google.com") return html(signInPage(url.href));
    if (!google.signedIn) return redirect("https://accounts.google.com/v3/signin/identifier");
    if (url.pathname.startsWith("/notebook/")) return html(notebookPage());
    return html(
      google.notebooks
        .map((n) => `<a class="project-table-title" href="${n.url}">📘<br>${n.title}</a>`)
        .join("")
    );
  });
}

export const authCookie = () => ({
  name: "SID",
  value: "fake",
  domain: ".google.com",
  path: "/",
  expires: Date.now() / 1000 + 86_400 * 30,
});

const launch = chromium.launchPersistentContext.bind(chromium);
chromium.launchPersistentContext = async (dir, options) => {
  seen.launches.push({ dir, headless: options?.headless !== false });
  const preinstalled = "/opt/pw-browsers/chromium";
  const ctx = await launch(dir, {
    ...options,
    // A visible window needs a display, which test machines may lack.
    headless: true,
    args: [...(options?.args ?? []), "--no-sandbox"],
    ...(existsSync(preinstalled) ? { executablePath: preinstalled } : {}),
  });
  seen.open++;
  ctx.on("close", () => seen.open--);
  if (google.signedIn) await ctx.addCookies([authCookie()]);
  await serve(ctx);
  context = ctx;
  return ctx;
};

/** The parsed JSON every tool returns, plus the MCP error flag. */
export interface ToolReply {
  success: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- shape differs per tool
  data: any;
  error?: string;
  code?: string;
  retryable?: boolean;
  next_step?: string;
  isError: boolean;
}

/** The server with a client connected to it. */
export async function connect(options: { elicit?: () => { confirmed: boolean } | null } = {}) {
  const app = new NotebookLMServer();
  const server = app.createServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "test", version: "0" },
    options.elicit ? { capabilities: { elicitation: { form: {} } } } : {}
  );
  if (options.elicit) {
    const answer = options.elicit;
    client.setRequestHandler("elicitation/create", async () => {
      const content = answer();
      return content ? { action: "accept", content } : { action: "decline" };
    });
  }
  await server.connect(serverSide);
  await client.connect(clientSide);

  const call = async (
    name: string,
    args: Record<string, unknown> = {},
    options: Parameters<typeof client.callTool>[1] = {}
  ): Promise<ToolReply> => {
    const result = await client.callTool(
      { name, arguments: args },
      { timeout: 60_000, ...options }
    );
    const [block] = result.content as Array<{ text: string }>;
    return { ...(JSON.parse(block.text) as ToolReply), isError: result.isError === true };
  };
  return {
    app,
    client,
    call,
    close: async () => {
      await client.close();
      await app.shutdown();
    },
  };
}
