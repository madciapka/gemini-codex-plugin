# Development

This repo is a Codex-native plugin. Keep the surface simple:

- `.codex-plugin/plugin.json`
- `skills/gemini-delegation/SKILL.md`
- `scripts/gemini-codex.mjs`
- `prompts/`
- `policies/`
- `tests/`

Do not add Claude-style slash commands or MCP servers unless the product shape
actually needs them. For this plugin, the skill plus wrapper is the intended
interface.

## Marketplace install loop

The normal Codex product install path is the marketplace CLI:

```bash
codex plugin marketplace add madciapka/gemini-codex-plugin
codex plugin marketplace upgrade gemini-codex
```

For local development from this checkout:

```bash
codex plugin marketplace add .
codex plugin marketplace upgrade gemini-codex
```

The repo is a marketplace source because it contains
`.agents/plugins/marketplace.json`. That marketplace entry points at `path:
"."`, meaning the repository root is also the plugin root. The plugin manifest
is `.codex-plugin/plugin.json`.

## Test tiers

```bash
# Product/unit checks; no live Gemini API calls
npm run product:check

# Full live suite; real Gemini CLI/API calls
npm test
```

`product:check` covers:

- plugin manifest shape
- marketplace metadata
- parser helpers
- job state helpers
- policy regexes
- Codex sandbox failure path

`npm test` additionally covers:

- setup/auth through the real Gemini CLI
- foreground read-only task
- rescue
- background jobs
- stream-json jobs
- review and adversarial review paths
- tail/result/cancel lifecycle

## Packaging check

Use a temp npm cache if the local npm cache has ownership issues:

```bash
npm_config_cache=/tmp/npm-cache-gemini-codex npm pack --dry-run
```

The tarball should include plugin runtime files and docs, but not tests.

Expected high-level contents:

- `.codex-plugin/plugin.json`
- `README.md`
- `LICENSE`
- `docs/`
- `skills/`
- `scripts/`
- `prompts/`
- `policies/`

## Release checklist

1. `npm run product:check`
2. `npm test`
3. `npm_config_cache=/tmp/npm-cache-gemini-codex npm pack --dry-run`
4. Confirm the README "Current verified state" is still true.
5. Confirm `.agents/plugins/marketplace.json` uses `authentication: "ON_USE"`.
