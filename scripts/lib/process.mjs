const DEFAULT_FORCE_AFTER_MS = 2000;

function normalizePid(pid) {
  const n = Number(pid);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

export function signalProcess(pid, signal = "SIGTERM", { processGroup = false, kill = process.kill } = {}) {
  const normalized = normalizePid(pid);
  if (!normalized) return false;
  const target = processGroup ? -normalized : normalized;
  try {
    kill(target, signal);
    return true;
  } catch {
    return false;
  }
}

export function terminateProcessTree(pid, options = {}) {
  const {
    processGroup = true,
    signal = "SIGTERM",
    forceSignal = "SIGKILL",
    forceAfterMs = DEFAULT_FORCE_AFTER_MS,
    setTimer = setTimeout,
    kill = process.kill
  } = options;

  const signaled = signalProcess(pid, signal, { processGroup, kill });
  let forceTimer = null;
  if (signaled && forceSignal && forceAfterMs >= 0) {
    forceTimer = setTimer(() => {
      signalProcess(pid, forceSignal, { processGroup, kill });
    }, forceAfterMs);
    if (typeof forceTimer?.unref === "function") forceTimer.unref();
  }
  return { signaled, pid: normalizePid(pid), processGroup, signal, forceSignal, forceAfterMs, forceTimer };
}

export function terminateAnyProcessTargets(targets, options = {}) {
  const seen = new Set();
  const results = [];
  for (const target of targets) {
    if (!target) continue;
    const pid = normalizePid(typeof target === "object" ? target.pid : target);
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    results.push(terminateProcessTree(pid, { processGroup: target?.processGroup ?? true, ...options }));
  }
  return results;
}

export function isProcessAlive(pid) {
  if (!pid || !Number.isFinite(pid)) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
