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
const KEY = (name) => `["']?${name}["']?\\s*:`;
// A key at the start of a block-mapping line (optionally a sequence entry) or inside a flow mapping.
const keyAt = (name, tail = "") => new RegExp(`(?:^\\s*(?:-\\s+)?|[{,]\\s*)${KEY(name)}${tail}`, "g");

/** The conjuncts of an `if:` expression when it is a pure top-level conjunction, else null. */
function conjuncts(raw) {
  let expr = raw.replace(/\s+#.*$/, "").trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(expr);
  if (wrapped) expr = wrapped[1];
  else if (expr.includes("${{") || expr.includes("}}")) return null;
  const parts = [];
  let depth = 0, quote = null, start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") { if (--depth < 0) return null; }
    else if (depth === 0 && expr.startsWith("||", i)) return null;
    else if (depth === 0 && expr.startsWith("&&", i)) { parts.push(expr.slice(start, i).trim()); start = i + 2; i++; }
  }
  if (quote || depth !== 0) return null;
  parts.push(expr.slice(start).trim());
  return parts;
}

/** True when the line ends inside a multi-line quoted scalar (quotes open only at a token start). */
function endsInQuote(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i], prev = i === 0 ? " " : line[i - 1];
    if (quote === '"') { if (c === "\\") i++; else if (c === '"') quote = null; }
    else if (quote === "'") { if (c === "'") { if (line[i + 1] === "'") i++; else quote = null; } }
    else if (c === "#" && /\s/.test(prev)) break;
    else if ((c === '"' || c === "'") && /[\s\[{,]/.test(prev)) quote = c;
  }
  return quote !== null;
}

