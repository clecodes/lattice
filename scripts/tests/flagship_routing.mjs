// Rows 688 and 725: which jobs a change needs, and what reaches the required check.
//
// The classifier stays inline in flagship.yml, so this runs the `run:` block of the `changes` job itself,
// with bash, against a throwaway git repository. Workflows are parsed with Ruby's YAML parser, as in
// workflow_secret_boundary.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

const FLAGS = ["core", "township", "treehouse", "legacy", "mobile", "starter"];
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
function outputs({ paths = [], rename, event = "pull_request", base }) {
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
    const run = spawnSync("bash", ["-c", classify], {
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
const ALL = FLAGS;

const ROWS = [
  // [label, input, flags that are true]
  ["township web", { paths: ["apps/township_web/x"] }, ["township", "starter"]],
  ["township shell", { paths: ["clients/township-tauri-shell/x"] }, ["township"]],
  ["township bench", { paths: ["apps/township_bench/x"] }, ["township"]],
  ["township scripts", { paths: ["scripts/township_x"] }, ["township"]],
  ["android pilot scripts", { paths: ["scripts/android-pilot/x"] }, ["township"]],
  ["township playwright config", { paths: ["playwright.township.config.mjs"] }, ["township"]],
  ["shell kit", { paths: ["clients/lattice-shell-kit/x"] }, ["treehouse", "mobile", "starter"]],
  [
    "enrollment fixture",
    { paths: ["clients/treehouse-tauri-shell/test/support/treehouse_enrollment_fixture.exs"] },
    ["treehouse", "mobile"],
  ],
  ["treehouse shell", { paths: ["clients/treehouse-tauri-shell/x"] }, ["treehouse"]],
  ["android witness validator", { paths: ["tools/android-witness-validator/x"] }, ["treehouse"]],
  ["treehouse scripts", { paths: ["scripts/treehouse_x"] }, ["treehouse"]],
  ["mobile app", { paths: ["clients/treehouse-mobile/x"] }, ["mobile"]],
  ["mobile docs", { paths: ["docs/treehouse-mobile/x.md"] }, ["mobile"]],
  ["server app", { paths: ["apps/lattice_server/x"] }, ["legacy"]],
  ["demo app", { paths: ["apps/lattice_demo/x"] }, ["legacy"]],
  ["stress app", { paths: ["apps/lattice_stress/x"] }, ["legacy"]],
  ["legacy scripts", { paths: ["scripts/lattice_x"] }, ["legacy"]],
  ["playwright config", { paths: ["playwright.config.mjs"] }, ["legacy"]],
  ["browser tests", { paths: ["tests/x"] }, ["legacy"]],
  ["pilot docs", { paths: ["docs/android_pilot_x.md"] }, ["township"]],
  ["township docs", { paths: ["docs/township_x.md"] }, ["township"]],
  ["docs", { paths: ["docs/x.md"] }, []],
  ["root prose", { paths: ["README.md"] }, []],
  ["ledger html", { paths: ["plans/decisions-2026-12-22.html"] }, []],
  ["ledger index", { paths: ["plans/README.md"] }, []],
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
