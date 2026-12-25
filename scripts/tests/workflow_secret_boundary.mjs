// Row 760: a contract on .github/workflows. One job, android_pilot in flagship.yml, may name a
// deployment environment and read secrets, and it runs only on main. Every other job in every
// workflow may do neither.
//
// The same job takes no cache either (row 707): what a cache restores was written by another run, and
// this job signs what it builds. It may use only the actions listed in SIGNING_ACTIONS, and its only
// cache input is setup-node's npm download cache.
//
// The workflows are parsed with the YAML parser in Ruby's standard library, because Node has none and
// the repository has no YAML dependency. Ruby is on the hosted Ubuntu runner this test runs on. A file
// the parser refuses (aliases included) is itself a violation.
//
// The main-only rule accepts one shape of guard: a chain of `&&` tests, grouped in parentheses or not,
// one of which is the main-ref test. An equivalent guard written another way is reported, on purpose.
//
// What this is for: making a change to the secret boundary loud when it is made by accident or without
// thought. It is not a defence against an author who sets out to defeat it. Anyone who can edit a
// workflow can edit this file in the same pull request, so review of workflow changes (a ruleset on
// main, CODEOWNERS) is the control for that, not this test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SECRET_JOB = { file: "flagship.yml", job: "android_pilot" };
const MAIN_REF = "github.ref=='refs/heads/main'"; // compared with whitespace outside quotes removed

const PARSE = `
require "yaml"
require "json"
require "date"
puts JSON.generate(ARGV.map { |path|
  begin
    # Actions reads an unquoted date or a scalar that starts with a colon as a string. Ruby builds a
    # Date or a Symbol, which JSON writes as a string.
    doc = YAML.safe_load(File.read(path), permitted_classes: [Date, Time, Symbol])
    JSON.generate(doc)
    { "file" => File.basename(path), "doc" => doc }
  rescue StandardError, ScriptError => e
    { "file" => File.basename(path), "error" => e.class.name }
  end
})`;

/** Parse workflow files into [{file, doc}] or [{file, error}]. */
function parse(paths) {
  const run = spawnSync("ruby", ["-e", PARSE, ...paths], { encoding: "utf8" });
  if (run.error || run.status !== 0) {
    throw new Error(`ruby is needed to parse workflow YAML: ${run.error?.message ?? run.stderr}`);
  }
  return JSON.parse(run.stdout);
}

const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Every string leaf under a node, with the key path that leads to it. */
function* strings(node, path) {
  if (typeof node === "string") yield [path, node];
  else if (Array.isArray(node)) for (const [i, item] of node.entries()) yield* strings(item, [...path, i]);
  else if (isMap(node)) for (const [key, item] of Object.entries(node)) yield* strings(item, [...path, key]);
}

/** The ${{ }} expressions in a text. A `}}` inside a quoted string does not end one. */
function expressions(text) {
  const found = [];
  for (let open = text.indexOf("${{"); open !== -1; ) {
    let quoted = false, end = open + 3;
    for (; end < text.length; end++) {
      if (text[end] === "'") quoted = !quoted;
      else if (!quoted && text.startsWith("}}", end)) break;
    }
    found.push(text.slice(open + 3, end));
    open = text.indexOf("${{", end);
  }
  return found;
}

/** True when the text holds an expression that reads the secrets context (GITHUB_TOKEN aside). */
function readsSecret(path, text, inJob) {
  // The `if:` of a job or a step is an expression with or without the ${{ }} wrapper. Everywhere else only the
  // wrapped parts are evaluated; Actions expands them inside shell comments too.
  const condition = inJob && path.at(-1) === "if" && (path.length === 2 || (path.length === 4 && path[1] === "steps"));
  const found = condition && !text.includes("${{") ? [text] : expressions(text);
  return found.some((expression) => {
    const rest = expression
      .replace(/\bsecrets\s*(\.\s*GITHUB_TOKEN\b|\[\s*'GITHUB_TOKEN'\s*\])/gi, "")
      .replace(/'[^']*'/g, "''");
    // The context name, not a property that happens to be called secrets (steps.secrets.outputs.x).
    return /(^|[^.\w-])secrets\b/i.test(rest);
  });
}

