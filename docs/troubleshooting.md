# Troubleshooting

A symptom → fix matrix. For the full env-var inventory, see [`configuration.md`](./configuration.md).

The `npx notebooklm-mcp@latest` commands below start the **upstream** published package; substitute `node /absolute/path/to/notebooklm-mcp-fork/dist/index.js` to run this fork (see [Install](../README.md#install)). Every env var applies to both.

## Chrome fails to launch (macOS Tahoe / Windows exit 21)

Symptom: `Failed to launch chrome`, `chrome exited immediately`, `code 21`, `executable doesn't exist`.

Cause: System Chrome on macOS 26 (Tahoe) and certain Windows 11 setups crashes on the persistent profile launch.

Fix: Force the bundled Patchright Chromium.

```bash
BROWSER_CHANNEL=chromium npx notebooklm-mcp@latest
# or
NOTEBOOKLM_BROWSER_CHANNEL=chromium npx notebooklm-mcp@latest
```

The fallback is also auto-applied when launch errors match the known patterns, but setting the env var explicitly makes the choice deterministic.

## `ask_question` returns `ANSWER_PENDING`

NotebookLM had not finished when the wait ended (10 minutes by default). The answer is not lost: ask **exactly the same question** again with the returned `session_id`. It is collected, not asked twice, and costs no extra query. If nothing ever arrives, call `reset_session`.

To wait longer, pass `timeout_ms` (at most 1 800 000) or set `ANSWER_TIMEOUT_MS`. To see what NotebookLM is doing, pass `show_browser: true`.

## A call returns `BUSY`

Something else is using the browser in a way that cannot be shared: signing in, `cleanup_data`, switching between a visible and a hidden window, or all sessions are taken. Wait for it to finish, or stop a session with `close_session`.

## An HTTP client gets `401` or `403`, or the server refuses to start

- `Refusing to listen on … without a password`: set `NOTEBOOKLM_HTTP_TOKEN` when binding to anything but `127.0.0.1`.
- `401`: the client must send `Authorization: Bearer <token>`.
- `403`: the client reached the server under a name it does not know (a proxy, or `host.docker.internal`). Add that name to `NOTEBOOKLM_ALLOWED_HOSTS`.

## Session expired / repeated login prompts

Symptom: NotebookLM keeps redirecting to the login screen, or `get_health` reports `authenticated=false` after a previously successful login.

Workflow:

1. Close other programs that use this server's Chrome profile, such as a second MCP client.
2. `re_auth` to sign in afresh. The old login is replaced only once the new one has succeeded.
3. If `re_auth` fails repeatedly, run `cleanup_data` with the library preserved:
   ```json
   { "name": "cleanup_data", "arguments": { "confirm": false, "preserve_library": true } }
   ```
   Review the preview, then run again with `confirm: true`. Then `setup_auth`.

## WSL1

Symptom: Chrome refuses to launch under WSL1.

Fix: Upgrade to WSL2.

```powershell
wsl --set-default-version 2
wsl --set-version <distro> 2
```

WSL2 with WSLg (Windows 11 / Windows 10 22H2+) supports a real Chromium and works out of the box.

## Headless Linux server

Symptom: `setup_auth` fails on a server with no display because the login window cannot open.

Fix: Run the one-time setup under `xvfb-run`. After login the persistent Chrome profile lets every subsequent run go fully headless.

```bash
xvfb-run -a npx notebooklm-mcp@latest
# call setup_auth from your client, complete login, then exit
# from then on, run normally:
npx notebooklm-mcp@latest
```

## "Unknown resource: mcp://notebooklm"

Cause: A client used the wrong URI scheme.

Fix: The scheme is `notebooklm://`, not `mcp://`. Supported URIs:

- `notebooklm://library`
- `notebooklm://library/{id}`
- `notebooklm://metadata` (deprecated)

The error message in v2 lists the correct set.

## Orphan Chrome processes

Symptom: Chrome processes survive after the MCP server exits.

Two mechanisms cover this. A 5-second shutdown watchdog forces the exit if teardown stalls, and a stdio client that disconnects now shuts the server down: a client that goes away closes the pipe without sending a signal, so `stdin`'s `close`/`end` trigger the same graceful shutdown as SIGINT/SIGTERM. Before that, every MCP client restart or `/mcp` reconnect left the previous server — and its Chrome — running as an orphan.

If it still happens:

1. Kill the lingering Chromes manually.
2. Run `cleanup_data` with `preserve_library: true` to remove stale profile locks.
3. Restart the server.

## Profile lock / `ProcessSingleton` errors

Cause: Another Chrome owns the base profile.

Fix: The default `NOTEBOOK_PROFILE_STRATEGY=auto` falls back to an isolated per-instance profile. To force isolation always:

```bash
NOTEBOOK_PROFILE_STRATEGY=isolated npx notebooklm-mcp@latest
```

## Rate limit reached

Symptom: `NotebookLM rate limit reached (50 queries/day for free accounts)`.

Options:

- Use `re_auth` to switch to a different Google account.
- Use multi-account mode for a clean separation:
  ```bash
  NOTEBOOKLM_ACCOUNT=backup npx notebooklm-mcp@latest
  ```
- Wait until the daily quota resets.
- Upgrade to Google AI Pro/Ultra for higher limits.

## Typing a question takes too long

At most 4 seconds are spent typing a question; the rest is inserted at once. Lower `TYPING_MAX_MS`, or set `STEALTH_HUMAN_TYPING=false` to insert everything at once.

## Citations are empty for `source_format=footnotes`

The passages are read from the pop-up beside each citation number after the answer settles. At most 30 seconds are spent on this; citations beyond that list only the source name. If all of them are empty:

- The notebook may not have grounded sources for that question.
- The UI may have shifted — check the active selectors in `src/notebooklm/selectors.ts`.
- Run with `show_browser=true` and inspect the live page after the answer renders.

## Follow-up reminder is missing

In v2 the follow-up reminder appended to `ask_question` answers is off by default. Re-enable with:

```bash
NOTEBOOKLM_FOLLOW_UP_REMINDER=true npx notebooklm-mcp@latest
```

## AI marker breaks downstream parsing

The default answer text starts with `[AI-GENERATED via Gemini 2.5 (NotebookLM) — …]`. To return to the unprefixed answer, set:

```bash
NOTEBOOKLM_AI_MARKER=false npx notebooklm-mcp@latest
```

Or replace the prefix with your own:

```bash
NOTEBOOKLM_AI_MARKER_PREFIX="[notebooklm]" npx notebooklm-mcp@latest
```

The `_provenance` envelope on the result remains regardless.

## A tool call fails with "Invalid arguments"

Cause: arguments are validated against the tool's declared `inputSchema` before dispatch. A missing required argument, a wrong type, or a value outside an `enum` is refused with a message naming the offending field — this replaces the internal stack traces (and, for `add_notebook`, the half-empty library entries) those calls used to produce.

Fix: call `tools/list` and match the schema. Unknown extra properties are tolerated, so the problem is a missing or mistyped declared field, not an extra one.

## A tool call fails with "not available in the active profile"

Cause: the tool is outside the active profile, or is on the `disabled-tools` list. Filtering now applies to `tools/call`, not just `tools/list` — a hidden tool used to remain fully callable by name, which made the profile setting cosmetic.

Fix: check what is active and widen it.

```bash
npx notebooklm-mcp config get
npx notebooklm-mcp config set profile full
# or, per process:
NOTEBOOKLM_PROFILE=full npx notebooklm-mcp@latest
```

Note that `NOTEBOOKLM_DISABLED_TOOLS` is merged with the persisted list rather than replacing it, so a tool disabled in `settings.json` stays disabled even if the env var omits it. Use `config set disabled-tools` or `config reset` to change the persisted list.

## `setup_auth` seems to hang

Not a hang. `setup_auth` **blocks until the login completes**, for up to 10 minutes — it does not return when the window opens. Finish signing in in the browser window that appeared and the call returns on its own.

If the current login still works, the call returns at once and nothing changes. Otherwise the login happens in a separate profile; only when it has succeeded are live sessions closed and the old login replaced. Cancelling leaves everything as it was. While other calls are running it fails with `BUSY` instead of ending them.

## `report` Studio output returns "not yet implemented"

Working as intended. Eight of the nine Studio output types are implemented — `audio`, `video`, `infographic`, `slides` (download with `download_studio_output`) and `mindmap`, `datatable`, `quiz`, `flashcards` (read with `get_studio_output_content`). `report` is the exception: its three-dot menu offers "Export to Docs" / "Export to Sheets" rather than a browser download, so it belongs to neither kind and has no strategy registered.

## `get_studio_output_status` keeps returning `not_started`

Mid-generation status reporting is only partly reliable. The server remembers the generations **it** starts, per notebook and in every session, for 30 minutes, and it also looks for an in-progress tile in the page. A generation started elsewhere — the NotebookLM web UI, another process, or before a restart — can read as `not_started` until its tile appears.

Keep polling, roughly every 30 s. Do **not** re-trigger: a real generation takes several minutes (about 7 was measured live), and a second trigger can produce a duplicate.
