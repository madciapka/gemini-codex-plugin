#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
  getGeminiAvailability,
  getGeminiAuthStatus,
  getCodexRuntimeInfo,
  buildCodexSandboxBlockedAuth,
  assertGeminiCallableFromRuntime,
  buildGeminiArgs,
  runGeminiHeadless,
  parseGeminiJsonResult,
  extractStreamJsonResponse,
  resolveGeminiTimeoutMs
} from "./lib/gemini.mjs";
import {
  ensureGitRepository,
  resolveReviewTarget,
  collectReviewContext,
  getChangedFiles,
  collectFileDiff
} from "./lib/git.mjs";
import { terminateAnyProcessTargets } from "./lib/process.mjs";
import {
  renderSetupReport,
  renderTaskResult,
  renderReviewResult,
  renderStatusReport,
  renderJobStatusReport,
  renderStoredJobResult,
  renderCancelReport,
  renderQueuedLaunch
} from "./lib/render.mjs";
import {
  generateJobId,
  writeJobFile,
  upsertJob,
  pruneJobs
} from "./lib/state.mjs";
import {
  resolveCancelableJob,
  resolveResultJob,
  buildStatusSnapshot,
  enrichJobStatus
} from "./lib/job-control.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import { resolveApprovalMode } from "./lib/approval.mjs";
import {
  renderExecutorEnvelope,
  resolveTaskInput,
  validatePlanPath,
  buildHandoffPath,
  jobIdToShort,
  validateHandoffMarker
} from "./lib/executor.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
// Soft cap on prompt size sent to Gemini. Gemini accepts ~1M tokens of
// context, but oversized diffs still produce muddled reviews; chunk per file
// once we cross this threshold.
const MAX_REVIEW_DIFF_BYTES = 600_000;
const PER_FILE_DIFF_BYTES = 200_000;

function printUsage() {
  console.log([
    "Usage:",
    "  gemini-codex.mjs setup [--json]",
    "  gemini-codex.mjs task [--background|--stream] [--model <model>] [--read-only|--yolo|--sandbox] [prompt]",
    "  gemini-codex.mjs rescue [--background|--stream] [--model <model>] [prompt]",
    "  gemini-codex.mjs execute [--no-sandbox] [--model <model>] [--wait] (<task> | @path/to/plan.md)",
    "  gemini-codex.mjs review [--base <ref>] [--scope auto|working-tree|branch]",
    "  gemini-codex.mjs adversarial-review [--base <ref>] [--scope auto|working-tree|branch] [focus ...]",
    "  gemini-codex.mjs status [job-id] [--all] [--prune]",
    "  gemini-codex.mjs result [job-id]",
    "  gemini-codex.mjs tail [job-id]",
    "  gemini-codex.mjs cancel [job-id]"
  ].join("\n"));
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) return [];
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: { C: "cwd", ...(config.aliasMap ?? {}) }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(typeof value === "string" ? value : JSON.stringify(value, null, 2));
  }
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) return "";
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

function nowIso() {
  return new Date().toISOString();
}

function readJsonFile(file) {
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function loadPromptTemplate(name) {
  const templatePath = path.join(ROOT_DIR, "prompts", `${name}.md`);
  return fs.readFileSync(templatePath, "utf8");
}

function interpolateTemplate(template, vars) {
  return String(template).replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match;
  });
}

// ─── Setup ───

