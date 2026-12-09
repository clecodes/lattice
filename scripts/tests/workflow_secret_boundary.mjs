// Row 760: a text-level contract on .github/workflows. One job, android_pilot in flagship.yml, may name
// the android-pilot environment and read secrets, and it runs only on main. The repository has no YAML
// parser, so the check reads the workflow text: a job starts at a line of exactly two spaces, a name and
// a colon under the top-level `jobs:` key, and runs to the next such line. A layout it cannot read is
// itself a violation, so an unusual layout cannot pass by being skipped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SECRET_JOB = { file: "flagship.yml", job: "android_pilot" };
// The guard must lead with the main-ref clause (after an optional !cancelled()) and join the rest with &&, so
// an `|| github.event_name == 'pull_request'` widening cannot ride along.
const MAIN_GUARD = /^ {4}if:\s*(?:\$\{\{\s*)?(?:!cancelled\(\)\s*&&\s*)?github\.ref == 'refs\/heads\/main'\s*(?:&&|\}\}|$)/;

/** @param {{file: string, text: string}[]} workflows @returns {{file: string, rule: string, detail: string}[]} */
export function secretBoundaryViolations(workflows) {
  const violations = [];
  for (const { file, text } of workflows) {
    const add = (rule, detail) => violations.push({ file, rule, detail });
    const lines = text.split("\n");
    if (lines.some((line) => line.includes("\t"))) add("layout", "workflow contains a tab");
    const jobsAt = lines.findIndex((line) => /^jobs:\s*$/.test(line));
    if (jobsAt === -1) add("layout", "no top-level jobs: key");
    // Owner of each line: the job name, or null outside any job.
    const owner = new Array(lines.length).fill(null);
    if (jobsAt !== -1) {
      let current = null;
      for (let i = jobsAt + 1; i < lines.length; i++) {
        const line = lines[i];
        if (/^\S/.test(line) && !line.startsWith("#")) break; // next top-level key ends the jobs block
        const name = /^ {2}([A-Za-z0-9_-]+):\s*(#.*)?$/.exec(line);
        if (name) current = name[1];
        else if (/^ {2}\S/.test(line) && !line.trim().startsWith("#")) add("layout", `unreadable job header at line ${i + 1}`);
        owner[i] = current;
      }
    }
    const allowedJob = file === SECRET_JOB.file ? SECRET_JOB.job : null;
    lines.forEach((line, i) => {
      if (line.trim().startsWith("#")) return;
      const at = `line ${i + 1}`;
      if (/^\s*(-\s+)?environment\s*:/.test(line) && (allowedJob === null || owner[i] !== allowedJob)) add("environment", at);
      for (const m of line.matchAll(/secrets\.([A-Za-z0-9_]+)/g)) {
        if (m[1] !== "GITHUB_TOKEN" && (allowedJob === null || owner[i] !== allowedJob)) add("secret", `${m[1]} at ${at}`);
      }
      // Indirect reads the dot form misses: bracket access, whole-context dumps, and inherited secrets.
      if (/secrets\s*\[|toJSON\s*\(\s*secrets|secrets\s*:\s*inherit/.test(line) && (allowedJob === null || owner[i] !== allowedJob)) add("secret", `indirect secrets access at ${at}`);
      if (/pull_request_target/.test(line)) add("pull_request_target", at);
      const uses = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(line);
      if (uses && !uses[1].startsWith("./") && !/@[0-9a-f]{40}$/.test(uses[1].replace(/["']/g, ""))) add("uses", `${uses[1]} at ${at}`);
    });
    if (allowedJob !== null) {
      const start = lines.findIndex((_, i) => owner[i] === allowedJob);
      if (start === -1) add("main_only", `job ${allowedJob} not found`);
      else {
        const guard = lines.find((line, i) => owner[i] === allowedJob && /^ {4}if:/.test(line));
        if (!guard || !MAIN_GUARD.test(guard)) add("main_only", `job ${allowedJob} if: lacks the main-ref requirement`);
      }
    }
  }
  return violations;
}

const SHA = "a".repeat(40);
const GOOD = `name: x
on:
  push:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA}
      - run: echo "\${{ secrets.GITHUB_TOKEN }}"
  android_pilot:
    if: \${{ github.ref == 'refs/heads/main' }}
    environment: android-pilot
    steps:
      - run: echo "\${{ secrets.SIGNING_KEY }}"
`;

const rules = (text, file = "flagship.yml") => secretBoundaryViolations([{ file, text }]).map((v) => v.rule);

test("the real workflows keep the secret boundary", () => {
  const dir = join(fileURLToPath(new URL("../..", import.meta.url)), ".github/workflows");
  const files = readdirSync(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
  assert.ok(files.length > 0, "no workflow files found");
  const workflows = files.map((file) => ({ file, text: readFileSync(join(dir, file), "utf8") }));
  assert.deepEqual(secretBoundaryViolations(workflows), []);
});

test("the fixture workflow is clean", () => assert.deepEqual(rules(GOOD), []));

test("an environment on another job is reported", () => {
  const bad = GOOD.replace("  build:\n    runs-on", "  build:\n    environment: android-pilot\n    runs-on");
  assert.deepEqual(rules(bad), ["environment"]);
});

test("an environment in another workflow file is reported", () => assert.deepEqual(rules(GOOD, "formal.yml"), ["environment", "secret"]));

test("a secret read outside the pilot job is reported", () => {
  const bad = GOOD.replace('echo "${{ secrets.GITHUB_TOKEN }}"', 'echo "${{ secrets.SIGNING_KEY }}"');
  assert.deepEqual(rules(bad), ["secret"]);
});

test("a pilot job that can run off main is reported", () => {
  const bad = GOOD.replace("github.ref == 'refs/heads/main'", "github.event_name == 'push'");
  assert.deepEqual(rules(bad), ["main_only"]);
});

test("a pull_request_target trigger is reported", () => {
  assert.deepEqual(rules(GOOD.replace("  push:\n", "  push:\n  pull_request_target:\n")), ["pull_request_target"]);
});

test("an action used by tag is reported", () => {
  assert.deepEqual(rules(GOOD.replace(`@${SHA}`, "@v4")), ["uses"]);
});

test("a local action path is allowed", () => {
  assert.deepEqual(rules(GOOD.replace(`actions/checkout@${SHA}`, "./.github/actions/x")), []);
});

test("an unreadable layout is reported", () => {
  assert.deepEqual(rules("name: x\non: push\n", "formal.yml"), ["layout"]);
  assert.deepEqual(rules(GOOD.replace("    steps:\n      - uses", "\tsteps:\n      - uses")), ["layout"]);
  assert.deepEqual(rules(GOOD.replace("  build:\n", "  \"build\":\n")), ["layout"]);
});

test("a main-ref guard widened with || is reported", () => {
  const bad = GOOD.replace("${{ github.ref == 'refs/heads/main' }}", "${{ github.ref == 'refs/heads/main' || github.event_name == 'pull_request' }}");
  assert.deepEqual(rules(bad), ["main_only"]);
  assert.deepEqual(rules(GOOD.replace("${{ github.ref", "${{ !cancelled() && github.ref")), []);
});

test("indirect secret access outside the pilot job is reported", () => {
  const bracket = GOOD.replace('echo "${{ secrets.GITHUB_TOKEN }}"', 'echo "${{ secrets[\'SIGNING_KEY\'] }}"');
  assert.deepEqual(rules(bracket), ["secret"]);
  const dump = GOOD.replace('echo "${{ secrets.GITHUB_TOKEN }}"', 'echo "${{ toJSON(secrets) }}"');
  assert.deepEqual(rules(dump), ["secret"]);
  const inherit = GOOD.replace("  build:\n    runs-on", "  build:\n    secrets: inherit\n    runs-on");
  assert.deepEqual(rules(inherit), ["secret"]);
});
