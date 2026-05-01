import { execFileSync, spawn } from "node:child_process";
import { terminateProcessTree } from "./process.mjs";

const GEMINI_BINARY = "gemini";
export const DEFAULT_GEMINI_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_GEMINI_SETUP_TIMEOUT_MS = 5 * 60 * 1000;
export const TESTED_GEMINI_CLI_VERSION_RANGE = "0.38.x";
export const CODEX_SANDBOX_BLOCKED_MESSAGE = [
  "Gemini live calls are blocked by the active Codex sandbox: network access is disabled for this command.",
  "Run the wrapper as an approved/trusted command outside the sandbox, then retry.",
  "This is separate from Gemini's own --approval-mode setting."
].join(" ");

export function parseTimeoutMs(value, fallbackMs) {
  if (value === undefined || value === null || value === "") return fallbackMs;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallbackMs;
  return Math.trunc(n);
}

export function resolveGeminiTimeoutMs(value = process.env.GEMINI_CODEX_TIMEOUT_MS) {
  return parseTimeoutMs(value, DEFAULT_GEMINI_TIMEOUT_MS);
}

export function resolveGeminiSetupTimeoutMs(value = process.env.GEMINI_CODEX_SETUP_TIMEOUT_MS) {
  return parseTimeoutMs(
    value ?? process.env.GEMINI_CODEX_TIMEOUT_MS,
    DEFAULT_GEMINI_SETUP_TIMEOUT_MS
  );
}

export function getCodexRuntimeInfo(env = process.env) {
  const originator = env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE ?? null;
  const sandbox = env.CODEX_SANDBOX || null;
  const networkDisabled = env.CODEX_SANDBOX_NETWORK_DISABLED === "1";
  const inCodex = (
    env.CODEX_SHELL === "1"
    || Boolean(env.CODEX_THREAD_ID)
    || /codex/i.test(originator ?? "")
  );
  const sandboxActive = Boolean(sandbox);
  return {
    inCodex,
    originator,
    sandbox,
    sandboxActive,
    networkDisabled,
    liveGeminiBlocked: Boolean(inCodex && sandboxActive && networkDisabled)
  };
}

export function buildCodexSandboxBlockedAuth(runtime = getCodexRuntimeInfo()) {
  return {
    authenticated: false,
    apiReachable: false,
    skipped: true,
    blockedByCodexSandbox: true,
    isAuthError: false,
    isCapacityError: false,
    isTimeout: false,
    requiresInteractiveLogin: false,
    runtime,
    error: CODEX_SANDBOX_BLOCKED_MESSAGE
  };
}

export function assertGeminiCallableFromRuntime(runtime = getCodexRuntimeInfo()) {
  if (runtime.liveGeminiBlocked) {
    throw new Error(CODEX_SANDBOX_BLOCKED_MESSAGE);
  }
}

function parseVersionNumber(version) {
  const match = String(version ?? "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    raw: match[0],
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3])
  };
}

export function checkGeminiCliCompatibility(version) {
  const parsed = parseVersionNumber(version);
  if (!parsed) {
    return {
      status: "unknown",
      testedRange: TESTED_GEMINI_CLI_VERSION_RANGE,
      message: `Could not parse Gemini CLI version. This plugin has been live-tested with ${TESTED_GEMINI_CLI_VERSION_RANGE}.`
    };
  }
  if (parsed.major === 0 && parsed.minor === 38) {
    return {
      status: "tested",
      testedRange: TESTED_GEMINI_CLI_VERSION_RANGE,
      message: null
    };
  }
  return {
    status: "untested",
    testedRange: TESTED_GEMINI_CLI_VERSION_RANGE,
    message: `Installed Gemini CLI ${parsed.raw} is outside the live-tested ${TESTED_GEMINI_CLI_VERSION_RANGE} range; continue, but run the live test suite before publishing.`
  };
}

export function getGeminiAvailability(cwd) {
  try {
    const version = execFileSync(GEMINI_BINARY, ["--version"], {
      cwd,
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    return { available: true, version, compatibility: checkGeminiCliCompatibility(version) };
  } catch {
    return { available: false, version: null, compatibility: null };
  }
}

export function classifyGeminiFailure(details) {
  const lower = String(details ?? "").toLowerCase();
  const isCapacityError = /MODEL_CAPACITY_EXHAUSTED|RESOURCE_EXHAUSTED|No capacity|status 429|code.?: 429/i.test(details);
  const isTimeout = /ETIMEDOUT|timed out/i.test(details);
  const requiresInteractiveLogin = (
    lower.includes("opening authentication page")
    || lower.includes("do you want to continue")
    || lower.includes("browser login")
  );
  const isAuthError = !isCapacityError && (
    requiresInteractiveLogin
    || lower.includes("auth")
    || lower.includes("credential")
    || lower.includes("login")
    || lower.includes("api key")
  );
  return { isAuthError, isCapacityError, isTimeout, requiresInteractiveLogin };
}

export function getGeminiAuthStatus(cwd) {
  const timeout = resolveGeminiSetupTimeoutMs();
  try {
    const result = execFileSync(GEMINI_BINARY, ["-p", "respond with exactly: ok", "-o", "text"], {
      cwd,
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "pipe"]
    });
    return { authenticated: true, apiReachable: true, output: result.trim() };
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr) : "";
    const stdout = error.stdout ? String(error.stdout) : "";
    const details = [stderr, stdout, error.message].filter(Boolean).join("\n");
    const failure = classifyGeminiFailure(details);
    return {
      authenticated: failure.isCapacityError,
      apiReachable: failure.isCapacityError,
      ...failure,
      error: details
    };
  }
}