function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const runtime = getCodexRuntimeInfo();
  const gemini = getGeminiAvailability(cwd);
  const auth = gemini.available
    ? (runtime.liveGeminiBlocked ? buildCodexSandboxBlockedAuth(runtime) : getGeminiAuthStatus(cwd))
    : { authenticated: false };

  const nextSteps = [];
  if (!gemini.available) {
    nextSteps.push("Install Gemini CLI: `npm install -g @google/gemini-cli` or `brew install gemini-cli` — see https://github.com/google-gemini/gemini-cli for details.");
  }
  if (gemini.compatibility?.status && gemini.compatibility.status !== "tested") {
    nextSteps.push("Run the live test suite (`npm test`) before publishing with this Gemini CLI version.");
  }
  if (gemini.available) {
    if (auth.blockedByCodexSandbox) {
      nextSteps.push("Codex is running this command inside an active sandbox with network disabled. Ask Codex to rerun the Gemini wrapper as an approved/trusted command outside the sandbox; auto-review can approve that explicit escalation.");
    } else if (auth.isCapacityError) {
      nextSteps.push("Gemini CLI reached the API with local credentials, but its configured default/auto route returned capacity/rate-limit errors. The plugin did not select a model for this probe; retry later or adjust Gemini CLI routing only if you explicitly want a different route.");
    } else if (!auth.authenticated && auth.requiresInteractiveLogin) {
      nextSteps.push("Gemini CLI tried to open an interactive browser login from the Codex process. Run `gemini` in a normal terminal for this same OS user, then retry setup from Codex. In restricted desktop/sandbox contexts this can appear even when your usual terminal already works.");
    } else if (!auth.authenticated && auth.isTimeout) {
      nextSteps.push("Gemini CLI did not complete the auth probe before the timeout. Retry with a larger `GEMINI_CODEX_SETUP_TIMEOUT_MS` or run `gemini` interactively to inspect the prompt.");
    } else if (!auth.authenticated) {
      nextSteps.push("Run `gemini` interactively to set up authentication.");
    }
  }

  const report = {
    ready: gemini.available && auth.authenticated && !auth.isCapacityError,
    gemini,
    auth,
    runtime,
    actionsTaken: [],
    nextSteps
  };

  outputResult(options.json ? report : renderSetupReport(report), options.json);
}

// ─── Task ───

async function handleTask(argv, config = {}) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "cwd"],
    booleanOptions: ["json", "yolo", "sandbox", "background", "stream", "read-only"],
    aliasMap: { m: "model", y: "yolo", s: "sandbox" }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const prompt = positionals.join(" ").trim();

  if (!prompt) {
    throw new Error("Provide a prompt for the task.");
  }
  assertGeminiCallableFromRuntime();

  if (config.defaultReadOnly && !options.yolo && !options.sandbox && !options["read-only"] && !options.readOnly) {
    options["read-only"] = true;
  }

  const model = options.model ?? null;
  const { approvalMode, sandbox, label: approvalLabel } = resolveApprovalMode(options);
  const title = config.title ?? "Gemini Task";
  const summary = shorten(prompt);
  const taskPrompt = config.templateName
    ? interpolateTemplate(loadPromptTemplate(config.templateName), {
        TASK: prompt,
        CWD: cwd
      })
    : prompt;

  if (options.background || options.stream) {
    const launched = launchBackgroundJob({
      workspaceRoot,
      cwd,
      kind: "task",
      title,
      summary,
      prompt: taskPrompt,
      model,
      approvalMode,
      sandbox,
      stream: Boolean(options.stream),
      approvalLabel
    });
    outputResult(options.json ? launched.payload : renderQueuedLaunch(launched.payload), options.json);
    return;
  }

  const onProgress = process.stdout.isTTY ? (chunk) => process.stdout.write(chunk) : null;
  const result = await runGeminiHeadless({
    prompt: taskPrompt,
    model,
    approvalMode,
    sandbox,
    cwd,
    outputFormat: "json",
    onProgress
  });

  // If we already streamed to the TTY, leave a separator before the structured render
  if (onProgress && result.stdout) {
    process.stdout.write("\n");
  }

  const isSuccess = result.exitCode === 0;
  const parsed = result.parsed ?? null;
  const rawOutput = parsed?.response
    || (isSuccess ? (result.stdout || result.stderr) : result.stdout);
  const failureMessage = isSuccess
    ? (parsed?.error?.message ?? (result.stdout && !parsed?.response ? result.stderr : ""))
    : (parsed?.error?.message ?? result.stderr);

  const rendered = renderTaskResult(
    { rawOutput, failureMessage },
    { title }
  );

  outputResult(options.json ? { ...result, parsed } : rendered, options.json);

  if (result.exitCode !== 0) {
    process.exitCode = 1;
  }
}

async function handleRescue(argv) {
  return handleTask(argv, {
    title: "Gemini Rescue",
    templateName: "rescue",
    defaultReadOnly: true
  });
}

