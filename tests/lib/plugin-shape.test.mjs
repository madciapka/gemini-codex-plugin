import { strict as assert } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
}

export default function (t) {
  t.test("plugin manifest exposes the Codex skill with product metadata", () => {
    const manifest = readJson(".codex-plugin/plugin.json");
    assert.equal(manifest.name, "gemini-codex-plugin");
    assert.equal(manifest.skills, "./skills/");
    assert.equal(manifest.mcpServers, undefined);
    assert.equal(manifest.interface.displayName, "Gemini for Codex");
    assert.ok(manifest.interface.capabilities.includes("Interactive"));
    assert.ok(manifest.interface.capabilities.includes("Write"));
    assert.ok(manifest.interface.defaultPrompt.length <= 3);
  });

  t.test("repo is a Codex marketplace source", () => {
    const marketplace = readJson(".agents/plugins/marketplace.json");
    assert.equal(marketplace.name, "gemini-codex");
    const entry = marketplace.plugins.find((plugin) => plugin.name === "gemini-codex-plugin");
    assert.ok(entry, "expected gemini-codex-plugin marketplace entry");
    assert.deepEqual(entry.source, { source: "local", path: "." });
    assert.deepEqual(entry.policy, { installation: "AVAILABLE", authentication: "ON_USE" });
    assert.equal(entry.category, "Coding");
  });

  t.test("skill tells Codex to use the wrapper and trusted runtime for live calls", () => {
    const skill = fs.readFileSync(path.join(ROOT, "skills", "gemini-delegation", "SKILL.md"), "utf8");
    assert.match(skill, /node <plugin-root>\/scripts\/gemini-codex\.mjs/);
    assert.match(skill, /approved\/trusted command outside the sandbox/);
    assert.match(skill, /Gemini's `--approval-mode` is a separate/);
  });
}
