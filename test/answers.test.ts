/** Getting the right and complete answer to a question. */

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { connect, google, notebookUrl, resetFake, seen } from "./support/fake-notebooklm.js";

let mcp: Awaited<ReturnType<typeof connect>>;
before(async () => void (mcp = await connect()));
after(() => mcp.close());
beforeEach(resetFake);

const ask = (question: string, args: Record<string, unknown> = {}, options = {}) =>
  mcp.call("ask_question", { question, notebook_url: notebookUrl(1), ...args }, options);

test("a long question is typed quickly and arrives complete", async () => {
  const question = "Explain the provisions.\n\tWith examples 😀. ".repeat(40).trim();
  const startedAt = Date.now();
  const reply = await ask(question);
  assert.equal(reply.success, true, reply.error);
  assert.deepEqual(seen.asked, [question]);
  assert.ok(Date.now() - startedAt < 15_000, `took ${Date.now() - startedAt} ms`);
});

test("an answer that pauses midway is returned whole", async () => {
  google.pauseMs = 4_000;
  assert.match((await ask("rates")).data.answer, /Here are the rates: 18% for rates\./);
});

test("the same question asked again gets a new answer, not the old one", async () => {
  google.reply = "Yes.";
  const { session_id } = (await ask("is it due?")).data;
  const again = await ask("is it due?", { session_id });
  assert.match(again.data.answer, /Yes\./);
  assert.equal(seen.asked.length, 2);
  assert.equal(again.data.session_info.message_count, 2);
});

test("earlier messages that load late are not taken for the answer", async () => {
  google.history = ["An old answer about something else."];
  assert.match((await ask("new question")).data.answer, /Answer to: new question/);
});

test("a slow answer can be collected without asking twice", async () => {
  google.answerDelayMs = 4_000;
  const first = await ask("slow one", { timeout_ms: 2_500 });
  assert.equal(first.isError, true);
  assert.equal(first.code, "ANSWER_PENDING");
  assert.equal(first.retryable, true);
  const { session_id } = first.data;
  const listed = (await mcp.call("list_sessions")).data.sessions;
  assert.equal(
    listed.find((s: { id: string }) => s.id === session_id).pending_question,
    "slow one"
  );
  const second = await ask("slow one", { session_id });
  assert.match(second.data.answer, /Answer to: slow one/);
  assert.deepEqual(seen.asked, ["slow one"]);
});

test("a usage limit is reported at once, wherever NotebookLM shows it", async () => {
  google.toast = "You have reached your daily limit of chat queries.";
  const startedAt = Date.now();
  const reply = await ask("over the limit");
  assert.equal(reply.code, "RATE_LIMITED");
  assert.equal(reply.isError, true);
  assert.ok(Date.now() - startedAt < 15_000);
});

test("an answer about limits and quotas is just an answer", async () => {
  google.reply =
    "The import quota was exceeded in 2023, and the daily limit for cash payments is Rs 10,000.";
  assert.match((await ask("cash limits")).data.answer, /import quota was exceeded/);
});

test("the send button is used when Enter does nothing", async () => {
  google.enterWorks = false;
  assert.match((await ask("click it")).data.answer, /Answer to: click it/);
  assert.deepEqual(seen.asked, ["click it"]);
});

test("a question longer than the chat box is refused, not cut off", async () => {
  google.maxLength = 20;
  const reply = await ask("this question is longer than twenty characters");
  assert.equal(reply.code, "INVALID_ARGUMENT");
  assert.match(reply.error ?? "", /only 20 of 46/);
  assert.deepEqual(seen.asked, []);
});

test("history that loads after the question was sent is not taken for the answer", async () => {
  google.history = ["An old and rather long answer about stamp duty, not about this."];
  google.historyDelayMs = 3_500;
  google.answerDelayMs = 4_000;
  assert.match((await ask("new")).data.answer, /Answer to: new\./);
});

test("an answer that opens with a loading word is accepted", async () => {
  google.reply = "Loading charges are taxable at 18%.";
  assert.match((await ask("freight")).data.answer, /Loading charges/);
});

test("an answer about rate limits is not the user's own limit", async () => {
  google.reply = "Rate limit exceeded is returned with HTTP status 429.";
  assert.match((await ask("api")).data.answer, /status 429/);
});

test("a warning that the limit is near does not fail the question", async () => {
  google.notice = "You are close to your daily chat limit.";
  google.answerDelayMs = 5_000;
  assert.match((await ask("near")).data.answer, /Answer to: near/);
});

test("cancelling while citations are read keeps the answer collectable", async () => {
  const controller = new AbortController();
  const question = "cited";
  const { session_id } = (await ask("first")).data;
  const cancelled = ask(
    question,
    { session_id, source_format: "json" },
    {
      signal: controller.signal,
      onprogress: ({ message }: { message?: string }) => {
        // The answer settles about three seconds after this; citations follow.
        if (message?.startsWith("Waiting")) setTimeout(() => controller.abort(), 3_200);
      },
    }
  );
  await assert.rejects(cancelled);
  assert.match((await ask(question, { session_id })).data.answer, /Answer to: cited/);
  assert.deepEqual(seen.asked, ["first", "cited"]);
});