// Spawns a detached wrapper that runs Gemini and writes structured progress.
// stream=true uses -o stream-json and parses NDJSON events into events.jsonl;
// stream=false uses -o json and writes raw output to <jobId>.log.
function launchBackgroundJob(opts) {
  const {
    workspaceRoot, cwd, kind, title, summary,
    prompt, model, approvalMode, sandbox, stream, approvalLabel,
    target = null, reviewName = null,
    jobId: providedJobId = null,
    policyPaths = null,
    extra = null
  } = opts;

  const jobId = providedJobId ?? generateJobId(kind);
  const logsRoot = path.join(workspaceRoot, ".codex", "gemini", "logs");
  fs.mkdirSync(logsRoot, { recursive: true });
  const logFile = path.join(logsRoot, `${jobId}.log`);
  const stateFile = path.join(logsRoot, `${jobId}.state.json`);
  const eventsFile = stream ? path.join(logsRoot, `${jobId}.events.jsonl`) : null;
  const promptFile = path.join(logsRoot, `${jobId}.prompt.txt`);
  fs.writeFileSync(promptFile, prompt);

  const outputFormat = stream ? "stream-json" : "json";
  const args = buildGeminiArgs({ model, approvalMode, sandbox, outputFormat, policyPaths });

  const wrapperConfig = {
    args,
    cwd,
    logFile,
    stateFile,
    eventsFile,
    promptFile,
    outputFormat,
    heartbeatMs: 5000,
    timeoutMs: resolveGeminiTimeoutMs()
  };

  const wrapperPath = path.join(ROOT_DIR, "scripts", "lib", "background-runner.mjs");
  const child = spawn(process.execPath, [wrapperPath, JSON.stringify(wrapperConfig)], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore"
  });
  child.unref();

  const job = {
    id: jobId,
    kind,
    title,
    summary,
    status: "running",
    pid: child.pid,
    startedAt: nowIso(),
    logFile,
    stateFile,
    eventsFile,
    outputFormat,
    approvalMode: approvalLabel,
    model,
    timeoutMs: wrapperConfig.timeoutMs,
    target,
    reviewName
  };

  if (extra && typeof extra === "object") {
    Object.assign(job, extra);
  }

  writeJobFile(workspaceRoot, jobId, job);
  upsertJob(workspaceRoot, job);

  const payload = { jobId, status: "running", title, summary, logFile, eventsFile, stream, timeoutMs: wrapperConfig.timeoutMs };
  if (extra && typeof extra === "object") {
    Object.assign(payload, extra);
  }

  return { job, payload };
}

// ─── Execute ───
// Autonomous executor delegation. Wraps the user's task in the executor envelope,
// forces yolo+sandbox, and launches a streamed background job so Codex can
// observe progress and surface the handoff file when complete.

async function handleExecute(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "cwd"],
    booleanOptions: ["json", "wait", "no-sandbox"],
    aliasMap: { m: "model" }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const rawTask = positionals.join(" ").trim();

  const taskInput = resolveTaskInput(rawTask);
  if (taskInput.mode === "plan-file") {
    // Reject paths that escape the workspace or carry characters that would
    // mangle the prompt's backtick-quoted plan reference. The path itself
    // never reaches a shell, but a hostile path can still poison the prompt.
    validatePlanPath(taskInput.planPath, workspaceRoot);
  }
  assertGeminiCallableFromRuntime();

  const jobId = generateJobId("execute");
  const jobShortId = jobIdToShort(jobId);
  const handoffPath = buildHandoffPath({ workspaceRoot, jobId });

  // Ensure the handoff directory exists before Gemini tries to write into it.
  // Gemini under --sandbox may not be able to mkdir outside its working tree
  // depending on policy, so we pre-create on the host side.
  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });

  const template = loadPromptTemplate("executor");
  // System placeholders substituted first, TASK last. Prevents user text
  // containing template-shaped strings from being rewritten with
  // authoritative values on a later pass.
  const prompt = renderExecutorEnvelope(
    template,
    { CWD: cwd, JOB_SHORT_ID: jobShortId, HANDOFF_PATH: handoffPath },
    taskInput.taskText
  );

  const model = options.model ?? null;
  // Executor defaults: yolo (autonomous) + sandbox (filesystem isolation) +
  // a Gemini Policy Engine file at the User tier that hard-denies destructive
  // shell commands, network egress, force-push-style git ops, and writes to
  // system / credential paths. Without the policy file, yolo would auto-approve
  // every tool call and the only safety net would be the sandbox's own
  // filesystem boundary. With it, the deny rules win priority over yolo's
  // built-in allow-all and stay enforced even under prompt injection.
  const sandbox = !options["no-sandbox"];
  const approvalMode = "yolo";
  const approvalLabel = sandbox ? "yolo+sandbox+policy" : "yolo+policy";
  const executorPolicyPath = path.join(ROOT_DIR, "policies", "executor-policy.toml");
  const policyPaths = fs.existsSync(executorPolicyPath) ? [executorPolicyPath] : [];

  const title = "Gemini Executor";
  const summary = shorten(taskInput.mode === "plan-file" ? `@${taskInput.planPath}` : taskInput.taskText);

  if (options.wait) {
    // Foreground execution path. Useful for tightly-bounded tasks where the
    // caller wants the handoff inline. Streams to TTY if available.
    const onProgress = process.stdout.isTTY ? (chunk) => process.stdout.write(chunk) : null;
    const result = await runGeminiHeadless({
      prompt, model, approvalMode, sandbox, cwd,
      outputFormat: "json", policyPaths, onProgress
    });
    if (onProgress && result.stdout) process.stdout.write("\n");

    // Handoff is the report. Read it and validate the marker — both checks
    // surface mismatches the wrapper would otherwise paper over.
    const geminiOutput = result.parsed?.response ?? result.stdout ?? "";
    const markerCheck = validateHandoffMarker(geminiOutput, handoffPath, workspaceRoot);
    let handoffContents = null;
    let handoffReadError = null;
    if (fs.existsSync(handoffPath)) {
      try {
        handoffContents = fs.readFileSync(handoffPath, "utf8");
      } catch (err) {
        handoffReadError = err instanceof Error ? err.message : String(err);
      }
    }

    const payload = {
      jobId, jobShortId, mode: taskInput.mode,
      planPath: taskInput.planPath, handoffPath,
      exitCode: result.exitCode,
      response: geminiOutput,
      stderr: result.stderr,
      handoffExists: handoffContents !== null,
      handoffContents,
      handoffReadError,
      markerCheck
    };
    outputResult(options.json ? payload : renderExecuteWaitResult(payload), options.json);
    if (result.exitCode !== 0 || !payload.handoffExists) process.exitCode = 1;
    return;
  }

  // Background+stream is the default. Reuses the same launcher as `task --stream`
  // so all status/result/tail/cancel commands work transparently.
  const launched = launchBackgroundJob({
    workspaceRoot, cwd,
    kind: "execute",
    title, summary,
    prompt, model,
    approvalMode, sandbox,
    stream: true,
    approvalLabel,
    jobId,
    policyPaths,
    extra: { handoffPath, jobShortId, planPath: taskInput.planPath, mode: taskInput.mode }
  });

  outputResult(
    options.json ? launched.payload : renderQueuedLaunch(launched.payload),
    options.json
  );
}