/** @param {{file: string, text: string}[]} workflows @returns {{file: string, rule: string, detail: string}[]} */
export function secretBoundaryViolations(workflows) {
  const violations = [];
  for (const { file, text } of workflows) {
    const add = (rule, detail) => violations.push({ file, rule, detail });
    const lines = text.split("\n");
    const indentOf = (line) => /^ */.exec(line)[0].length;
    if (lines.some((line) => line.includes("\t"))) add("layout", "workflow contains a tab");
    // Lines inside a block scalar (`run: |`) are text, not YAML structure: their `#` is a shell comment.
    const inBlock = new Array(lines.length).fill(false);
    let blockIndent = null;
    lines.forEach((line, i) => {
      if (blockIndent !== null) {
        if (line.trim() === "" || indentOf(line) > blockIndent) { inBlock[i] = true; return; }
        blockIndent = null;
      }
      if (/(?::|-)\s+[|>][+-]?\d?\s*(?:#.*)?$/.test(line)) blockIndent = indentOf(line);
    });
    const isYamlComment = (i) => !inBlock[i] && lines[i].trim().startsWith("#");

    const jobsAt = lines.findIndex((line) => /^jobs:\s*$/.test(line));
    if (jobsAt === -1) add("layout", "no top-level jobs: key");
    // Owner of each line: the job name, or null outside any job.
    const owner = new Array(lines.length).fill(null);
    if (jobsAt !== -1) {
      let current = null, expectBody = false, headers = 0, firstBad = false;
      for (let i = jobsAt + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!inBlock[i] && /^\S/.test(line) && !line.startsWith("#")) break; // next top-level key ends the jobs block
        if (!inBlock[i] && line.trim() !== "" && !isYamlComment(i)) {
          const name = /^ {2}([A-Za-z0-9_-]+):\s*(#.*)?$/.exec(line);
          if (name) { current = name[1]; headers++; expectBody = true; }
          else if (headers === 0) { if (!firstBad) add("layout", `first job header at line ${i + 1} is not two-space indented`); firstBad = true; }
          else if (indentOf(line) < 2) add("layout", `unreadable indentation at line ${i + 1}`);
          else if (indentOf(line) === 2) add("layout", `unreadable job header at line ${i + 1}`);
          else if (expectBody) {
            expectBody = false;
            if (!new RegExp(`^ {4}${KEY("[A-Za-z0-9_-]+")}`).test(line)) add("layout", `job body at line ${i + 1} is not a block mapping`);
          }
          if (endsInQuote(line)) add("layout", `multi-line quoted scalar at line ${i + 1}`);
        }
        owner[i] = current;
      }
      if (headers === 0) add("layout", "no job headers recognised under jobs:");
    }
    // Triggers live under the top-level `on` key; read only that block, and refuse escape sequences in it.
    const onAt = lines.findIndex((line) => /^(?:on|"on"|'on')\s*:/.test(line));
    if (onAt === -1) add("layout", "no top-level on: key");
    else {
      for (let i = onAt; i < lines.length; i++) {
        if (i > onAt && !inBlock[i] && /^\S/.test(lines[i]) && !lines[i].startsWith("#")) break;
        if (isYamlComment(i)) continue;
        if (lines[i].includes("\\")) add("layout", `escape sequence in the on: block at line ${i + 1}`);
        if (/pull_request_target/.test(lines[i])) add("pull_request_target", `line ${i + 1}`);
      }
    }

    const allowedJob = file === SECRET_JOB.file ? SECRET_JOB.job : null;
    lines.forEach((line, i) => {
      if (isYamlComment(i)) return;
      const at = `line ${i + 1}`;
      const outside = allowedJob === null || owner[i] !== allowedJob;
      if (!inBlock[i] && outside && keyAt("environment").test(line)) add("environment", at);
      // Secrets: every ${{ }} expression, any case, any line; GITHUB_TOKEN is the only name allowed elsewhere.
      if (outside) {
        const open = (line.match(/\$\{\{/g) || []).length, close = (line.match(/\}\}/g) || []).length;
        if (open !== close) add("layout", `expression not closed on its line at ${at}`);
        const exprs = [...line.matchAll(/\$\{\{([\s\S]*?)(?:\}\}|$)/g)].map((m) => m[1].replace(/secrets\.GITHUB_TOKEN(?![\w-])/gi, ""));
        const rest = line.replace(/\$\{\{[\s\S]*?(?:\}\}|$)/g, "");
        if (exprs.some((e) => /\bsecrets\b/i.test(e)) || (!inBlock[i] && /(^|[\s{,"'])secrets["']?\s*:/i.test(rest))) add("secret", at);
      }
      if (!inBlock[i]) {
        for (const m of line.matchAll(keyAt("uses", "\\s*([^,}#]*)"))) {
          const value = m[1].trim().replace(/^(["'])(.*)\1$/, "$2");
          if (!value.startsWith("./") && !/@[0-9a-f]{40}$/.test(value)) add("uses", `${value || "(no inline value)"} at ${at}`);
        }
      }
    });
    if (allowedJob !== null) {
      if (!lines.some((_, i) => owner[i] === allowedJob)) add("main_only", `job ${allowedJob} not found`);
      else {
        const guards = lines.filter((line, i) => owner[i] === allowedJob && !inBlock[i] && new RegExp(`^ {4}${KEY("if")}`).test(line));
        const parts = guards.length === 1 ? conjuncts(guards[0].replace(/^ {4}["']?if["']?\s*:/, "")) : null;
        if (!parts || !parts.includes("github.ref == 'refs/heads/main'")) add("main_only", `job ${allowedJob} if: is not a conjunction that includes the main-ref requirement`);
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

const rules = (text, file = "flagship.yml") => [...new Set(secretBoundaryViolations([{ file, text }]).map((v) => v.rule))];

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

const swapSecret = (expr) => GOOD.replace('echo "${{ secrets.GITHUB_TOKEN }}"', expr);
const inBuild = (extra) => GOOD.replace("    runs-on: ubuntu-latest\n", `    runs-on: ubuntu-latest\n${extra}`);

test("an if: with a top-level || is reported however the && clauses are arranged", () => {
  const guard = (expr) => GOOD.replace("${{ github.ref == 'refs/heads/main' }}", expr);
  for (const expr of [
    "${{ github.ref == 'refs/heads/main' && false || true }}",
    "${{ github.ref == 'refs/heads/main' && github.event_name == 'push' || github.event_name == 'pull_request' }}",
    "${{ github.event_name == 'pull_request' || github.ref == 'refs/heads/main' }}",
    "${{ (github.ref == 'refs/heads/main' }}",
  ]) assert.deepEqual(rules(guard(expr)), ["main_only"], expr);
  assert.deepEqual(rules(guard("${{ github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') }}")), []);
});

test("quoted and flow-style keys are still read", () => {
  assert.deepEqual(rules(inBuild('    "environment": production\n')), ["environment"]);
  assert.deepEqual(rules(inBuild("    { environment: production }\n")), ["environment"]);
  assert.deepEqual(rules(GOOD.replace("    runs-on: ubuntu-latest\n    steps:", "    { runs-on: ubuntu-latest, environment: production }\n    steps:")), ["layout", "environment"]);
  assert.deepEqual(rules(GOOD.replace(`- uses: actions/checkout@${SHA}`, '- "uses": actions/checkout@v4')), ["uses"]);
  assert.deepEqual(rules(GOOD.replace(`- uses: actions/checkout@${SHA}`, "- uses:\n        actions/checkout@v4")), ["uses"]);
  assert.deepEqual(rules(GOOD.replace(`- uses: actions/checkout@${SHA}`, "- { uses: actions/checkout@v4 }")), ["uses"]);
});

test("secret reads are caught in any case, form, or shell comment", () => {
  for (const expr of [
    'echo "${{ toJson(secrets) }}"',
    'echo "${{ tojson(secrets) }}"',
    'echo "${{ SECRETS.SIGNING_KEY }}"',
    "echo \"${{ join(secrets.*, ',') }}\"",
  ]) assert.deepEqual(rules(swapSecret(expr)), ["secret"], expr);
  const inComment = GOOD.replace("      - run: echo", "      - run: |\n          # ${{ secrets.SIGNING_KEY }}\n      - run: echo");
  assert.deepEqual(rules(inComment), ["secret"]);
  assert.deepEqual(rules(inBuild("    secrets:\n      inherit\n")), ["secret"]);
  assert.deepEqual(rules(swapSecret('echo "${{ secrets.GITHUB_TOKEN }} ${{ SECRETS.GITHUB_TOKEN }}"')), []);
});

test("the on: block is read after YAML decoding and only there", () => {
  assert.deepEqual(rules(GOOD.replace("on:\n  push:\n", 'on: "pull_request_target"\n')), ["pull_request_target"]);
  assert.deepEqual(rules(GOOD.replace("on:\n  push:\n", 'on: "pull_request\\x5ftarget"\n')), ["layout"]);
  assert.deepEqual(rules(GOOD.replace("echo", "echo pull_request_target")), []);
  assert.deepEqual(rules(GOOD.replace("on:\n", "# pull_request_target\non:\n")), []);
});

test("a job layout the scanner cannot read is reported, not skipped", () => {
  assert.deepEqual(rules("name: x\non: push\njobs:\n    build:\n      runs-on: ubuntu-latest\n", "formal.yml"), ["layout"]);
  const spoof = GOOD.replace("  build:\n    runs-on: ubuntu-latest\n", '  build:\n    runs-on: ubuntu-latest\n    name: "x\n  android_pilot:\n    "\n');
  assert.ok(rules(spoof).includes("layout"));
});

test("a quoted local action path is allowed", () => {
  assert.deepEqual(rules(GOOD.replace(`actions/checkout@${SHA}`, '"./.github/actions/x"')), []);
});
