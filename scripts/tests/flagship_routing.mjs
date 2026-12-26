// Rows 688 and 725: which jobs a change needs, and what reaches the required check.
//
// The classifier stays inline in flagship.yml, so this runs the `run:` block of the `changes` job itself,
// with bash, against a throwaway git repository. Workflows are parsed with Ruby's YAML parser, as in
// workflow_secret_boundary.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workflowPath = (file) => fileURLToPath(new URL(`../../.github/workflows/${file}`, import.meta.url));

function parse(file) {
  const run = spawnSync(
    "ruby",
    ["-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))", workflowPath(file)],
    { encoding: "utf8" },
  );
  if (run.error || run.status !== 0) {
    throw new Error(`ruby is needed to parse workflow YAML: ${run.error?.message ?? run.stderr}`);
  }
  return JSON.parse(run.stdout);
}

const flagship = parse("flagship.yml");
const classify = flagship.jobs.changes.steps.find((step) => step.id === "classify").run;

const PRODUCT_FLAGS = ["core", "township", "treehouse", "legacy", "mobile", "starter", "native"];
const FLAGS = [...PRODUCT_FLAGS, "prose_only"];
const ZERO = "0".repeat(40);

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd, ...args) {
  const run = spawnSync(
    "git",
    ["-c", "user.name=ci", "-c", "user.email=ci@invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, env: ENV, encoding: "utf8" },
  );
  assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

function write(repo, path) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), `${path}\n`);
}