export function buildGeminiArgs({ model, approvalMode, sandbox, outputFormat, policyPaths } = {}) {
  const args = [];
  if (outputFormat) {
    args.push("-o", outputFormat);
  }
  if (model) {
    args.push("-m", model);
  }
  if (approvalMode) {
    args.push("--approval-mode", approvalMode);
  }
  if (sandbox) {
    args.push("-s");
  }
  if (Array.isArray(policyPaths)) {
    for (const p of policyPaths) {
      if (p) args.push("--policy", p);
    }
  }
  return args;
}

// Gemini sometimes prefixes JSON output with deprecation warnings or other
// noise that may itself contain balanced `{...}`. Walk the buffer, try every
// balanced object as JSON, and return the first one that parses cleanly.
function extractFirstJsonObject(text) {
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("{", cursor);
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escape = false;
    let matched = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (escape) { escape = false; continue; }
      if (ch === "\\" && inString) { escape = true; continue; }
      if (ch === "\"") { inString = !inString; continue; }
      if (inString) continue;
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) { matched = i; break; }
      }
    }
    if (matched < 0) return null;
    try {
      return JSON.parse(text.slice(start, matched + 1));
    } catch {
      cursor = start + 1;
    }
  }
  return null;
}

export function parseGeminiJsonResult(stdout) {
  const parsed = extractFirstJsonObject(stdout);
  if (!parsed) return null;
  const modelEntry = parsed.stats?.models ? Object.entries(parsed.stats.models)[0] : null;
  const modelName = modelEntry?.[0] ?? null;
  const tokens = modelEntry?.[1]?.tokens ?? null;
  const api = modelEntry?.[1]?.api ?? null;
  return {
    sessionId: parsed.session_id ?? null,
    response: parsed.response ?? "",
    error: parsed.error ?? null,
    model: modelName,
    usage: tokens
      ? {
          input: tokens.input ?? null,
          output: tokens.candidates ?? null,
          thoughts: tokens.thoughts ?? null,
          total: tokens.total ?? null,
          cached: tokens.cached ?? null
        }
      : null,
    durationMs: api?.totalLatencyMs ?? null,
    raw: parsed
  };
}

// Pulls the final user-facing response out of a stream-json log/buffer.
// Prefers an event with `type === "complete"` carrying a `response` field,
// otherwise falls back to concatenated `message` content.
export function extractStreamJsonResponse(text) {
  const events = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try { events.push(JSON.parse(trimmed)); } catch { /* skip noise */ }
  }
  if (events.length === 0) return null;
  const complete = events.find((e) => e.type === "complete" && typeof e.response === "string");
  if (complete) return { response: complete.response, events };
  const messages = events
    .filter((e) => e.type === "message" && (typeof e.content === "string" || typeof e.text === "string"))
    .map((e) => e.content ?? e.text);
  if (messages.length > 0) return { response: messages.join(""), events };
  return { response: "", events };
}

// Splits a buffer into complete NDJSON lines, returning parsed events plus the
// remainder. Skips blank lines and unparseable lines (yields them as `noise`).
export function consumeStreamLines(buffer) {
  const events = [];
  const noise = [];
  let cursor = 0;
  while (true) {
    const newline = buffer.indexOf("\n", cursor);
    if (newline < 0) break;
    const line = buffer.slice(cursor, newline).trim();
    cursor = newline + 1;
    if (!line) continue;
    if (line.startsWith("{")) {
      try {
        events.push(JSON.parse(line));
        continue;
      } catch {
        // fall through to noise
      }
    }
    noise.push(line);
  }
  return { events, noise, remainder: buffer.slice(cursor) };
}

export function runGeminiHeadless(options = {}) {
  const outputFormat = options.outputFormat ?? "text";
  return new Promise((resolve, reject) => {
    const timeoutMs = resolveGeminiTimeoutMs(options.timeoutMs);
    const args = buildGeminiArgs({
      model: options.model ?? null,
      approvalMode: options.approvalMode ?? "auto_edit",
      sandbox: options.sandbox ?? false,
      outputFormat,
      policyPaths: options.policyPaths ?? null
    });

    const child = spawn(GEMINI_BINARY, args, {
      cwd: options.cwd ?? process.cwd(),
      env: process.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"]
    });

    let settled = false;
    let timedOut = false;
    let killTimer = null;
    let timer = null;
    child.stdin.write(options.prompt);
    child.stdin.end();

    let stdout = "";
    let stderr = "";
    let streamBuffer = "";

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (outputFormat === "stream-json" && options.onStreamEvent) {
        streamBuffer += text;
        const { events, remainder } = consumeStreamLines(streamBuffer);
        streamBuffer = remainder;
        for (const event of events) options.onStreamEvent(event);
      } else if (options.onProgress) {
        options.onProgress(text);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(new Error(`Failed to spawn gemini: ${error.message}`));
    });

    timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          stderr += `\nGemini timed out after ${timeoutMs}ms.`;
          const termination = terminateProcessTree(child.pid);
          killTimer = termination.forceTimer;
        }, timeoutMs)
      : null;

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const result = {
        status: code === 0 && !timedOut ? "completed" : "failed",
        exitCode: code,
        stdout: stdout.trimEnd(),
        stderr: stderr.trimEnd(),
        pid: child.pid,
        outputFormat,
        timedOut
      };
      if (outputFormat === "json") {
        result.parsed = parseGeminiJsonResult(stdout);
      }
      resolve(result);
    });
  });
}