function renderExecuteWaitResult(payload) {
  const lines = [`## Gemini executor — ${payload.jobShortId}`];

  if (payload.handoffExists) {
    lines.push(`Handoff: ${payload.handoffPath}`);
    if (payload.markerCheck && !payload.markerCheck.ok) {
      lines.push(`⚠ Marker check: ${payload.markerCheck.reason}`);
    }
    lines.push("", "Handoff (verbatim):", "", payload.handoffContents.trimEnd());
  } else {
    lines.push(`⚠ Handoff NOT written at ${payload.handoffPath}`);
    if (payload.markerCheck && payload.markerCheck.reason) {
      lines.push(`Marker check: ${payload.markerCheck.reason}`);
    }
    if (payload.handoffReadError) {
      lines.push(`Read error: ${payload.handoffReadError}`);
    }
    if (payload.response) {
      lines.push("", "Gemini stdout (no handoff):", payload.response);
    }
  }

  if (payload.exitCode !== 0) {
    lines.push("", `_Exit code ${payload.exitCode}._`);
    if (payload.stderr) lines.push(payload.stderr);
  }
  return `${lines.join("\n")}\n`;
}

// ─── Review ───

async function handleReview(argv) {
  return handleReviewCommand(argv, { reviewName: "Review", templateName: "review" });
}