/** Classify a commit that adds `paths` (or moves `rename`) on top of a base commit. */
function outputs({ paths = [], rename, event = "pull_request", base }, script = classify) {
  const dir = mkdtempSync(join(tmpdir(), "flagship-routing-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    if (rename) write(repo, rename[0]);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "--allow-empty", "-m", "base");
    const first = git(repo, "rev-parse", "HEAD");
    for (const path of paths) write(repo, path);
    if (rename) {
      mkdirSync(dirname(join(repo, rename[1])), { recursive: true });
      renameSync(join(repo, rename[0]), join(repo, rename[1]));
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "--allow-empty", "-m", "change");
    const output = join(dir, "output");
    writeFileSync(output, "");
    const run = spawnSync("bash", ["-c", script], {
      cwd: repo,
      env: {
        ...ENV,
        EVENT: event,
        BASE: base ?? first,
        HEAD: git(repo, "rev-parse", "HEAD"),
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: dir,
      },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    return Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((line) => line.split("=")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const only = (...on) => Object.fromEntries(FLAGS.map((flag) => [flag, String(on.includes(flag))]));
const ALL = PRODUCT_FLAGS;

const ROWS = [
  // [label, input, flags that are true]
  ["township web", { paths: ["apps/township_web/x"] }, ["township", "starter", "native"]],
  ["township shell", { paths: ["clients/township-tauri-shell/x"] }, ["township"]],
  ["township bench", { paths: ["apps/township_bench/x"] }, ["township", "native"]],
  ["township scripts", { paths: ["scripts/township_x"] }, ["township"]],
  ["android pilot scripts", { paths: ["scripts/android-pilot/x"] }, ["township"]],
  ["township playwright config", { paths: ["playwright.township.config.mjs"] }, ["township"]],
  ["shell kit", { paths: ["clients/lattice-shell-kit/x"] }, ["treehouse", "mobile", "starter", "native"]],
  [
    "enrollment fixture",
    { paths: ["clients/treehouse-tauri-shell/test/support/treehouse_enrollment_fixture.exs"] },
    ["treehouse", "mobile", "native"],
  ],
  ["treehouse shell", { paths: ["clients/treehouse-tauri-shell/x"] }, ["treehouse", "native"]],
  ["android witness validator", { paths: ["tools/android-witness-validator/x"] }, ["treehouse", "native"]],
  ["treehouse scripts", { paths: ["scripts/treehouse_x"] }, ["treehouse", "native"]],
  ["mobile app", { paths: ["clients/treehouse-mobile/x"] }, ["mobile"]],
  // Git quotes such names unless the list is NUL separated.
  ["mobile app, non-ASCII name", { paths: ["clients/treehouse-mobile/src/caf\u00e9.tsx"] }, ["mobile"]],
  ["mobile app, tab and quote in name", { paths: ["clients/treehouse-mobile/a\t\"b"] }, ["mobile"]],
  ["mobile docs", { paths: ["docs/treehouse-mobile/x.md"] }, ["mobile"]],
  ["server app", { paths: ["apps/lattice_server/x"] }, ["legacy", "native"]],
  ["demo app", { paths: ["apps/lattice_demo/x"] }, ["legacy", "native"]],
  ["stress app", { paths: ["apps/lattice_stress/x"] }, ["legacy", "native"]],
  ["legacy scripts", { paths: ["scripts/lattice_x"] }, ["legacy"]],
  ["playwright config", { paths: ["playwright.config.mjs"] }, ["legacy"]],
  ["browser tests", { paths: ["tests/x"] }, ["legacy"]],
  ["pilot docs", { paths: ["docs/android_pilot_x.md"] }, ["township"]],
  ["township docs", { paths: ["docs/township_x.md"] }, ["township"]],
  ["docs", { paths: ["docs/x.md"] }, ["prose_only"]],
  ["root prose", { paths: ["README.md"] }, ["prose_only"]],
  ["ledger html", { paths: ["plans/decisions-2026-12-22.html"] }, ["prose_only"]],
  ["ledger index", { paths: ["plans/README.md"] }, ["prose_only"]],
  ["prose only, several", { paths: ["docs/x.md", "README.md", "plans/x.html"] }, ["prose_only"]],
  // Folders that a check reads file by file: the full `unit` runs, and no product job.
  ...[
    "deploy/fly-demo/RUNBOOK.md",
    ".github/scripts/README.md",
    "scripts/tests/README.md",
    "clients/lattice-client/test/README.md",
    "clients/lattice-client/dist/README.md",
    "clients/lattice-mobile-core/dist/README.md",
    "artifacts/township/README.md",
  ].map((path) => [`nested markdown ${path}`, { paths: [path] }, []]),
  ["prose with nested markdown", { paths: ["docs/x.md", "formal/README.md"] }, []],
  ["nested docs", { paths: ["docs/a/b.md", "plans/a/b.md"] }, ["prose_only"]],
  ["prose with an unknown path", { paths: ["docs/x.md", "something/new"] }, ALL],
  ["prose with a product path", { paths: ["docs/x.md", "clients/treehouse-mobile/x"] }, ["mobile"]],
  ["prose with township docs", { paths: ["docs/x.md", "docs/township_x.md"] }, ["township"]],
  ["app prose", { paths: ["apps/lattice_server/README.md"] }, ["legacy", "native"]],
  ["core prose", { paths: ["apps/lattice_core/README.md"] }, ["native"]],
  ["core app", { paths: ["apps/lattice_core/x"] }, ALL],
  ["shell kit peer", { paths: ["scripts/strict_signature_peer.exs"] }, ALL],
  ["mobile core native", { paths: ["clients/lattice-mobile-core/native/x"] }, ALL],
  ["mix.exs", { paths: ["mix.exs"] }, ALL],
  ["unknown path", { paths: ["something/new"] }, ALL],
  ["dispatch", { paths: ["docs/x.md"], event: "workflow_dispatch" }, ALL],
  ["zero base", { paths: ["docs/x.md"], base: ZERO }, ALL],
  ["empty base", { paths: ["docs/x.md"], base: "" }, ALL],
  ["unresolvable base", { paths: ["docs/x.md"], base: "1".repeat(40) }, ALL],
  ["empty commit", {}, []],
  ["rename out of core into docs", { rename: ["apps/lattice_core/x", "docs/x.md"] }, ALL],
];

for (const [label, input, on] of ROWS) {
  test(`classify: ${label}`, () => assert.deepEqual(outputs(input), only(...on)));
}

// The matrix compiles the whole umbrella and runs the Treehouse native suites, so the fan-in job must
// tell a matrix that was rightly skipped from one that was due and did not run.
const fanIn = flagship.jobs.treehouse_native;

test("the native matrix runs only when the classifier asks, and the fan-in reads that answer", () => {
  assert.equal(flagship.jobs.changes.outputs.native, "${{ steps.classify.outputs.native }}");
  assert.equal(flagship.jobs.treehouse_native_variants.if, "needs.changes.outputs.native == 'true'");
  assert.deepEqual(fanIn.needs, ["changes", "treehouse_native_variants"]);
  assert.equal(fanIn.if, "always()");
  assert.equal(fanIn.steps.length, 1);
  assert.deepEqual(fanIn.steps[0].env, {
    CHANGES_RESULT: "${{ needs.changes.result }}",
    NATIVE: "${{ needs.changes.outputs.native }}",
    NATIVE_RESULT: "${{ needs.treehouse_native_variants.result }}",
  });
});

test("the fan-in passes only a due success or an undue skip", () => {
  const passed = [];
  for (const changes of ["success", "failure"]) {
    for (const native of ["true", "false", ""]) {
      for (const result of ["success", "failure", "cancelled", "skipped"]) {
        const run = spawnSync("bash", ["-c", fanIn.steps[0].run], {
          env: { ...process.env, CHANGES_RESULT: changes, NATIVE: native, NATIVE_RESULT: result },
          encoding: "utf8",
        });
        if (run.status === 0) passed.push(`${changes}:${native}:${result}`);
      }
    }
  }
  assert.deepEqual(passed, ["success:true:success", "success:false:skipped"]);
});

// Row 725: required_job_results.sh judges only the jobs `required` needs, so a job left out of that list
// is never looked at. The pilot jobs run on main only and report through their own check.
const OUTSIDE_REQUIRED = ["required", "android_pilot", "android_pilot_required"];
const BEHIND_FAN_IN = { treehouse_native_variants: "treehouse_native" };

/** Every way a parsed flagship.yml hides a job or a flag from the required check. */
function routingViolations({ jobs }) {
  const out = [];
  const needs = (name) => [jobs[name]?.needs ?? []].flat();
  for (const name of Object.keys(jobs)) {
    if (OUTSIDE_REQUIRED.includes(name)) continue;
    const via = BEHIND_FAN_IN[name];
    if (via) {
      if (!needs(via).includes(name)) out.push(`${name} is not in ${via}.needs`);
      if (!needs("required").includes(via)) out.push(`${via} is not in required.needs`);
    } else if (!needs("required").includes(name)) out.push(`${name} is not in required.needs`);
  }
  const declared = Object.keys(jobs.changes.outputs);
  for (const [name, job] of Object.entries(jobs)) {
    for (const condition of [job.if, ...(job.steps ?? []).map((step) => step.if)]) {
      for (const [, flag] of String(condition ?? "").matchAll(/needs\.changes\.outputs\.([\w-]+)/g)) {
        if (!declared.includes(flag)) out.push(`${name} reads undeclared output ${flag}`);
      }
    }
  }
  // Actions evaluates needs.<job> for a job not listed in `needs` to an empty string, so a gate on it
  // silently skips the job every time.
  for (const [name, job] of Object.entries(jobs)) {
    const read = new Set([...JSON.stringify(job).matchAll(/\bneeds\.([\w-]+)\./g)].map(([, other]) => other));
    for (const other of read) {
      if (!needs(name).includes(other)) out.push(`${name} reads needs.${other} without needing ${other}`);
    }
  }
  return out;
}

test("every gated job reaches the required check and reads a declared flag", () => {
  assert.deepEqual(routingViolations(flagship), []);
});

test("a job dropped from required.needs is reported", () => {
  const copy = structuredClone(flagship);
  copy.jobs.required.needs = copy.jobs.required.needs.filter((name) => name !== "browser_starter");
  assert.deepEqual(routingViolations(copy), ["browser_starter is not in required.needs"]);
});

test("a job that reads a job it does not need is reported", () => {
  const copy = structuredClone(flagship);
  copy.jobs.browser_starter.needs = [];
  assert.deepEqual(routingViolations(copy), ["browser_starter reads needs.changes without needing changes"]);
});

test("a misspelled output in a job or a step condition is reported", () => {
  const copy = structuredClone(flagship);
  copy.jobs.browser_starter.if = "needs.changes.outputs.startr == \x27true\x27";
  copy.jobs.unit.steps.find((step) => step.if?.includes("outputs.township")).if =
    "needs.changes.outputs.townshp == \x27true\x27";
  assert.deepEqual(routingViolations(copy).sort(), [
    "browser_starter reads undeclared output startr",
    "unit reads undeclared output townshp",
  ]);
});

// 2026-12-25: a change that is only prose runs, in `unit`, the tests that read prose and not the full suite.
// The docs-only rows above gained prose_only for this.
const PROSE_STEP = "Prose pins (prose only change)";
const FULL_ONLY = "needs.changes.outputs.prose_only != \x27true\x27";
const PROSE_ONLY = "needs.changes.outputs.prose_only == \x27true\x27";
const proseStep = flagship.jobs.unit.steps.find((step) => step.name === PROSE_STEP);
assert.ok(proseStep, `unit has no step named ${PROSE_STEP}`);
const PINNED = proseStep.run.match(/test\/\S+_test\.exs/g).map((file) => `apps/lattice_core/${file}`);

test("unit runs the prose pins on a prose change and the full suite otherwise", () => {
  const { steps } = flagship.jobs.unit;
  assert.equal(flagship.jobs.changes.outputs.prose_only, "${{ steps.classify.outputs.prose_only }}");
  assert.equal(flagship.jobs.unit.if, undefined);
  assert.equal(proseStep.if, PROSE_ONLY);
  assert.equal(steps.find((step) => step.run === "mix test").if, FULL_ONLY);
  // These save what the job built; a prose run builds too little and would fill the key for good.
  for (const step of steps.filter((s) => /^actions\/(cache|setup-node)@/.test(s.uses ?? ""))) {
    assert.equal(step.if, FULL_ONLY, step.name);
  }
});

// Test files `unit` runs, plus app code, which a test can call to read a file for it.
const SCANNED = [
  "apps/*/test/*",
  "apps/*/test_support/*",
  "apps/*/lib/*",
  "scripts/tests/*",
  ...["lattice-client", "lattice-mobile-core", "lattice-shell-kit", "treehouse-tauri-shell"].flatMap((client) => [
    `clients/${client}/test/*`,
    `clients/${client}/scripts/*`,
  ]),
];
// Name prose paths without reading the repository\x27s prose in a test run.
const NOT_READERS = [
  "apps/lattice_core/lib/lattice/flagship/claims.ex", // read through Claims.validate, matched below
  "scripts/tests/flagship_routing.mjs", // paths as classifier input
  "scripts/tests/fly_image_dockerfile.mjs", // paths in a throwaway repository
];

/** A quoted or ~s/~w docs/, plans/ or .md path, or the call that checks the claimed documents exist. */
const QUOTED = /["'](?:[^"'`\n]*\/)?(?:docs|plans)(?:\/[^"'`\n]*)?["']|["'][^"'`\n]*\.md["']|Claims\.validate/;
// Elixir docs and comments put paths in backticks; only JS reads a path from a backtick string.
const TEMPLATE = /`(?:[^"'`\n]*\/)?(?:docs|plans)(?:\/[^"'`\n]*)?`|`[^"'`\n]*\.md`/;
const SIGIL = /~[sw][(\[{<|\/][^\n]*?(?:\b(?:docs|plans)\/|\.md\b)/i;
const readsProse = (file, text) => QUOTED.test(text) || SIGIL.test(text) || (!/\.exs?$/.test(file) && TEMPLATE.test(text));

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const readRepo = (file) => readFileSync(join(ROOT, file), "utf8");
const unlistedReaders = (files, read) =>
  files.filter((file) => readsProse(file, read(file)) && !PINNED.includes(file) && !NOT_READERS.includes(file));
const scanned = git(ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...SCANNED)
  .split("\0")
  .filter((file) => file && existsSync(join(ROOT, file)));

test("every test that reads prose is in the prose step", () => {
  assert.deepEqual(unlistedReaders(scanned, readRepo), []);
});

test("a new prose reader is reported", () => {
  const added = {
    "apps/x/test/a_test.exs": 'File.read!(Path.join(root, "docs/x.md"))',
    "apps/x/test/b_test.exs": 'File.read!(Path.join([root, "plans", name]))',
    "scripts/tests/c.mjs": "readFileSync(`${root}/README.md`)",
    "apps/x/test/d_test.exs": "File.read!(~s(docs/x.md))",
    "apps/x/test/e_test.exs": "Enum.map(~w[README.md], &File.read!/1)",
    "apps/x/test/f_test.exs": "# see `docs/x.md`",
  };
  assert.deepEqual(unlistedReaders(Object.keys(added), (file) => added[file]), Object.keys(added).slice(0, -1));
});

// `--only prose_pin` skips an untagged test without a word.
function untaggedReaders(file, text) {
  if (/@moduletag :prose_pin\b/.test(text)) return [];
  // Each chunk after the first is one test, also inside `describe`; its tag ends the chunk before it.
  const chunks = text.split(/^[ \t]+(?:test|property) /m);
  return chunks
    .slice(1)
    .filter((body, index) => readsProse(file, body) && !/@tag :prose_pin\n$/.test(chunks[index]))
    .map((body) => body.split("\n")[0]);
}

test("every prose pin is selected by the tag", () => {
  for (const file of PINNED) {
    const text = readRepo(file);
    assert.ok(readsProse(file, text), `${file} no longer reads prose`);
    assert.match(text, /@(?:module)?tag :prose_pin\b/, file);
    assert.deepEqual(untaggedReaders(file, text), [], file);
  }
});

test("an untagged prose test inside describe is reported", () => {
  const read = 'File.read!("docs/x.md")\n    end\n';
  const text = `  describe "d" do\n    @tag :prose_pin\n    test "tagged" do\n      ${read}\n    test "untagged" do\n      ${read}  end\n`;
  assert.deepEqual(untaggedReaders("apps/x/test/a_test.exs", text), ['"untagged" do']);
});

// Only a first-attempt pull request run may share a concurrency group or be cancelled: a group keeps a
// single pending run, so any other sharing lets a later arrival evict an earlier one before it starts,
// whatever cancel-in-progress says. A re-run may carry an older commit, so it has a group of its own.

/** Evaluate one `${{ }}` expression made of github.* reads, string literals, ==, && and ||. */
function evaluate(expression, github) {
  const js = expression
    .replace(/github\.(\w+)/g, (_, field) => {
      if (!Object.hasOwn(github, field)) throw new Error(`unknown field github.${field}`);
      return JSON.stringify(github[field]);
    })
    .replaceAll("==", "===");
  return Function(`"use strict"; return (${js});`)();
}

const interpolate = (text, github) =>
  String(text).replace(/\$\{\{(.*?)\}\}/g, (_, expression) => evaluate(expression, github));

/** One run of every kind, twice each, so that any sharing between distinct runs shows. */
const RUNS = ["pull_request", "push", "workflow_dispatch"]
  .flatMap((event_name) =>
    ["refs/pull/1/merge", "refs/pull/2/merge", "refs/heads/main"].flatMap((ref) =>
      [1, 2].flatMap((run_attempt) => [1, 2].map(() => ({ event_name, ref, run_attempt }))),
    ),
  )
  .map((run, index) => ({ ...run, run_id: 1000 + index }));

for (const [file, name] of [
  ["flagship.yml", "flagship"],
  ["formal.yml", "formal"],
  ["popcorn-spike.yml", "popcorn"],
]) {
  test(`${file} shares a group only between first attempts of one pull request`, () => {
    const { group, "cancel-in-progress": cancel } = parse(file).concurrency;
    const superseding = (run) => run.event_name === "pull_request" && run.run_attempt === 1;
    for (const run of RUNS) {
      assert.ok(interpolate(group, run).startsWith(`${name}-`));
      assert.equal(interpolate(cancel, run), String(run.event_name === "pull_request"));
      for (const other of RUNS.filter((candidate) => candidate !== run)) {
        assert.equal(
          interpolate(group, run) === interpolate(group, other),
          superseding(run) && superseding(other) && run.ref === other.ref,
          `${JSON.stringify(run)} and ${JSON.stringify(other)}`,
        );
      }
    }
  });
}

// A run that never starts cancels nothing, and a path filter is judged on the whole pull request diff: once a
// push reverts the last matching change, no run starts and the superseded one keeps going. So these
// workflows start on every pull request, and popcorn decides inside the run what to build.
/** Every way a parsed workflow can fail to start on a pull request. */
function triggerViolations(workflow) {
  // Ruby reads the YAML 1.1 key `on` as a boolean.
  const on = workflow.on ?? workflow.true;
  // A bare `pull_request:` parses as null, so presence is what tells it from a missing trigger.
  if (!Object.hasOwn(on, "pull_request")) return ["no pull_request trigger"];
  return ["paths", "paths-ignore", "branches", "branches-ignore", "types"]
    .filter((filter) => on.pull_request?.[filter] !== undefined)
    .map((filter) => `pull_request sets ${filter}`);
}

for (const file of ["flagship.yml", "formal.yml", "popcorn-spike.yml"]) {
  test(`${file} starts on every pull request`, () => assert.deepEqual(triggerViolations(parse(file)), []));
}

test("a missing or filtered pull_request trigger is reported", () => {
  assert.deepEqual(triggerViolations({ true: { push: null } }), ["no pull_request trigger"]);
  assert.deepEqual(triggerViolations({ true: { pull_request: { paths: ["x"] } } }), ["pull_request sets paths"]);
});

const popcorn = parse("popcorn-spike.yml").jobs;
const popcornClassify = popcorn.changes?.steps.find((step) => step.id === "classify").run;

test("the popcorn proof runs only when its classifier asks", () => {
  assert.deepEqual(popcorn.changes.outputs, { popcorn: "${{ steps.classify.outputs.popcorn }}" });
  assert.equal(popcorn["browser-proof"].needs, "changes");
  assert.equal(popcorn["browser-proof"].if, "needs.changes.outputs.popcorn == \x27true\x27");
});

const POPCORN_ROWS = [
  // [label, input, does the proof run]
  ["prose only", { paths: ["docs/x.md", "README.md"] }, false],
  ["another app", { paths: ["apps/township_web/x"] }, false],
  ["empty commit", {}, false],
  ...[
    "apps/lattice_popcorn_spike/x",
    "apps/lattice_core/lib/lattice/op.ex",
    "apps/lattice_server/x",
    "apps/lattice_demo/x",
    "mix.exs",
    "mix.lock",
    "config/config.exs",
    ".github/workflows/popcorn-spike.yml",
    "apps/lattice_core/caf\u00e9.ex",
  ].map((path) => [path, { paths: [path] }, true]),
  ["rename out of a watched app", { rename: ["apps/lattice_core/x", "docs/x.md"] }, true],
  ["dispatch", { paths: ["docs/x.md"], event: "workflow_dispatch" }, true],
  ["zero base", { paths: ["docs/x.md"], base: ZERO }, true],
  ["empty base", { paths: ["docs/x.md"], base: "" }, true],
  ["unresolvable base", { paths: ["docs/x.md"], base: "1".repeat(40) }, true],
];

for (const [label, input, due] of POPCORN_ROWS) {
  test(`popcorn classify: ${label}`, () => {
    assert.deepEqual(outputs(input, popcornClassify), { popcorn: String(due) });
  });
}

// Rows 692 and 765: the two checks stay wired. Neither test file can notice its own step being removed.
test("the mobile job fences the release bundle with the demo variables empty", () => {
  const step = flagship.jobs.treehouse_mobile.steps.find((s) => s.run?.trim() === "npm run export:fence");
  assert.ok(step, "no release bundle fence step");
  assert.equal(step.if, undefined);
  assert.equal(step["working-directory"], "clients/treehouse-mobile");
  assert.equal(step.env.EXPO_PUBLIC_TREEHOUSE_DEMO, "");
  assert.equal(step.env.EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN, "");
});

test("the unit job runs the dependency audit contract", () => {
  const command = "node --test scripts/tests/dependency_audit.mjs";
  assert.ok(flagship.jobs.unit.steps.some((s) => s.run?.trim() === command && s.if === undefined));
});
