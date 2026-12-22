/** Sessions: several calls at once, cancelling, closing and recovery. */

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

test("two first questions at once share one browser", async () => {
  const [a, b] = await Promise.all([ask("GST on alpha"), ask("TDS on bravo")]);
  assert.match(a.data.answer, /Answer to: GST on alpha\./);
  assert.match(b.data.answer, /Answer to: TDS on bravo\./);
  assert.notEqual(a.data.session_id, b.data.session_id);
  assert.equal(seen.launches.length, 1);
  assert.equal(seen.open, 1);
});

test("two questions at once in one session each get their own answer", async () => {
  const { session_id } = (await ask("first")).data;
  const [a, b] = await Promise.all([
    ask("GST on alpha", { session_id }),
    ask("TDS on bravo", { session_id }),
  ]);
  assert.match(a.data.answer, /alpha/);
  assert.match(b.data.answer, /bravo/);
});

test("after a cancelled call, the next question gets its own answer", async () => {
  const { session_id } = (await ask("first")).data;
  google.answerDelayMs = 3_000;
  const controller = new AbortController();
  const cancelled = ask("cancelled question", { session_id }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 2_500);
  await assert.rejects(cancelled);
  const next = await ask("next question", { session_id });
  assert.match(next.data.answer, /Answer to: next question/);
});

test("closing a session stops its running question", async () => {
  const { session_id } = (await ask("first")).data;
  google.answerDelayMs = 60_000;
  const running = ask("never answered", { session_id });
  setTimeout(() => void mcp.call("close_session", { session_id }), 1_500);
  assert.equal((await running).code, "SESSION_CLOSED");
  const { sessions } = (await mcp.call("list_sessions")).data;
  assert.ok(!sessions.some((s: { id: string }) => s.id === session_id));
});

test("a session survives its browser being closed", async () => {
  const { session_id } = (await ask("first")).data;
  await context?.close();
  const reply = await ask("after the crash", { session_id });
  assert.match(reply.data.answer, /after the crash/);
  assert.equal(reply.data.session_id, session_id);
});

test("showing the browser never interrupts a running question", async () => {
  google.answerDelayMs = 2_500;
  const running = ask("in progress");
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal((await ask("other", { show_browser: true })).code, "BUSY");
  assert.match((await running).data.answer, /in progress/);
});

test("progress is reported with increasing values", async () => {
  const values: number[] = [];
  await ask("progress", {}, { onprogress: (p: { progress: number }) => values.push(p.progress) });
  assert.ok(values.length >= 2);
  assert.deepEqual(
    values,
    [...new Set(values)].sort((a, b) => a - b)
  );
});

test("only NotebookLM addresses are opened", async () => {
  const reply = await ask("x", {
    notebook_url: "https://notebook.google.com.evil.example/notebook/1",
  });
  assert.equal(reply.code, "INVALID_ARGUMENT");
});
