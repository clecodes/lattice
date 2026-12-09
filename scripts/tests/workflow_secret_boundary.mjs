// Row 760: a text-level contract on .github/workflows. One job, android_pilot in flagship.yml, may name
// the android-pilot environment and read secrets, and it runs only on main. The repository has no YAML
// parser, so the check reads the workflow text: a job starts at a line of exactly two spaces, a name and
// a colon under the top-level `jobs:` key, and runs to the next such line. A layout it cannot read is
// itself a violation, so an unusual layout cannot pass by being skipped.
//
// What this is for: making a change to the secret boundary loud when it is made by accident or without
// thought, in the YAML style these workflows are written in. It is not a defence against an author who
// sets out to defeat it. Anyone who can edit a workflow can edit this file in the same pull request, so
// review of workflow changes (a ruleset on main, CODEOWNERS) is the control for that, not this test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SECRET_JOB = { file: "flagship.yml", job: "android_pilot" };
const KEY = (name) => `["']?${name}["']?\\s*:`;
// A key at the start of a block-mapping line (optionally a sequence entry) or inside a flow mapping.
const keyAt = (name, tail = "") => new RegExp(`(?:^\\s*(?:-\\s+)?|[{,]\\s*)${KEY(name)}${tail}`, "g");

/** The conjuncts of an `if:` expression when it is one self-contained pure top-level conjunction, else null. */
function conjuncts(raw) {
  let expr = raw.replace(/\s+#.*$/, "").trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(expr);
  if (wrapped) expr = wrapped[1];
  // A second `${{ }}` (or a stray delimiter) makes the value a template string, which is truthy when it says "false".
  if (expr.includes("${{") || expr.includes("}}")) return null;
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

/**
 * Quoted scalars on one line (quotes open only at a token start) and the line with comments and
 * string interiors blanked to spaces, so offsets stay aligned with the original.
 * `keys` keeps the interior of a string that is followed by a colon; `blanked` hides every interior.
 */
function lexLine(line) {
  const tokens = [];
  let quote = null, open = 0, comment = line.length;
  for (let i = 0; i < line.length; i++) {
    const c = line[i], prev = i === 0 ? " " : line[i - 1];
    if (quote === '"') { if (c === "\\") i++; else if (c === '"') { tokens.push({ start: open, end: i, quote, closed: true }); quote = null; } }
    else if (quote === "'") { if (c === "'") { if (line[i + 1] === "'") i++; else { tokens.push({ start: open, end: i, quote, closed: true }); quote = null; } } }
    else if (c === "#" && /\s/.test(prev)) { comment = i; break; }
    else if ((c === '"' || c === "'") && /[\s\[{,:]/.test(prev)) { quote = c; open = i; }
  }
  if (quote !== null) tokens.push({ start: open, end: line.length, quote, closed: false });
  const blank = (str, from, to) => str.slice(0, from) + " ".repeat(to - from) + str.slice(to);
  let keys = line, blanked = line;
  for (const t of tokens) {
    blanked = blank(blanked, t.start + 1, Math.min(t.end, line.length));
    if (!(t.closed && /^\s*:/.test(line.slice(t.end + 1)))) keys = blank(keys, t.start + 1, Math.min(t.end, line.length));
  }
  keys = blank(keys, comment, line.length);
  blanked = blank(blanked, comment, line.length);
  return { tokens, keys, blanked, plain: blank(line, comment, line.length) };
}

/** Block-scalar header (`run: |`, `- >2-`): the column its body must be indented past, else null. */
function blockHeaderIndent(line) {
  const m = /^(\s*(?:-\s+)*)(?:(?:"[^"]*"|'[^']*'|[^\s#'"-][^#]*?)\s*:\s+)?[|>](?:[1-9][+-]?|[+-][1-9]?)?\s*(?:#.*)?$/.exec(line);
  if (!m) return null;
  return /^\s*(?:-\s+)*[|>]/.test(line) ? /^ */.exec(line)[0].length : m[1].length;
}

const ALIAS = /(?:^\s*(?:-\s+)*|:\s+|(?<!\$)\[\s*|(?<![${])\{\s*|,\s*)[&*!]\S/;
const EXPLICIT_KEY = /^\s*(?:-\s+)*\?(?:\s|$)|[\[{,]\s*\?\s/;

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
      if (!line.trim().startsWith("#")) blockIndent = blockHeaderIndent(line);
    });
    const isYamlComment = (i) => !inBlock[i] && lines[i].trim().startsWith("#");
    const lex = lines.map((line, i) => (inBlock[i] || isYamlComment(i) ? null : lexLine(line)));

    // Constructs the text scan cannot follow are refused outright, wherever they sit in the file.
    lines.forEach((line, i) => {
      const l = lex[i];
      if (!l || line.trim() === "") return;
      const at = `line ${i + 1}`;
      if (l.tokens.some((t) => !t.closed)) add("layout", `multi-line quoted scalar at ${at}`);
      if (l.tokens.some((t) => t.quote === '"' && line.slice(t.start, t.end).includes("\\"))) add("layout", `escape sequence in a double-quoted scalar at ${at}`);
      if (ALIAS.test(l.blanked)) add("layout", `anchor, alias or tag at ${at}`);
      if (EXPLICIT_KEY.test(l.blanked)) add("layout", `explicit mapping key at ${at}`);
    });

    const jobsAt = lines.findIndex((line) => /^jobs:\s*$/.test(line));
    if (jobsAt === -1) add("layout", "no top-level jobs: key");
    // Owner of each line: the job name, or null outside any job.
    const owner = new Array(lines.length).fill(null);
    if (jobsAt !== -1) {
      let current = null, expectBody = false, headers = 0, firstBad = false;
      const seen = new Set();
      for (let i = jobsAt + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!inBlock[i] && /^\S/.test(line) && !line.startsWith("#")) break; // next top-level key ends the jobs block
        if (!inBlock[i] && line.trim() !== "" && !isYamlComment(i)) {
          const name = /^ {2}([A-Za-z0-9_-]+):\s*(#.*)?$/.exec(line);
          if (name) {
            current = name[1]; headers++; expectBody = true;
            if (seen.has(current)) add("layout", `job ${current} is declared twice (line ${i + 1})`);
            seen.add(current);
          }
          else if (headers === 0) { if (!firstBad) add("layout", `first job header at line ${i + 1} is not two-space indented`); firstBad = true; }
          else if (indentOf(line) < 2) add("layout", `unreadable indentation at line ${i + 1}`);
          else if (indentOf(line) === 2) add("layout", `unreadable job header at line ${i + 1}`);
          else if (expectBody) {
            expectBody = false;
            if (!new RegExp(`^ {4}${KEY("[A-Za-z0-9_-]+")}`).test(line)) add("layout", `job body at line ${i + 1} is not a block mapping`);
          }
        }
        owner[i] = current;
      }
      if (headers === 0) add("layout", "no job headers recognised under jobs:");
    }
    // Triggers live under the top-level `on` key; read only that block (a zero-indented sequence belongs to it).
    const onAt = lines.findIndex((line) => /^(?:on|"on"|'on')\s*:/.test(line));
    if (onAt === -1) add("layout", "no top-level on: key");
    else {
      for (let i = onAt; i < lines.length; i++) {
        if (i > onAt && !inBlock[i] && /^\S/.test(lines[i]) && !lines[i].startsWith("#") && !/^-(?:\s|$)/.test(lines[i])) break;
        if (isYamlComment(i) || inBlock[i]) continue;
        if (/^\s+description\s*:\s+[^\[\]{}]*$/.test(lines[i])) continue; // an input's prose is not a trigger
        if (/pull_request_target/.test(lex[i].plain)) add("pull_request_target", `line ${i + 1}`);
      }
    }

    const allowedJob = file === SECRET_JOB.file ? SECRET_JOB.job : null;
    lines.forEach((line, i) => {
      const at = `line ${i + 1}`;
      const outside = allowedJob === null || owner[i] !== allowedJob;
      // Secrets: the word itself, in any case, on any line (comments and scripts included), so no expression
      // delimiter, quoting or indirection has to be parsed. GITHUB_TOKEN is the only name allowed elsewhere.
      // A YAML comment is never evaluated, so it may mention the word, but not inside an expression.
      const prose = isYamlComment(i) && !line.includes("${{");
      if (outside && !prose && /\bsecrets\b/i.test(line.replace(/secrets\.GITHUB_TOKEN(?![\w-])/gi, ""))) add("secret", at);
      if (!lex[i]) return;
      if (outside && keyAt("environment").test(lex[i].keys)) add("environment", at);
      for (const m of lex[i].keys.matchAll(keyAt("uses", "\\s*([^,}#]*)"))) {
        const original = line.slice(m.index, m.index + m[0].length);
        const value = original.replace(/^[^:]*:\s*/, "").replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
        if (!value.startsWith("./") && !/@[0-9a-f]{40}$/.test(value)) add("uses", `${value || "(no inline value)"} at ${at}`);
      }
    });
    if (allowedJob !== null) {
      if (!lines.some((_, i) => owner[i] === allowedJob)) add("main_only", `job ${allowedJob} not found`);
      else {
        const guardAt = lines.map((_, i) => i).filter((i) => owner[i] === allowedJob && !inBlock[i] && new RegExp(`^ {4}${KEY("if")}`).test(lines[i]));
        let parts = null;
        if (guardAt.length === 1) {
          // The value must end on its own line: a deeper-indented next line would continue the scalar.
          let next = guardAt[0] + 1;
          while (next < lines.length && (lines[next].trim() === "" || lines[next].trim().startsWith("#"))) next++;
          const continued = next < lines.length && indentOf(lines[next]) > 4;
          if (!continued) parts = conjuncts(lines[guardAt[0]].replace(/^ {4}["']?if["']?\s*:/, ""));
        }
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

// Review round 2: every case below is a workflow GitHub would accept and the round-1 scanner did not report.
const ARMS = {
  comment: GOOD.replace("  build:\n    runs-on", "  build:\n  # documentation: |\n    environment: production\n    runs-on").replace(`@${SHA}`, "@v4"),
  trailingComment: GOOD.replace("    runs-on: ubuntu-latest\n", "    runs-on: ubuntu-latest # note: |\n    environment: production\n"),
};

test("a comment that looks like a block-scalar header hides nothing", () => {
  assert.deepEqual(rules(ARMS.comment), ["environment", "uses"]);
  assert.deepEqual(rules(ARMS.trailingComment), ["environment"]);
  const col0 = `${GOOD.replace("  android_pilot:", "# note: |\n  android_pilot:")}  evil:\n    environment: production\n    steps:\n      - uses: evil/action@v1\n      - run: echo "\${{ secrets.SIGNING_KEY }}"\n`;
  assert.deepEqual(rules(col0), ["environment", "uses", "secret"]);
});

test("block-scalar headers with indentation before chomping hide nothing", () => {
  for (const head of ["|2-", "|2+", ">2-", ">2+", "|-2", "|+"]) {
    const bad = GOOD.replace("      - run: echo", `      - run: ${head}\n          # \${{ secrets.SIGNING_KEY }}\n      - run: echo`);
    assert.deepEqual(rules(bad), ["secret"], head);
  }
  const sibling = GOOD.replace("      - run: echo", "      - run: |\n          echo hi\n        uses: evil/action@v1\n      - run: echo");
  assert.deepEqual(rules(sibling), ["uses"]);
});

test("YAML escapes in double-quoted scalars are refused", () => {
  assert.deepEqual(rules(inBuild('    "envir\\u006fnment": production\n')), ["layout"]);
  assert.deepEqual(rules(GOOD.replace(`- uses: actions/checkout@${SHA}`, '- "\\x75ses": actions/checkout@v4')), ["layout"]);
  assert.deepEqual(rules(swapSecret('echo "${{ s\\x65crets.SIGNING_KEY }}"')), ["layout"]);
  assert.deepEqual(rules(inBuild('    "s\\x65crets": inherit\n')), ["layout"]);
});

test("anchors, aliases, tags and explicit keys are refused", () => {
  const anchored = GOOD.replace("    environment: android-pilot\n", "    environment: android-pilot\n    env: &signing_env\n      K: ${{ secrets.SIGNING_KEY }}\n").replace("    runs-on: ubuntu-latest\n", "    runs-on: ubuntu-latest\n    env: *signing_env\n");
  assert.deepEqual(rules(anchored), ["layout"]);
  assert.deepEqual(rules(inBuild("    env: !!map\n      K: x\n")), ["layout"]);
  assert.deepEqual(rules(inBuild("    ? environment\n    : android-pilot\n")), ["layout"]);
  assert.deepEqual(rules(GOOD.replace(`- uses: actions/checkout@${SHA}`, "- ? uses\n        : evil/action@v1")), ["layout"]);
  assert.deepEqual(rules(inBuild("    ? secrets\n    : inherit\n")), ["layout", "secret"]);
  assert.deepEqual(rules(GOOD.replace("      - run: echo \"${{ secrets.GITHUB_TOKEN }}\"", "      - if: ${{ !cancelled() }}\n        run: echo *.txt")), []);
});

test("a quoted expression delimiter cannot hide a secret read", () => {
  for (const expr of [
    "echo \"${{ contains('}}', secrets.SIGNING_KEY) && '${{' }}\"",
    "echo \"${{ '${{}}' && secrets.SIGNING_KEY }}\"",
    "echo \"}}\" \"${{\n          secrets.SIGNING_KEY }}\" \"${{ '${{' }}\"",
  ]) assert.ok(rules(swapSecret(expr)).includes("secret"), expr);
  assert.deepEqual(rules(swapSecret("echo \"${{ contains('}}', secrets.SIGNING_KEY) && '${{' }}\"")), ["secret"]);
});

test("scalar text that mentions a key is not read as the key", () => {
  assert.deepEqual(rules(swapSecret('echo "{ uses: example }"')), []);
  assert.deepEqual(rules(swapSecret('echo "{ environment: example }"')), []);
  assert.deepEqual(rules(GOOD.replace(`- uses: actions/checkout@${SHA}`, '- uses: "actions/checkout@v4"')), ["uses"]);
});

test("an input description that names a trigger is not a trigger", () => {
  const described = GOOD.replace("on:\n  push:\n", "on:\n  workflow_dispatch:\n    inputs:\n      x:\n        description: pull_request_target\n");
  assert.deepEqual(rules(described), []);
  const block = GOOD.replace("on:\n  push:\n", "on:\n  workflow_dispatch:\n    inputs:\n      x:\n        description: |\n          pull_request_target\n");
  assert.deepEqual(rules(block), []);
  assert.deepEqual(rules(GOOD.replace("on:\n  push:\n", "on:\n  push:\n  pull_request_target:\n")), ["pull_request_target"]);
});

test("the on: block is read when its sequence is not indented", () => {
  assert.deepEqual(rules(GOOD.replace("on:\n  push:\n", "on:\n- push\n- pull_request_target\n")), ["pull_request_target"]);
  assert.deepEqual(rules(GOOD.replace("on:\n  push:\n", "on: [push, pull_request_target]\n")), ["pull_request_target"]);
});

test("the main-ref guard must be one self-contained expression", () => {
  const guard = (raw) => GOOD.replace("${{ github.ref == 'refs/heads/main' }}", raw);
  assert.deepEqual(rules(guard("${{ github.ref == 'refs/heads/main' && true }} ${{ true }}")), ["main_only"]);
  assert.deepEqual(rules(guard("github.ref == 'refs/heads/main'\n      || true")), ["main_only"]);
  assert.deepEqual(rules(guard("${{ github.ref == 'refs/heads/main' &&\n      true }}")), ["main_only"]);
});

test("a flow mapping cannot open a multi-line string that spoofs a job header", () => {
  const spoof = inBuild('    env: {"K":"x\n  android_pilot:\n    a: b"}\n    environment: android-pilot\n');
  assert.ok(rules(spoof).includes("layout"));
  const top = GOOD.replace("name: x\n", 'name: "x\njobs:\n  android_pilot:"\n');
  assert.ok(rules(top).includes("layout"));
});

test("a job named twice is reported", () => {
  assert.ok(rules(`${GOOD}  android_pilot:\n    environment: android-pilot\n`).includes("layout"));
});
