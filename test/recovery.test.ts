/** A question that was sent is never sent again behind the caller's back. */

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import {
  connect,
  context,
  google,
  notebookUrl,
  resetFake,
  seen,
} from "./support/fake-notebooklm.js";

let mcp: Awaited<ReturnType<typeof connect>>;
before(async () => void (mcp = await connect()));
after(() => mcp.close());
beforeEach(resetFake);

const ask = (question: string, args: Record<string, unknown> = {}, options = {}) =>
  mcp.call("ask_question", { question, notebook_url: notebookUrl(1), ...args }, options);
const sent = async () => {
  while (seen.asked.length === 0) await new Promise((r) => setTimeout(r, 50));
};

test("losing the tab after sending is reported, not repeated", async () => {
  google.answerDelayMs = 30_000;
  const running = ask("mid");
  await sent();
  await context?.close();
  const reply = await running;
  assert.equal(reply.code, "OPERATION_FAILED");
  assert.match(reply.error ?? "", /after the question had been sent/);
  assert.deepEqual(seen.asked, ["mid"]);
});

test("a page that stalls for a while still delivers its answer", async () => {
  google.freezeMs = 13_000;
  assert.match((await ask("stall")).data.answer, /Answer to: stall/);
  assert.deepEqual(seen.asked, ["stall"]);
});

test("a first question given up on is collected by asking it again", async () => {
  google.answerDelayMs = 3_000;
  const controller = new AbortController();
  const first = ask("firstq", {}, { signal: controller.signal });
  void sent().then(() => setTimeout(() => controller.abort(), 500));
  await assert.rejects(first);
  assert.match((await ask("firstq")).data.answer, /Answer to: firstq/);
  assert.deepEqual(seen.asked, ["firstq"]);
});

test("switching to a visible browser does not lose a pending answer", async () => {
  google.answerDelayMs = 4_000;
  const first = await ask("vis", { timeout_ms: 2_500 });
  assert.equal(first.code, "ANSWER_PENDING");
  const { session_id } = first.data;
  assert.equal((await ask("vis", { session_id, show_browser: true })).code, "BUSY");
  assert.match((await ask("vis", { session_id })).data.answer, /Answer to: vis/);
  assert.deepEqual(seen.asked, ["vis"]);
});

test("a closed session's id still means its own notebook", async () => {
  await mcp.call("add_notebook", {
    url: notebookUrl(1),
    name: "Active",
    description: "d",
    topics: ["t"],
  });
  const other = await ask("on two", { notebook_url: notebookUrl(2) });
  const { session_id } = other.data;
  await mcp.call("close_session", { session_id });
  const reply = await mcp.call("ask_question", { question: "again", session_id });
  assert.equal(reply.data.notebook_url, notebookUrl(2));
  assert.match(reply.data.session_note, /without the earlier context/);
});

test("an unknown session never sends a source to the active notebook", async () => {
  const reply = await mcp.call("add_source", {
    session_id: "from-before-a-restart",
    type: "text",
    content: "x",
  });
  assert.equal(reply.code, "SESSION_NOT_FOUND");
});
