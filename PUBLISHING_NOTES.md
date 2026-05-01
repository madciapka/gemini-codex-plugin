# Publishing Notes

Open questions and follow-up tasks before treating this as publishable.

## Resolved In Current Hardening Pass

- Timeout policy: keep wrapper timeouts, but make them long guardrails (`600000ms` calls, `300000ms` setup) and document `0` as the opt-out. The timeout is for stuck processes, not for second-guessing Gemini routing.
- Codex plugin shape: keep `.codex-plugin/plugin.json`, `skills/`, `scripts/`, `prompts/`, `policies/`, and tests. This is the Codex-native surface.
- Invocation UX: do not port Claude-style slash commands for now. Codex uses the skill trigger plus deterministic wrapper script.
- Gemini CLI version drift: setup now reports a warning when the installed CLI is outside the live-tested `0.38.x` range.
- Policy hardening: added evasion tests for common command composition and documented regex/policy limits.
- Process lifecycle: foreground/background timeouts and cancel now target process groups, and background state records the detached Gemini child PID.
- Prompt injection: executor prompt now treats inline tasks and `@plan.md` contents as untrusted task content beneath the wrapper rules.
- Codex Desktop access quirk: restricted execution can make Gemini CLI ask for interactive browser auth, while full-access execution reached the Gemini API with the same CLI/version and then reported model capacity errors. Setup now distinguishes interactive login from authenticated-but-capacity-limited.

## Still Worth Rechecking

- Split `scripts/gemini-codex.mjs` into smaller command modules if the project grows.
- Lean usage: on a second isolated review, is the plugin effective and lightweight enough, or is the runtime/docs surface too heavy?
- Run another full live suite after any publish-facing metadata changes.
- Real-life Gemini health comparison: run the same small prompts through this plugin in Codex CLI, Codex Desktop, and the existing Claude Code plugin in a pure terminal. The repeated 429s seen from Codex are higher than expected from normal Claude-plugin experience, so do not assume they represent general Gemini platform health until side-by-side calls confirm it.

## Current Known State

- Installed locally as `gemini-codex-plugin@local-dev` through a local Codex marketplace.
- Full live suite passed once: `70 passed · 0 failed · 0 skipped`.
- Gemini CLI default/auto routing can emit transient 429/capacity errors, including for `gemini-3.1-pro-preview` when the user's config is `auto-gemini-3`; the plugin does not pass `--model` unless the user explicitly supplies it.