async function handleAdversarialReview(argv) {
  return handleReviewCommand(argv, { reviewName: "Adversarial Review", templateName: "adversarial-review" });
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "cwd"],
    booleanOptions: ["json", "wait", "background"],
    aliasMap: { m: "model" }
  });

  const cwd = resolveCommandCwd(options);
  ensureGitRepository(cwd);

  const target = resolveReviewTarget(cwd, { base: options.base, scope: options.scope });
  const context = collectReviewContext(cwd, target);
  const focusText = positionals.join(" ").trim();

  if (!context.diff) {
    outputResult(`No changes found for ${target.label}. Nothing to review.\n`, false);
    return;
  }
  assertGeminiCallableFromRuntime();

  const oversize = Buffer.byteLength(context.diff, "utf8") > MAX_REVIEW_DIFF_BYTES;
  const model = options.model ?? null;
  const onProgress = process.stdout.isTTY ? (chunk) => process.stdout.write(chunk) : null;

  if (oversize) {
    const aggregated = await runChunkedReview({
      cwd, target, context, focusText, templateName: config.templateName,
      reviewName: config.reviewName, model, onProgress
    });
    outputResult(options.json ? aggregated.json : aggregated.text, options.json);
    if (aggregated.failed) process.exitCode = 1;
    return;
  }

  const template = loadPromptTemplate(config.templateName);
  const prompt = interpolateTemplate(template, {
    TARGET_LABEL: target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_INPUT: context.diff,
    BRANCH: context.branch ?? "unknown"
  });

  const result = await runGeminiHeadless({
    prompt,
    model,
    approvalMode: "plan",
    sandbox: true,
    cwd,
    outputFormat: "json",
    onProgress
  });

  if (onProgress && result.stdout) process.stdout.write("\n");

  const isSuccess = result.exitCode === 0;
  const parsed = result.parsed ?? null;
  const rawOutput = parsed?.response
    || (isSuccess ? (result.stdout || result.stderr) : result.stdout);
  const failureMessage = isSuccess
    ? (parsed?.error?.message ?? (result.stdout && !parsed?.response ? result.stderr : ""))
    : (parsed?.error?.message ?? result.stderr);

  const rendered = renderReviewResult(
    { rawOutput, failureMessage },
    { reviewLabel: config.reviewName, targetLabel: target.label }
  );

  outputResult(options.json ? { review: config.reviewName, target, result, parsed } : rendered, options.json);

  if (result.exitCode !== 0) process.exitCode = 1;
}

async function runChunkedReview({ cwd, target, context, focusText, templateName, reviewName, model, onProgress }) {
  const files = getChangedFiles(cwd, target);
  if (files.length === 0) {
    return { text: `Diff exceeded ${MAX_REVIEW_DIFF_BYTES} bytes but no per-file changes detected.\n`, failed: true, json: { error: "no-files" } };
  }

  const template = loadPromptTemplate(templateName);
  const sections = [];
  let failed = false;
  for (const [i, file] of files.entries()) {
    const fileDiff = collectFileDiff(cwd, target, file);
    if (!fileDiff) continue;
    const trimmed = Buffer.byteLength(fileDiff, "utf8") > PER_FILE_DIFF_BYTES
      ? `${fileDiff.slice(0, PER_FILE_DIFF_BYTES)}\n\n[diff truncated at ${PER_FILE_DIFF_BYTES} bytes]`
      : fileDiff;
    const prompt = interpolateTemplate(template, {
      TARGET_LABEL: `${target.label} — file ${i + 1}/${files.length}: ${file}`,
      USER_FOCUS: focusText || "No extra focus provided.",
      REVIEW_INPUT: trimmed,
      BRANCH: context.branch ?? "unknown"
    });

    if (onProgress) onProgress(`\n[chunk ${i + 1}/${files.length}] ${file}\n`);
    const result = await runGeminiHeadless({
      prompt, model, approvalMode: "plan", sandbox: true, cwd,
      outputFormat: "json", onProgress
    });
    if (result.exitCode !== 0) failed = true;
    const parsed = result.parsed ?? null;
    sections.push({
      file,
      response: parsed?.response ?? result.stdout,
      error: parsed?.error?.message ?? (result.exitCode !== 0 ? result.stderr : null),
      usage: parsed?.usage ?? null
    });
  }

  const text = [
    `## Gemini ${reviewName} — chunked (${sections.length} files)\n`,
    `Diff exceeded ${MAX_REVIEW_DIFF_BYTES} bytes; reviewed file-by-file.\n`,
    ...sections.map((s) => [
      `### ${s.file}`,
      s.error ? `_Error: ${s.error}_` : s.response || "_No findings._",
      ""
    ].join("\n"))
  ].join("\n");

  return { text, failed, json: { reviewName, target, sections } };
}

// ─── Status ───

function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "all", "prune"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);

  if (options.prune) {
    const result = pruneJobs(workspaceRoot);
    const message = `Pruned ${result.removed.length} job(s); ${result.kept} retained.\n`;
    outputResult(options.json ? result : message, options.json);
    return;
  }

  const reference = positionals[0];

  if (reference) {
    const { job } = resolveResultJob(workspaceRoot, reference);
    const enriched = enrichJobStatus(job);
    outputResult(options.json ? enriched : renderJobStatusReport(enriched), options.json);
    return;
  }

  const report = buildStatusSnapshot(workspaceRoot, { all: options.all });
  outputResult(options.json ? report : renderStatusReport(report), options.json);
}

