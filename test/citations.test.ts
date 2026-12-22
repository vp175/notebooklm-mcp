/** Citations: every passage belongs to its own number and source. */

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { connect, google, notebookUrl, resetFake, seen } from "./support/fake-notebooklm.js";

type Source = { sourceName: string; sourceText: string };

let mcp: Awaited<ReturnType<typeof connect>>;
before(async () => void (mcp = await connect()));
after(() => mcp.close());
beforeEach(resetFake);

const ask = (question: string, args: Record<string, unknown> = {}, options = {}) =>
  mcp.call("ask_question", { question, notebook_url: notebookUrl(1), ...args }, options);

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

const cited = [
  { source: "GST Act.pdf", passage: "Passage about the time limit." },
  { source: "Volume I.pdf", passage: "First passage of the volume." },
  { source: "Volume I.pdf", passage: "Second passage of the volume." },
];

test("each citation carries its own passage, from the pop-up", async () => {
  google.citations = cited;
  const { data } = await ask("sources", { source_format: "footnotes" });
  assert.deepEqual(
    data.sources.map((s: Source) => [s.sourceName, s.sourceText]),
    cited.map((c) => [c.source, c.passage])
  );
  assert.match(data.answer, /\[3\] Volume I\.pdf — "Second passage of the volume\."/);
});

test("inline citations put the passage at the marker", async () => {
  google.citations = cited.slice(0, 1);
  const { answer } = (await ask("inline", { source_format: "inline" })).data;
  assert.match(answer, /inline\. \[1\] \(GST Act\.pdf: "Passage about the time limit\."\)/);
});

test("without a pop-up the passage comes from the source viewer", async () => {
  google.citations = cited.slice(0, 2);
  google.popups = false;
  const { sources } = (await ask("viewer", { source_format: "json" })).data;
  assert.deepEqual(
    sources.map((s: Source) => s.sourceText),
    ["Viewer: Passage about the time limit.", "Viewer: First passage of the volume."]
  );
});
