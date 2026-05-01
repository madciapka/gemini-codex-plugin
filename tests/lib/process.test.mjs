import { strict as assert } from "node:assert";
import {
  signalProcess,
  terminateProcessTree,
  terminateAnyProcessTargets
} from "../../scripts/lib/process.mjs";

export default function (t) {
  t.test("signalProcess targets process groups by negative pid", () => {
    const calls = [];
    const kill = (pid, signal) => calls.push({ pid, signal });
    assert.equal(signalProcess(1234, "SIGTERM", { processGroup: true, kill }), true);
    assert.deepEqual(calls, [{ pid: -1234, signal: "SIGTERM" }]);
  });

  t.test("terminateProcessTree schedules force kill after graceful signal", () => {
    const calls = [];
    const kill = (pid, signal) => calls.push({ pid, signal });
    const result = terminateProcessTree(4321, {
      kill,
      setTimer(fn, ms) {
        calls.push({ timerMs: ms });
        fn();
        return { unref() {} };
      }
    });
    assert.equal(result.signaled, true);
    assert.deepEqual(calls, [
      { pid: -4321, signal: "SIGTERM" },
      { timerMs: 2000 },
      { pid: -4321, signal: "SIGKILL" }
    ]);
  });

  t.test("terminateAnyProcessTargets de-duplicates wrapper and child targets", () => {
    const calls = [];
    const kill = (pid, signal) => calls.push({ pid, signal });
    const results = terminateAnyProcessTargets([
      { pid: 10, processGroup: true },
      { pid: 20, processGroup: true },
      { pid: 10, processGroup: true },
      null
    ], { forceSignal: null, kill });
    assert.equal(results.length, 2);
    assert.deepEqual(calls, [
      { pid: -10, signal: "SIGTERM" },
      { pid: -20, signal: "SIGTERM" }
    ]);
  });
}
