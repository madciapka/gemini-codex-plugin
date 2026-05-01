import { strict as assert } from "node:assert";
import {
  parseGeminiJsonResult,
  consumeStreamLines,
  extractStreamJsonResponse,
  buildGeminiArgs,
  DEFAULT_GEMINI_TIMEOUT_MS,
  DEFAULT_GEMINI_SETUP_TIMEOUT_MS,
  parseTimeoutMs,
  resolveGeminiTimeoutMs,
  resolveGeminiSetupTimeoutMs,
  checkGeminiCliCompatibility,
  classifyGeminiFailure,
  getCodexRuntimeInfo,
  buildCodexSandboxBlockedAuth,
  assertGeminiCallableFromRuntime
} from "../../scripts/lib/gemini.mjs";

export default function (t) {
  t.test("parseGeminiJsonResult skips deprecation prefix", () => {
    const stdout = `Warning: --allowed-tools is deprecated\n{"session_id":"abc","response":"hello","stats":{"models":{"gemini-3.1-pro-preview":{"api":{"totalLatencyMs":1234},"tokens":{"input":10,"candidates":2,"total":15,"cached":0,"thoughts":3}}}}}`;
    const parsed = parseGeminiJsonResult(stdout);
    assert.equal(parsed.sessionId, "abc");
    assert.equal(parsed.response, "hello");
    assert.equal(parsed.model, "gemini-3.1-pro-preview");
    assert.equal(parsed.usage.input, 10);
    assert.equal(parsed.usage.output, 2);
    assert.equal(parsed.usage.total, 15);
    assert.equal(parsed.usage.thoughts, 3);
    assert.equal(parsed.durationMs, 1234);
  });

  t.test("buildGeminiArgs does not select a model by default", () => {
    const args = buildGeminiArgs({ outputFormat: "json", approvalMode: "plan", sandbox: true });
    assert.deepEqual(args, ["-o", "json", "--approval-mode", "plan", "-s"]);
    assert.equal(args.includes("-m"), false);
  });

  t.test("buildGeminiArgs passes model only when explicitly supplied", () => {
    const args = buildGeminiArgs({ model: "gemini-example", outputFormat: "text" });
    assert.deepEqual(args, ["-o", "text", "-m", "gemini-example"]);
  });

  t.test("parseGeminiJsonResult returns null for non-JSON output", () => {
    assert.equal(parseGeminiJsonResult("not json at all"), null);
    assert.equal(parseGeminiJsonResult(""), null);
  });

  t.test("parseGeminiJsonResult handles missing stats gracefully", () => {
    const parsed = parseGeminiJsonResult(`{"session_id":"x","response":"r"}`);
    assert.equal(parsed.response, "r");
    assert.equal(parsed.usage, null);
    assert.equal(parsed.model, null);
  });

  t.test("parseGeminiJsonResult surfaces error field", () => {
    const parsed = parseGeminiJsonResult(`{"error":{"message":"boom"}}`);
    assert.equal(parsed.error.message, "boom");
  });

  t.test("consumeStreamLines parses NDJSON events and keeps remainder", () => {
    const buffer = `{"type":"init","session_id":"a"}\n{"type":"message","content":"hi"}\n{"type":"par`;
    const { events, remainder, noise } = consumeStreamLines(buffer);
    assert.equal(events.length, 2);
    assert.equal(events[0].type, "init");
    assert.equal(events[1].content, "hi");
    assert.equal(remainder, `{"type":"par`);
    assert.equal(noise.length, 0);
  });

  t.test("consumeStreamLines collects unparseable lines as noise", () => {
    const buffer = `not json\n{"type":"ok"}\n`;
    const { events, noise } = consumeStreamLines(buffer);
    assert.equal(events.length, 1);
    assert.deepEqual(noise, ["not json"]);
  });

  t.test("consumeStreamLines handles empty buffer", () => {
    const { events, remainder, noise } = consumeStreamLines("");
    assert.equal(events.length, 0);
    assert.equal(remainder, "");
    assert.equal(noise.length, 0);
  });

  t.test("parseGeminiJsonResult skips a leading {error}-shaped warning before the real envelope", () => {
    // Regression: a noise object like `{error: ignored}` must not poison parsing.
    // The real envelope follows; the parser must keep walking after a parse failure.
    const stdout = `Note: {ignore} this {weird literal}\n{"session_id":"s","response":"real","stats":{}}`;
    const parsed = parseGeminiJsonResult(stdout);
    assert.ok(parsed, "parser should fall through to real envelope");
    assert.equal(parsed.response, "real");
  });

  t.test("extractStreamJsonResponse returns the complete-event response", () => {
    const text = [
      `{"type":"init","session_id":"a"}`,
      `{"type":"message","content":"hello "}`,
      `{"type":"message","content":"world"}`,
      `{"type":"complete","response":"hello world"}`
    ].join("\n");
    const result = extractStreamJsonResponse(text);
    assert.equal(result.response, "hello world");
    assert.equal(result.events.length, 4);
  });

  t.test("extractStreamJsonResponse falls back to concatenated messages when no complete event", () => {
    const text = `{"type":"init"}\n{"type":"message","content":"foo"}\n{"type":"message","content":"bar"}`;
    const result = extractStreamJsonResponse(text);
    assert.equal(result.response, "foobar");
  });

  t.test("extractStreamJsonResponse returns null for empty input", () => {
    assert.equal(extractStreamJsonResponse(""), null);
    assert.equal(extractStreamJsonResponse("not json\n"), null);
  });

  t.test("timeout helpers default to publication runtime values and allow disabling", () => {
    const oldTimeout = process.env.GEMINI_CODEX_TIMEOUT_MS;
    const oldSetup = process.env.GEMINI_CODEX_SETUP_TIMEOUT_MS;
    try {
      delete process.env.GEMINI_CODEX_TIMEOUT_MS;
      delete process.env.GEMINI_CODEX_SETUP_TIMEOUT_MS;
      assert.equal(resolveGeminiTimeoutMs(undefined), DEFAULT_GEMINI_TIMEOUT_MS);
      assert.equal(resolveGeminiSetupTimeoutMs(undefined), DEFAULT_GEMINI_SETUP_TIMEOUT_MS);
      assert.equal(parseTimeoutMs("0", 123), 0, "0 disables wrapper timeout");
      assert.equal(parseTimeoutMs("600001", 123), 600001);
      assert.equal(parseTimeoutMs("not-a-number", 123), 123);
      assert.equal(parseTimeoutMs("-1", 123), 123);
    } finally {
      if (oldTimeout === undefined) delete process.env.GEMINI_CODEX_TIMEOUT_MS;
      else process.env.GEMINI_CODEX_TIMEOUT_MS = oldTimeout;
      if (oldSetup === undefined) delete process.env.GEMINI_CODEX_SETUP_TIMEOUT_MS;
      else process.env.GEMINI_CODEX_SETUP_TIMEOUT_MS = oldSetup;
    }
  });

  t.test("Gemini CLI compatibility check is warning-only", () => {
    assert.equal(checkGeminiCliCompatibility("0.38.2").status, "tested");
    const untested = checkGeminiCliCompatibility("0.39.0");
    assert.equal(untested.status, "untested");
    assert.match(untested.message, /outside the live-tested/);
    const unknown = checkGeminiCliCompatibility("Gemini CLI dev build");
    assert.equal(unknown.status, "unknown");
    assert.match(unknown.message, /Could not parse/);
  });

  t.test("classifyGeminiFailure recognizes interactive auth prompt quirk", () => {
    const failure = classifyGeminiFailure(
      "Opening authentication page in your browser. Do you want to continue? [Y/n]:\nspawnSync gemini ETIMEDOUT"
    );
    assert.equal(failure.requiresInteractiveLogin, true);
    assert.equal(failure.isAuthError, true);
    assert.equal(failure.isTimeout, true);
    assert.equal(failure.isCapacityError, false);
  });

  t.test("classifyGeminiFailure recognizes capacity as non-auth failure", () => {
    const failure = classifyGeminiFailure("Attempt failed with status 429: MODEL_CAPACITY_EXHAUSTED RESOURCE_EXHAUSTED");
    assert.equal(failure.isCapacityError, true);
    assert.equal(failure.isAuthError, false);
    assert.equal(failure.requiresInteractiveLogin, false);
  });

  t.test("Codex runtime detection flags active sandbox with disabled network", () => {
    const runtime = getCodexRuntimeInfo({
      CODEX_SHELL: "1",
      CODEX_SANDBOX: "seatbelt",
      CODEX_SANDBOX_NETWORK_DISABLED: "1",
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Codex Desktop"
    });
    assert.equal(runtime.inCodex, true);
    assert.equal(runtime.sandboxActive, true);
    assert.equal(runtime.networkDisabled, true);
    assert.equal(runtime.liveGeminiBlocked, true);
  });

  t.test("Codex network-disabled flag alone does not block trusted execution", () => {
    const runtime = getCodexRuntimeInfo({
      CODEX_SHELL: "1",
      CODEX_SANDBOX_NETWORK_DISABLED: "1",
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Codex Desktop"
    });
    assert.equal(runtime.inCodex, true);
    assert.equal(runtime.sandboxActive, false);
    assert.equal(runtime.liveGeminiBlocked, false);
    assert.doesNotThrow(() => assertGeminiCallableFromRuntime(runtime));
  });

  t.test("blocked Codex runtime produces fast setup auth result and command error", () => {
    const runtime = getCodexRuntimeInfo({
      CODEX_SHELL: "1",
      CODEX_SANDBOX: "seatbelt",
      CODEX_SANDBOX_NETWORK_DISABLED: "1"
    });
    const auth = buildCodexSandboxBlockedAuth(runtime);
    assert.equal(auth.authenticated, false);
    assert.equal(auth.skipped, true);
    assert.equal(auth.blockedByCodexSandbox, true);
    assert.match(auth.error, /approved\/trusted command outside the sandbox/);
    assert.throws(() => assertGeminiCallableFromRuntime(runtime), /active Codex sandbox/);
  });
}
