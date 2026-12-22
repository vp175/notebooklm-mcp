/** Signing in, staying signed in, and never losing a working login. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  authCookie,
  connect,
  google,
  notebookUrl,
  resetFake,
  seen,
} from "./support/fake-notebooklm.js";
import { AuthManager } from "../src/auth/auth-manager.js";
import { CONFIG } from "../src/config.js";

type Mcp = Awaited<ReturnType<typeof connect>>;
let mcp: Mcp;
beforeEach(async () => {
  resetFake();
  CONFIG.autoLoginEnabled = false;
  fs.rmSync(CONFIG.chromeProfileDir, { recursive: true, force: true });
  fs.rmSync(CONFIG.browserStateDir, { recursive: true, force: true });
  mcp = await connect();
});
afterEach(() => mcp.close());

const stateFile = () => path.join(CONFIG.browserStateDir, "state.json");
const marker = () => path.join(CONFIG.chromeProfileDir, "marker");
function saveLogin(): void {
  fs.mkdirSync(CONFIG.browserStateDir, { recursive: true });
  fs.mkdirSync(CONFIG.chromeProfileDir, { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify({ cookies: [authCookie()], origins: [] }));
  fs.writeFileSync(marker(), "original profile");
}
const ask = () => mcp.call("ask_question", { question: "q", notebook_url: notebookUrl(1) });
const authenticated = async () => (await mcp.call("get_health")).data.authenticated;

test("a login stays valid for as long as its cookies are", async () => {
  assert.equal(await authenticated(), false);
  saveLogin();
  const lastMonth = Date.now() / 1000 - 30 * 86_400;
  fs.utimesSync(stateFile(), lastMonth, lastMonth);
  assert.equal(await authenticated(), true);
});

test("signed out: says so quickly, and what to do", async () => {
  google.signedIn = false;
  const reply = await ask();
  assert.equal(reply.code, "AUTH_REQUIRED");
  assert.match(reply.next_step ?? "", /setup_auth/);
});

test("a login Google has revoked is not reported as working", async () => {
  saveLogin();
  google.signedIn = false;
  assert.equal((await ask()).code, "AUTH_REQUIRED");
  assert.equal(await authenticated(), false);
});

test("a failed sign-in leaves the previous login untouched", async () => {
  saveLogin();
  google.signedIn = false;
  const attempt = mcp.call("re_auth");
  // The user closes the login window.
  while (seen.open === 0) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 500));
  const { context } = await import("./support/fake-notebooklm.js");
  await context?.close();
  assert.equal((await attempt).code, "AUTH_FAILED");
  assert.equal(fs.readFileSync(marker(), "utf-8"), "original profile");
  assert.equal(await authenticated(), true);
  assert.deepEqual(
    fs.readdirSync(path.dirname(CONFIG.chromeProfileDir)).filter((n) => n.includes(".login-")),
    []
  );
});

test("a successful sign-in replaces the login and is used from then on", async () => {
  saveLogin();
  google.signedIn = false;
  google.userSignsIn = true;
  const reply = await mcp.call("re_auth");
  assert.equal(reply.success, true, reply.error);
  assert.equal(fs.existsSync(marker()), false);
  assert.equal(await authenticated(), true);
  assert.equal((await ask()).success, true);
});

test("setup_auth does nothing when already signed in", async () => {
  saveLogin();
  const reply = await mcp.call("setup_auth");
  assert.match(reply.data.message, /Already signed in/);
  assert.equal(fs.existsSync(marker()), true);
});

test("signing in waits for running questions instead of ending them", async () => {
  google.answerDelayMs = 2_500;
  const running = ask();
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal((await mcp.call("re_auth")).code, "BUSY");
  assert.equal((await running).success, true);
});

test("automatic login signs in and carries on with the question", async () => {
  CONFIG.autoLoginEnabled = true;
  google.signedIn = false;
  const reply = await ask();
  assert.match(reply.data?.answer ?? reply.error, /Answer to: q/);
  assert.equal(await authenticated(), true);
});

test("automatic login reports what Google objected to", async () => {
  CONFIG.autoLoginEnabled = true;
  google.signedIn = false;
  google.login = "extra-verification";
  const reply = await ask();
  assert.equal(reply.code, "AUTH_FAILED");
  assert.match(reply.error ?? "", /extra verification/);
});

test("automatic login does not hammer a wrong password", async () => {
  CONFIG.autoLoginEnabled = true;
  google.signedIn = false;
  google.login = "wrong-password";
  const reply = await ask();
  assert.equal(reply.code, "AUTH_FAILED");
  assert.match(reply.error ?? "", /did not accept the configured password/);
});

test("a profile another program has open is not replaced", async () => {
  saveLogin();
  google.signedIn = false;
  google.userSignsIn = true;
  const lock = path.join(CONFIG.chromeProfileDir, "SingletonLock");
  // This very process stands in for the other Chrome.
  fs.symlinkSync(`${os.hostname()}-${process.pid}`, lock);
  assert.equal((await mcp.call("re_auth")).code, "BUSY");
  assert.equal(fs.readFileSync(marker(), "utf-8"), "original profile");
  assert.equal(seen.launches.length, 0);
});

test("a login saved by another process is not overwritten with the older one", async () => {
  saveLogin();
  assert.equal((await ask()).success, true);
  const theirs = JSON.stringify({ cookies: [{ ...authCookie(), value: "new" }], origins: [] });
  fs.writeFileSync(stateFile(), theirs);
  const auth = new AuthManager();
  const { context } = await import("./support/fake-notebooklm.js");
  assert.ok(context);
  await auth.restoreCookies(context);
  fs.writeFileSync(stateFile(), theirs + " ");
  await auth.refreshSavedState(context);
  assert.equal(fs.readFileSync(stateFile(), "utf-8"), theirs + " ");
});

test("an interrupted sign-in is repaired on the next start", async () => {
  saveLogin();
  const deadPid = 2 ** 22 + 1;
  fs.renameSync(CONFIG.chromeProfileDir, `${CONFIG.chromeProfileDir}.previous-${deadPid}-1`);
  fs.mkdirSync(`${CONFIG.chromeProfileDir}.login-${deadPid}-1`);
  await new AuthManager().recoverInterruptedLogin();
  assert.equal(fs.readFileSync(marker(), "utf-8"), "original profile");
  assert.equal(fs.existsSync(`${CONFIG.chromeProfileDir}.login-${deadPid}-1`), false);
});

test("cleanup_data closes the browser first and leaves nothing behind", async () => {
  await mcp.call("add_notebook", {
    url: notebookUrl(1),
    name: "GST",
    description: "d",
    topics: ["t"],
  });
  assert.equal((await ask()).success, true);
  const preview = await mcp.call("cleanup_data", { confirm: false });
  assert.equal(preview.data.status, "preview");
  assert.equal(fs.existsSync(CONFIG.chromeProfileDir), true);

  const reply = await mcp.call("cleanup_data", { confirm: true });
  assert.equal(reply.data.status, "completed", reply.error);
  assert.equal(seen.open, 0);
  assert.equal(await authenticated(), false);
  assert.deepEqual((await mcp.call("list_notebooks")).data.notebooks, []);
  // The next save must not bring the deleted entries back.
  await mcp.call("add_notebook", {
    url: notebookUrl(2),
    name: "TDS",
    description: "d",
    topics: ["t"],
  });
  const { notebooks } = (await mcp.call("list_notebooks")).data;
  assert.deepEqual(
    notebooks.map((n: { name: string }) => n.name),
    ["TDS"]
  );
});
