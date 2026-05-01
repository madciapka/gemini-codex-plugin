# Gemini Codex plugin tests

The primary test path is live. It uses the real Gemini CLI, real auth, and real
model calls:

```bash
npm test
```

The runner also has helper regression tests for local parsing, job state, and
git diff collection. They are not a substitute for the live test path:

```bash
npm run test:unit
```

## Live coverage

`tests/e2e/runtime.test.mjs` drives the real `gemini` binary against the real
API. These cases are tagged `live`; `npm test` opts into that tag.

- **setup probe** — confirms gemini is installed and authenticated; this is a fail-fast live gate.
- **foreground task `--read-only` `--json`** — verifies JSON envelope, parsed response, token usage, model name.
- **rescue** — exercises the second-opinion prompt through the real CLI.
- **background task** — wrapper writes log + state, heartbeat appears, status reaches `completed`, `result` returns Gemini's reply.
- **background `--stream`** — `events.jsonl` receives stream-json events, includes `init` or `message` types, completes.
- **review on a working-tree diff** — picks up edits, runs review, returns findings.
- **review on this plugin's own code** — copies the plugin implementation into a temp repo and asks Gemini to review it.
- **review on a clean repo** — short-circuits with "Nothing to review."
- **tail on a background job** — waits for terminal status instead of exiting on the first state file write.
- **result on a streamed job** — returns the final stream-json response instead of an empty init event.
- **cancel** — terminates a running background job, marks it cancelled in the index.

## Cost / quota notes for the live tier

- Every live test issues 0-1 Gemini calls with small prompts. Expect roughly 10 real calls per full live run.
- Use `--read-only` everywhere except where the test explicitly needs writes (none currently do).
- If you hit a 429/`MODEL_CAPACITY_EXHAUSTED`, wait and retry. Gemini's default route can retry internally, so the live harness gives calls several minutes before declaring a wrapper timeout.
- Tests use temp directories under `$TMPDIR`; nothing is written into the real workspace's `.codex/gemini/`.

## Adding new e2e cases

Follow this checklist when adding a live test:

1. Use minimal prompts (under ~50 response tokens).
2. Default to `--read-only` unless you're specifically testing write behaviour.
3. Tag with `LIVE` (the `{ tags: ["live"] }` bag).
4. Wait on state files / artifacts, never on hard-coded sleeps for completion.
5. Use `makeRepo()` for tests that need a git working tree.
6. If the test must write to disk, scope it to a `mkdtempSync` directory.

## Known flaky scenarios

- **Streaming events count** — Gemini sometimes coalesces a short response into a single `init` + `message` pair instead of multiple chunks. The test asserts presence of either, not a count.
- **Cancel timing** — if the background child hasn't spawned yet when `cancel` runs, the kill is a no-op. The test waits 1.5 s before cancelling; bump that if it flakes locally.
