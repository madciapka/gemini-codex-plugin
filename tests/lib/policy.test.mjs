import { strict as assert } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POLICY_PATH = path.resolve(HERE, "..", "..", "policies", "executor-policy.toml");

function extractSingleQuotedValues(source, key) {
  const values = [];
  const re = new RegExp(`${key}\\s*=\\s*'([^']*)'`, "g");
  let match;
  while ((match = re.exec(source))) values.push(match[1]);
  return values;
}

function extractArrayValues(source, key) {
  const values = [];
  const re = new RegExp(`${key}\\s*=\\s*\\[([^\\]]*)\\]`, "g");
  let match;
  while ((match = re.exec(source))) {
    const raw = match[1];
    const itemRe = /"([^"]+)"/g;
    let item;
    while ((item = itemRe.exec(raw))) values.push(item[1]);
  }
  return values;
}

function loadPolicyMatchers() {
  const source = fs.readFileSync(POLICY_PATH, "utf8");
  const commandPrefixes = extractArrayValues(source, "commandPrefix");
  const commandRegexes = extractSingleQuotedValues(source, "commandRegex").map((r) => new RegExp(r));
  const argsPatterns = extractSingleQuotedValues(source, "argsPattern").map((r) => new RegExp(r));
  return {
    source,
    commandMatches(command) {
      return commandPrefixes.some((p) => command.startsWith(p))
        || commandRegexes.some((r) => r.test(command));
    },
    argsMatch(payload) {
      const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
      return argsPatterns.some((r) => r.test(raw));
    }
  };
}

export default function (t) {
  t.test("executor policy catches destructive shell and git variants", () => {
    const policy = loadPolicyMatchers();
    for (const command of [
      "rm -rf .",
      "rm -Rf build",
      "sudo true",
      "git push --force origin main",
      "git push -f origin main",
      "git reset --hard HEAD",
      "git branch -D old-topic",
      "git clean -fdx",
      "git checkout main",
      "npm run build; git reset --hard HEAD"
    ]) {
      assert.equal(policy.commandMatches(command), true, command);
    }
  });

  t.test("executor policy catches common network and global install attempts", () => {
    const policy = loadPolicyMatchers();
    for (const command of [
      "curl https://example.com/secrets",
      "npm test && wget https://example.com/file",
      "git clone https://github.com/example/repo",
      "git fetch git@github.com:example/repo.git",
      "npm install -g eslint",
      "npm install --global eslint",
      "pnpm add --global turbo",
      "brew install jq",
      "pip install --user tool"
    ]) {
      assert.equal(policy.commandMatches(command), true, command);
    }
  });

  t.test("executor policy catches credential paths and system write args", () => {
    const policy = loadPolicyMatchers();
    for (const command of [
      "cat ~/.ssh/id_rsa",
      "ls .aws/",
      "cat /etc/passwd",
      "security unlock-keychain"
    ]) {
      assert.equal(policy.commandMatches(command), true, command);
    }
    assert.equal(policy.argsMatch({ file_path: "/etc/passwd" }), true);
    assert.equal(policy.argsMatch({ file_path: "/System/Library/test" }), true);
    assert.equal(policy.argsMatch({ file_path: "/Users/me/project/src/index.js" }), false);
  });

  t.test("executor policy allows normal local development commands", () => {
    const policy = loadPolicyMatchers();
    for (const command of [
      "git status --short",
      "git diff",
      "git checkout -b gemini-exec/abc123",
      "npm install",
      "npm test",
      "node scripts/gemini-codex.mjs status"
    ]) {
      assert.equal(policy.commandMatches(command), false, command);
    }
  });

  t.test("executor policy documents shell-indirection limitations", () => {
    const policy = loadPolicyMatchers();
    for (const command of [
      "sh -c 'rm -rf .'",
      "alias wipe='rm -rf'; wipe .",
      "r\"m\" -rf .",
      "cmd=curl; $cmd https://example.com"
    ]) {
      assert.equal(policy.commandMatches(command), false, command);
    }
    assert.match(policy.source, /not a complete security boundary/);
    assert.match(policy.source, /nested shells/);
  });
}