/** The conjuncts of an expression that is one top-level conjunction, else null. */
function conjuncts(raw) {
  let expr = raw.trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(expr);
  if (wrapped) expr = wrapped[1];
  // A second ${{ }} makes the value a template string, which is truthy whatever it says.
  if (expr.includes("${{") || expr.includes("}}")) return null;
  const parts = [];
  let depth = 0, quoted = false, start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (quoted) { if (c === "'") quoted = false; continue; }
    if (c === "'") quoted = true;
    else if (c === "(") depth++;
    else if (c === ")") { if (--depth < 0) return null; }
    else if (depth === 0 && expr.startsWith("||", i)) return null;
    else if (depth === 0 && expr.startsWith("&&", i)) { parts.push(expr.slice(start, i)); start = i + 2; i++; }
  }
  if (quoted || depth !== 0) return null;
  parts.push(expr.slice(start));
  // Drop whitespace outside quoted strings, so spacing does not matter when a part is compared.
  return parts.map((part) => part.replace(/'[^']*'|\s+/g, (m) => (m[0] === "'" ? m : "")));
}

/** True when an expression cannot be true off main: a `&&` chain, nested in parentheses or not, that includes the main-ref test. */
function impliesMain(expr) {
  const parts = conjuncts(expr);
  if (parts === null) return false;
  return parts.some((part) => {
    if (part === MAIN_REF) return true;
    // conjuncts() returns one part only when the outer parentheses wrap the whole of it.
    const inner = /^\(([\s\S]*)\)$/.exec(part);
    return inner !== null && conjuncts(inner[1]) !== null && impliesMain(inner[1]);
  });
}

const mainOnly = (guard) => typeof guard === "string" && impliesMain(guard);

function triggers(on) {
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on;
  return isMap(on) ? Object.keys(on) : [];
}

const pinned = (uses) => typeof uses === "string" && (uses.startsWith("./") || /@[0-9a-f]{40}$/.test(uses));

// The only actions the signing job may use. An allowlist, because many actions restore a cache without
// saying so (setup-go, setup-ruby and rust-cache among them).
const SIGNING_ACTIONS = ["actions/checkout", "actions/setup-node", "actions/upload-artifact"];

/** True when a step could restore or save a cache, other than setup-node's npm download cache. */
function caches(step) {
  if (!isMap(step)) return false;
  const uses = String(step.uses ?? "").toLowerCase();
  if (step.uses !== undefined && !SIGNING_ACTIONS.includes(uses.split("@")[0])) return true;
  // Actions reads input names without regard to letter case.
  const inputs = isMap(step.with) ? Object.entries(step.with) : [];
  return inputs.some(
    ([name, value]) => name.toLowerCase() === "cache" && !(uses.startsWith("actions/setup-node@") && value === "npm"),
  );
}

/** Check parsed workflows; returns [{file, rule, detail}]. */
export function violations(workflows) {
  const out = [];
  for (const { file, doc, error } of workflows) {
    const add = (rule, detail) => out.push({ file, rule, detail });
    if (error || !isMap(doc) || !isMap(doc.jobs)) { add("layout", error ?? "no jobs mapping"); continue; }
    // YAML 1.1 reads the bare key `on` as the boolean true.
    if (triggers(doc.on ?? doc.true).includes("pull_request_target")) add("pull_request_target", "trigger");
    for (const [key, value] of Object.entries(doc)) {
      // Nothing under `on:` can read the secrets context, so text there (an input description) is not scanned.
      if (key === "jobs" || key === "on" || key === "true") continue;
      for (const [path, text] of strings(value, [key])) if (readsSecret(path, text, false)) add("secret", path.join("."));
    }
    for (const [name, job] of Object.entries(doc.jobs)) {
      if (!isMap(job) || (job.steps !== undefined && !Array.isArray(job.steps))) { add("layout", `job ${name}`); continue; }
      const allowed = file === SECRET_JOB.file && name === SECRET_JOB.job;
      if (allowed) {
        if (!mainOnly(job.if)) add("main_only", name);
        for (const step of job.steps ?? []) if (caches(step)) add("cache", `${name}: ${step.uses}`);
        // A reusable workflow runs steps this check does not read.
        if ("uses" in job) add("cache", `${name}: ${job.uses}`);
      } else {
        if ("environment" in job) add("environment", name);
        // `secrets:` on a job passes secrets to a reusable workflow (`inherit` passes all of them).
        if ("secrets" in job) add("secret", `${name}.secrets`);
        for (const [path, text] of strings(job, [name])) if (readsSecret(path, text, true)) add("secret", path.join("."));
      }
      const used = [job.uses, ...(job.steps ?? []).map((step) => (isMap(step) ? step.uses : null))];
      for (const uses of used) if (uses !== undefined && !pinned(uses)) add("uses", `${name}: ${uses}`);
    }
  }
  return out;
}