// ─── Result ───

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const reference = positionals[0];
  const { job, stored } = resolveResultJob(workspaceRoot, reference);

  let output = stored?.output ?? null;
  const sourceFile = stored?.logFile ?? job.logFile;
  if (!output && sourceFile) {
    try {
      const raw = fs.readFileSync(sourceFile, "utf8");
      // Streamed jobs write NDJSON, not a single JSON envelope. Pull the
      // complete-event response (or concatenated messages) instead of letting
      // the JSON-envelope parser swallow only the {init} line.
      if (job.outputFormat === "stream-json") {
        const stream = extractStreamJsonResponse(raw);
        output = stream?.response || raw;
      } else {
        const parsed = parseGeminiJsonResult(raw);
        output = parsed?.response || raw;
      }
    } catch { /* ignore */ }
  }

  const enriched = { ...stored, output };
  outputResult(options.json ? { job, stored: enriched } : renderStoredJobResult(job, enriched), options.json);
}

// ─── Tail ───
// Streams the events.jsonl (preferred) or .log (fallback) of a job until the
// state file appears. Designed for an outer process to pipe into Monitor.
function handleTail(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const reference = positionals[0];
  const { job } = resolveResultJob(workspaceRoot, reference);

  const file = job.eventsFile && fs.existsSync(job.eventsFile) ? job.eventsFile : job.logFile;
  if (!file) {
    throw new Error(`No log file recorded for job ${job.id}.`);
  }

  let position = 0;
  let stopped = false;
  const flush = () => {
    try {
      const stat = fs.statSync(file);
      if (stat.size > position) {
        const fd = fs.openSync(file, "r");
        const buffer = Buffer.alloc(stat.size - position);
        fs.readSync(fd, buffer, 0, buffer.length, position);
        fs.closeSync(fd);
        position = stat.size;
        process.stdout.write(buffer.toString("utf8"));
      }
    } catch { /* file may not exist yet */ }
  };
  const interval = setInterval(() => {
    if (stopped) return;
    flush();
    // The wrapper writes the state file at startup with status:"running" and
    // overwrites it on completion. Tail must wait for a terminal status, not
    // mere file existence.
    try {
      const state = JSON.parse(fs.readFileSync(job.stateFile, "utf8"));
      if (state.status === "completed" || state.status === "failed" || state.status === "cancelled") {
        stopped = true;
        clearInterval(interval);
        flush(); // final read after completion to catch trailing bytes
        process.stdout.write(`\n[job ${state.status}]\n`);
      }
    } catch { /* state file not yet readable */ }
  }, 250);
}

// ─── Cancel ───

function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const reference = positionals[0];
  const job = resolveCancelableJob(workspaceRoot, reference);

  const runnerState = readJsonFile(job.stateFile);
  const terminations = terminateAnyProcessTargets([
    runnerState?.childPid ? { pid: runnerState.childPid, processGroup: true } : null,
    runnerState?.pid ? { pid: runnerState.pid, processGroup: true } : null,
    job.pid ? { pid: job.pid, processGroup: true } : null
  ].filter(Boolean));

  const completedAt = nowIso();
  const updated = {
    ...job,
    status: "cancelled",
    completedAt,
    errorMessage: "Cancelled by user."
  };

  writeJobFile(workspaceRoot, job.id, updated);
  upsertJob(workspaceRoot, { id: job.id, status: "cancelled", completedAt, errorMessage: "Cancelled by user." });
  if (job.stateFile) {
    try {
      fs.writeFileSync(job.stateFile, JSON.stringify({
        ...(runnerState ?? {}),
        pid: runnerState?.pid ?? job.pid,
        status: "cancelled",
        completedAt,
        error: "Cancelled by user."
      }, null, 2));
    } catch { /* best-effort */ }
  }

  outputResult(
    options.json
      ? { jobId: job.id, status: "cancelled", signaled: terminations.filter((t) => t.signaled).length }
      : renderCancelReport(updated),
    options.json
  );
}

// ─── Main ───

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);

  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup":
      handleSetup(argv);
      break;
    case "task":
      await handleTask(argv);
      break;
    case "rescue":
    case "second-opinion":
      await handleRescue(argv);
      break;
    case "execute":
      await handleExecute(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleAdversarialReview(argv);
      break;
    case "status":
      handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "tail":
      handleTail(argv);
      break;
    case "cancel":
      handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
