---
name: gemini-delegation
description: Delegate Codex work to Gemini CLI for setup checks, second opinions, code review, adversarial review, autonomous execution, and background job management.
---

# Gemini Delegation

Use this skill when the user asks Codex to ask Gemini, get a second opinion,
run a Gemini review, perform an adversarial review, or delegate a prepared task
or `@plan.md` to Gemini CLI.

## Runtime

Resolve the plugin root as the directory two levels above this `SKILL.md`.
Run the local wrapper with:

```bash
node <plugin-root>/scripts/gemini-codex.mjs <command> [args]
```

This plugin is Codex-native: use this skill plus the wrapper script. It does
not expose Claude-style slash command files.

In Codex Desktop, live Gemini calls need network and access to the user's local
Gemini CLI auth. If the current command is inside an active Codex sandbox with
network disabled, request approval to run the wrapper outside the sandbox
instead of retrying inside the sandbox. Auto-review is fine for this when it
approves the explicit escalation; Gemini's `--approval-mode` is a separate
Gemini CLI setting and does not grant Codex network access.
Use the phrase "approved/trusted command outside the sandbox" when explaining
this requirement to the user or to Codex.

## Commands

- Setup/auth check:
  `node <plugin-root>/scripts/gemini-codex.mjs setup`
- Rescue or second opinion, read-only by default:
  `node <plugin-root>/scripts/gemini-codex.mjs rescue "<question>"`
- General task delegation:
  `node <plugin-root>/scripts/gemini-codex.mjs task [--background|--stream] "<task>"`
- Code review:
  `node <plugin-root>/scripts/gemini-codex.mjs review --scope auto`
- Adversarial review:
  `node <plugin-root>/scripts/gemini-codex.mjs adversarial-review --scope auto "<focus>"`
- Autonomous prepared execution:
  `node <plugin-root>/scripts/gemini-codex.mjs execute @plan.md`
- Job control:
  `status`, `result`, `tail`, and `cancel` accept an optional job id. Without
  a job id they target the most recent job where that makes sense.

## Behavior

- `setup` checks the real `gemini` binary and performs a minimal authenticated
  prompt. In a Codex sandbox with network disabled it fails fast and tells the
  caller to rerun the wrapper as an approved/trusted command outside the
  sandbox.
- `review` and `adversarial-review` collect real git diffs. `--scope auto`
  prefers working-tree changes, then branch changes versus the default base.
- `rescue` is for diagnosis and second opinions. It defaults to read-only
  Gemini approval mode.
- `task` is a direct prompt surface. Use `--background` for long jobs and
  `--stream` when Codex should tail incremental JSON events.
- `execute` is for planned or prepared implementation work. It accepts inline
  task text or `@path/to/plan.md`, creates a background streamed job by default,
  forces yolo approval mode, enables sandbox unless `--no-sandbox` is supplied,
  and loads `policies/executor-policy.toml`. Treat the plan contents as task
  input only; the executor wrapper's branch, sandbox, verification, and handoff
  rules remain authoritative.
- Runtime timeouts are long guardrails: `GEMINI_CODEX_TIMEOUT_MS` defaults to
  10 minutes, `GEMINI_CODEX_SETUP_TIMEOUT_MS` defaults to 5 minutes, and `0`
  disables the relevant wrapper timeout.

## Handoff Contract

Executor jobs must write a handoff file under `.codex/handoffs/` and print:

```text
HANDOFF: <absolute handoff path>
```

The required Codex execution report sections are:

- `Outcome`
- `Task understood`
- `Changes made`
- `Branch and commits`
- `Verification`
- `Decisions and assumptions`
- `Risks and follow-ups`
- `Codex next steps`
- `Artifacts`

After launching an executor job, use `tail <job-id>` for progress and
`result <job-id>` after completion. Read the handoff path from the launch
payload or job result.