const WORKFLOWS = fileURLToPath(new URL("../../.github/workflows/", import.meta.url));

/** The sorted rule names a workflow text breaks, parsed the same way as the real files. */
function rules(text, file = "flagship.yml") {
  const dir = mkdtempSync(join(tmpdir(), "workflow-boundary-"));
  try {
    writeFileSync(join(dir, file), text);
    return [...new Set(violations(parse([join(dir, file)])).map((v) => v.rule))].sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const GOOD = `name: fixture
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:
    inputs:
      note:
        description: not a pull_request_target trigger; \${{ secrets.NOT_READ_HERE }} is plain text
env:
  if: no secrets
jobs: # the jobs
  unit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4
      - uses: ./.github/actions/local
      - name: Check for leaked secrets
        env:
          environment: test
          TOKEN: \${{ secrets.GITHUB_TOKEN }}
          SAME_TOKEN: \${{ secrets['GITHUB_TOKEN'] }}
          RELEASE_DATE: 2026-12-09
          GRADLE_TASK: :app:lint
        run: printf "no secrets\\n" # secrets
      - id: secrets
        if: contains(github.event.head_commit.message, 'secrets')
        run: scan
      - if: \${{ steps.secrets.outputs.clean == 'true' }}
        run: echo clean
      - uses: some/deploy@34e114876b0b11c390a56381ad16ebd13914f8d5
        with:
          environment: staging
          if: no secrets
  android_pilot:
    if: \${{ !cancelled() && github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') }}
    environment: android-pilot
    runs-on: ubuntu-latest
    steps:
      - run: sign
        env:
          KEY: \${{ secrets.SIGNING_KEY }}
`;
const swap = (from, to) => { assert.ok(GOOD.includes(from), from); return GOOD.replace(from, to); };
const UNIT_STEP = "      - name: Check for leaked secrets\n";
const GUARD = /^    if: .*\n/m.exec(GOOD)[0];

test("the real workflows keep the secret boundary", () => {
  const files = readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.includes("flagship.yml"));
  const parsed = parse(files.map((name) => join(WORKFLOWS, name)));
  assert.equal(parsed.length, files.length);
  assert.deepEqual(violations(parsed), []);
  // The allowed job exists, so the main-only rule above was applied to something.
  assert.ok(parsed.find((w) => w.file === SECRET_JOB.file).doc.jobs[SECRET_JOB.job]);
});

test("the fixture workflow, with its harmless mentions of secrets and environment, is clean", () => {
  assert.deepEqual(rules(GOOD), []);
});

test("an environment on another job is reported", () => {
  assert.deepEqual(rules(swap("  unit:\n", "  unit:\n    environment: android-pilot\n")), ["environment"]);
});

test("the allowed job is allowed in flagship.yml only", () => {
  assert.deepEqual(rules(GOOD, "formal.yml"), ["environment", "secret"]);
});

for (const [label, from, to] of [
  ["a step env", "TOKEN: ${{ secrets.GITHUB_TOKEN }}", "TOKEN: ${{ secrets.SIGNING_KEY }}"],
  ["any letter case", "TOKEN: ${{ secrets.GITHUB_TOKEN }}", "TOKEN: ${{ SECRETS.signing_key }}"],
  ["the whole context", "TOKEN: ${{ secrets.GITHUB_TOKEN }}", "TOKEN: ${{ toJSON(secrets) }}"],
  ["index syntax", "TOKEN: ${{ secrets.GITHUB_TOKEN }}", "TOKEN: ${{ secrets['SIGNING_KEY'] }}"],
  ["after a quoted }}", "TOKEN: ${{ secrets.GITHUB_TOKEN }}", "TOKEN: ${{ format('{{\"t\":\"{0}\"}}', secrets.SIGNING_KEY) }}"],
  ["a shell comment in a block", 'printf "no secrets\\n" # secrets', "|\n          true # ${{ secrets.SIGNING_KEY }}"],
  ["a step if without the wrapper", UNIT_STEP, `${UNIT_STEP}        if: secrets.SIGNING_KEY != ''\n`],
  ["a job that passes secrets on", "  unit:\n", "  call:\n    uses: ./.github/workflows/x.yml\n    secrets: inherit\n  unit:\n"],
  ["workflow-level env", "jobs: # the jobs\n", "env:\n  KEY: ${{ secrets.SIGNING_KEY }}\njobs:\n"],
]) {
  test(`a secret read outside the allowed job is reported: ${label}`, () => {
    assert.deepEqual(rules(swap(from, to)), ["secret"]);
  });
}

for (const [label, guard] of [
  ["no main-ref test", "${{ !cancelled() && github.event_name == 'push' }}"],
  ["another ref", "${{ github.ref == 'refs/heads/dev' }}"],
  ["a ref with a space in it", "${{ github.ref == 'refs/heads/ main' }}"],
  ["widened with ||", "${{ github.ref == 'refs/heads/main' || github.event_name == 'pull_request' }}"],
  ["widened after &&", "${{ github.ref == 'refs/heads/main' && false || true }}"],
  ["the test only inside parentheses with ||", "${{ (github.ref == 'refs/heads/main' || true) && !cancelled() }}"],
  ["grouped with || one level down", "${{ !cancelled() && (github.ref == 'refs/heads/main' && true || true) }}"],
  ["the test only inside a string", "${{ contains('github.ref == ''refs/heads/main''', 'x') }}"],
  ["two expressions", "${{ github.ref == 'refs/heads/main' && true }} ${{ true }}"],
]) {
  test(`an allowed job that can run off main is reported: ${label}`, () => {
    assert.deepEqual(rules(swap(GUARD, `    if: ${guard}\n`)), ["main_only"]);
  });
}

test("an allowed job with no if: is reported", () => assert.deepEqual(rules(swap(GUARD, "")), ["main_only"]));

for (const [label, guard] of [
  ["without the wrapper", "github.ref == 'refs/heads/main' && !cancelled()"],
  ["in parentheses", "${{ (github.ref == 'refs/heads/main') && !cancelled() }}"],
  ["grouped with another test", "${{ !cancelled() && (github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')) }}"],
  ["the whole chain in parentheses", "${{ ((github.ref == 'refs/heads/main') && !cancelled()) }}"],
  ["with extra spaces", "${{ github.ref  ==  'refs/heads/main'  && !cancelled() }}"],
  ["with no spaces", "${{!cancelled()&&github.ref=='refs/heads/main'}}"],
  ["folded over lines", ">-\n      ${{ !cancelled()\n      && github.ref == 'refs/heads/main'\n      && contains('(', '(') }}"],
]) {
  test(`an equivalent main-only guard is accepted: ${label}`, () => {
    assert.deepEqual(rules(swap(GUARD, `    if: ${guard}\n`)), []);
  });
}

for (const [label, from, to] of [
  ["a mapping key", "  pull_request:\n", "  pull_request_target:\n"],
  ["a list", /on:\n[\s\S]*?jobs:/.exec(GOOD)[0], "on: [push, pull_request_target]\njobs:"],
  ["a string", /on:\n[\s\S]*?jobs:/.exec(GOOD)[0], "on: pull_request_target\njobs:"],
]) {
  test(`a pull_request_target trigger is reported: ${label}`, () => {
    assert.deepEqual(rules(swap(from, to)), ["pull_request_target"]);
  });
}

for (const [label, from, to] of [
  ["a tag", "actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4", "actions/checkout@v4"],
  ["a short SHA", "actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4", "actions/checkout@34e1148"],
  ["a container image", "some/deploy@34e114876b0b11c390a56381ad16ebd13914f8d5", "docker://alpine:3"],
  ["a reusable workflow by branch", "  unit:\n", "  call:\n    uses: org/repo/.github/workflows/x.yml@main\n  unit:\n"],
]) {
  test(`an action that is not pinned to a commit is reported: ${label}`, () => {
    assert.deepEqual(rules(swap(from, to)), ["uses"]);
  });
}

for (const [label, text] of [
  ["not YAML", "jobs:\n  unit: [\n"],
  ["no jobs", "name: x\non: push\n"],
  ["jobs is a list", "on: push\njobs:\n  - unit\n"],
  ["a job is not a mapping", "on: push\njobs:\n  unit: nothing\n"],
  ["steps is not a list", "on: push\njobs:\n  unit:\n    steps: nothing\n"],
  ["an alias", "on: push\nx: &a\n  runs-on: ubuntu-latest\njobs:\n  unit: *a\n"],
]) {
  test(`a workflow the check cannot read is reported: ${label}`, () => assert.deepEqual(rules(text), ["layout"]));
}

const PIN = "0057852bfaa89a56745cba8c7296529d2fc39830";
const withPilotStep = (step) => swap("      - run: sign\n", `${step}      - run: sign\n`);

for (const [label, step] of [
  ["the cache action", `      - uses: actions/cache@${PIN}\n`],
  ["its restore half", `      - uses: actions/cache/restore@${PIN}\n`],
  ["its save half", `      - uses: actions/cache/save@${PIN}\n`],
  ["another letter case", `      - uses: Actions/Cache@${PIN}\n`],
  ["a Gradle action", `      - uses: gradle/actions/setup-gradle@${PIN}\n`],
  ["setup-java", `      - uses: actions/setup-java@${PIN}\n`],
  ["a cache input", `      - uses: some/setup@${PIN}\n        with:\n          cache: gradle\n`],
  ["a setup-node cache other than npm", `      - uses: actions/setup-node@${PIN}\n        with:\n          cache: yarn\n`],
]) {
  test(`a cache in the signing job is reported: ${label}`, () => assert.deepEqual(rules(withPilotStep(step)), ["cache"]));
}

for (const [label, step] of [
  ["rust-cache", `      - uses: Swatinem/rust-cache@${PIN}\n`],
  ["another cache action", `      - uses: buildjet/cache@${PIN}\n`],
  ["setup-go, which caches by default", `      - uses: actions/setup-go@${PIN}\n`],
  ["setup-ruby", `      - uses: ruby/setup-ruby@${PIN}\n`],
  ["a local action", "      - uses: ./.github/actions/local\n"],
  ["a path under an allowed action", `      - uses: actions/checkout/other@${PIN}\n`],
  ["a cache input in another letter case", `      - uses: actions/setup-node@${PIN}\n        with:\n          Cache: yarn\n`],
]) {
  test(`a cache in the signing job is reported: ${label}`, () => assert.deepEqual(rules(withPilotStep(step)), ["cache"]));
}

test("a reusable workflow call as the signing job is reported", () => {
  const call = `  android_pilot:\n    if: github.ref == 'refs/heads/main'\n    uses: org/repo/.github/workflows/x.yml@${PIN}\n`;
  assert.deepEqual(rules(GOOD.slice(0, GOOD.indexOf("  android_pilot:\n")) + call), ["cache"]);
});

test("the signing job may check out and upload an artifact", () => {
  assert.deepEqual(rules(withPilotStep(`      - uses: actions/checkout@${PIN}\n      - uses: actions/upload-artifact@${PIN}\n`)), []);
});

test("the signing job may keep setup-node's npm cache", () => {
  assert.deepEqual(rules(withPilotStep(`      - uses: actions/setup-node@${PIN}\n        with:\n          cache: npm\n`)), []);
});
