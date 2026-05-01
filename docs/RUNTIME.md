# Runtime Notes

This plugin is deliberately thin around Gemini auth and model routing. It uses
the local `gemini` CLI as the source of truth.

## Gemini CLI ownership

The wrapper does not manage:

- Gemini login
- account choice
- model routing
- API quota
- browser-based login prompts

Run Gemini once in a normal terminal before using the plugin:

```bash
gemini
```

Then verify the plugin wrapper:

```bash
node scripts/gemini-codex.mjs setup
```

## Codex sandbox boundary

Codex sandboxing is separate from Gemini's own `--approval-mode`.

If Codex runs the wrapper inside an active sandbox with network disabled, live
Gemini calls cannot work. In that state, Gemini CLI may try to open a browser
login prompt even when your normal terminal is already authenticated.

The wrapper detects this runtime shape:

- `CODEX_SANDBOX` is set
- `CODEX_SANDBOX_NETWORK_DISABLED=1`
- the process is running under Codex

When detected, `setup` returns a structured `blockedByCodexSandbox` result, and
live commands fail fast with a clear message. This is expected product behavior:
it keeps the plugin from looking broken or hanging for minutes.

## Marketplace policy

The repository is a Codex marketplace source. Its marketplace entry lives at
`.agents/plugins/marketplace.json`:

```json
{
  "name": "gemini-codex-plugin",
  "source": {
    "source": "local",
    "path": "."
  },
  "policy": {
    "installation": "AVAILABLE",
    "authentication": "ON_USE"
  },
  "category": "Coding"
}
```

`ON_USE` is the important bit. It tells Codex that the plugin's trust/auth
boundary happens when Gemini is actually invoked, not merely when the plugin is
installed.

## Timeout policy

Timeouts are guardrails for stuck processes, not impatience logic:

- `GEMINI_CODEX_TIMEOUT_MS=600000` for foreground/background Gemini calls
- `GEMINI_CODEX_SETUP_TIMEOUT_MS=300000` for setup/auth probes
- Set either value to `0` to disable that wrapper timeout

## Gemini capacity errors

Gemini CLI's default route can emit transient capacity errors such as HTTP 429
before succeeding after internal retries. The wrapper does not choose a model by
default. If logs mention `gemini-3.1-pro-preview` or another model, that came
from Gemini CLI config/routing unless `--model <model>` was explicitly passed.
