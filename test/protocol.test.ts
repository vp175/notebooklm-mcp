/** The MCP surface: tools, errors, library, confirmations, Studio, discovery. */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { connect, google, notebookUrl, resetFake, seen } from "./support/fake-notebooklm.js";
import { CONFIG } from "../src/config.js";
import { SERVER_INSTRUCTIONS } from "../src/instructions.js";
import { NotebookLibrary } from "../src/library/notebook-library.js";

let mcp: Awaited<ReturnType<typeof connect>>;
before(async () => void (mcp = await connect()));
after(() => mcp.close());
beforeEach(resetFake);

const entry = (n: number, name: string) => ({
  url: notebookUrl(n),
  name,
  description: `About ${name}`,
  topics: [name],
});

test("all 25 tools are offered, within a modest context budget", async () => {
  const { tools } = await mcp.client.listTools();
  assert.equal(tools.length, 25);
  const size = JSON.stringify(tools).length + SERVER_INSTRUCTIONS.length;
  assert.ok(size < 27_000, `tool list and instructions take ${size} characters`);
});

test("every failure is flagged as an error, with a code", async () => {
  const failures: Array<[string, Record<string, unknown>, string]> = [
    ["get_notebook", { id: "nope" }, "NOTEBOOK_NOT_FOUND"],
    ["select_notebook", { id: "nope" }, "NOTEBOOK_NOT_FOUND"],
    ["update_notebook", { id: "nope", name: "x" }, "NOTEBOOK_NOT_FOUND"],
    ["remove_notebook", { id: "nope" }, "NOTEBOOK_NOT_FOUND"],
    ["close_session", { session_id: "nope" }, "SESSION_NOT_FOUND"],
    ["reset_session", { session_id: "nope" }, "SESSION_NOT_FOUND"],
    ["ask_question", {}, "INVALID_ARGUMENT"],
    ["ask_question", { question: "no notebook given" }, "INVALID_ARGUMENT"],
    ["cleanup_data", { confirm: "yes" }, "INVALID_ARGUMENT"],
    ["generate_studio_output", { output_type: "report" }, "NOT_IMPLEMENTED"],
  ];
  for (const [tool, args, code] of failures) {
    const reply = await mcp.call(tool, args);
    assert.deepEqual([tool, reply.isError, reply.code], [tool, true, code], reply.error);
  }
  await assert.rejects(mcp.call("no_such_tool"));
});

test("the library picks up notebooks added by another server process", async () => {
  await mcp.call("add_notebook", entry(1, "GST"));
  new NotebookLibrary().addNotebook(entry(2, "TDS"));
  const names = (await mcp.call("list_notebooks")).data.notebooks.map(
    (n: { name: string }) => n.name
  );
  assert.deepEqual(names, ["GST", "TDS"]);
});

test("a follow-up stays on its own notebook when another becomes active", async () => {
  await mcp.call("select_notebook", { id: "gst" });
  const first = (await mcp.call("ask_question", { question: "one" })).data;
  await mcp.call("select_notebook", { id: "tds" });
  const next = await mcp.call("ask_question", { question: "two", session_id: first.session_id });
  assert.equal(next.data.notebook_url, notebookUrl(1));
});

test("removing a notebook asks the user, and only a clear yes removes it", async () => {
  await mcp.call("add_notebook", entry(3, "PF"));
  let answer: { confirmed: boolean } | null = null;
  const asking = await connect({ elicit: () => answer });
  try {
    assert.equal((await asking.call("remove_notebook", { id: "pf" })).code, "NOT_CONFIRMED");
    answer = { confirmed: false };
    assert.equal((await asking.call("remove_notebook", { id: "pf" })).code, "NOT_CONFIRMED");
    answer = { confirmed: true };
    assert.equal((await asking.call("remove_notebook", { id: "pf" })).data.removed, true);
  } finally {
    await asking.close();
  }
});

test("discovery registers the account's notebooks once", async () => {
  google.notebooks = [
    { url: notebookUrl(1), title: "GST" },
    { url: notebookUrl(7), title: "Income tax" },
  ];
  const first = (await mcp.call("discover_notebooks")).data;
  assert.equal(first.added.length, 1);
  assert.equal((await mcp.call("discover_notebooks")).data.added.length, 0);
});

test("a running audio generation is known in every tab and never started twice", async () => {
  const target = { notebook_url: notebookUrl(8) };
  const started = await mcp.call("generate_audio", target);
  assert.equal(started.data?.result.status, "started", started.error);
  await mcp.call("close_session", { session_id: started.data.session_id });

  assert.equal((await mcp.call("get_audio_status", target)).data.result.status, "in_progress");
  assert.equal((await mcp.call("generate_audio", target)).data.result.status, "in_progress");
  assert.equal(seen.generated, 1);
});

test("a generation that never started can be started again", async () => {
  const target = { notebook_url: notebookUrl(6) };
  google.studioWorks = false;
  const failed = await mcp.call("generate_audio", target);
  assert.equal(failed.code, "OPERATION_FAILED");
  google.studioWorks = true;
  await mcp.call("reset_session", { session_id: failed.data.session_id });
  assert.equal((await mcp.call("generate_audio", target)).data.result.status, "started");
});

test("a damaged library file empties no other process", async () => {
  const file = path.join(CONFIG.dataDir, "library.json");
  const other = new NotebookLibrary();
  const before = other.listNotebooks().length;
  assert.ok(before > 0);
  fs.writeFileSync(file, "{ broken");
  assert.equal((await mcp.call("list_notebooks")).data.notebooks.length, before);
  assert.equal(other.listNotebooks().length, before);
  other.addNotebook(entry(5, "After the damage"));
  assert.equal((await mcp.call("list_notebooks")).data.notebooks.length, before + 1);
});

test("status checks reuse one tab", async () => {
  const target = { notebook_url: notebookUrl(9), output_type: "audio" };
  const a = await mcp.call("get_studio_output_status", target);
  const b = await mcp.call("get_studio_output_status", target);
  assert.equal(a.data.result.status, "not_started");
  assert.equal(a.data.session_id, b.data.session_id);
});
