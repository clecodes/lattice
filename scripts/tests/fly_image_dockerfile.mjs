// Row 685: the CI image build must build the Dockerfile that fly.toml's [build] section names, so a
// change to fly.toml alone cannot leave CI building a different file from the one Fly builds. The
// test runs the workflow step's own shell body against synthetic fly.toml files, with a fake `docker`
// on PATH that records its arguments.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const workflow = readFileSync(join(repo, ".github/workflows/flagship.yml"), "utf8");

/** The shell body of one step in one job, as the runner would receive it. */
function stepScript(jobName, stepName) {
  const lines = workflow.split("\n");
  const jobStart = lines.indexOf(`  ${jobName}:`);
  assert.notEqual(jobStart, -1, `job ${jobName} exists`);
  let jobEnd = lines.findIndex((line, i) => i > jobStart && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line));
  if (jobEnd === -1) jobEnd = lines.length;
  const stepAt = lines.findIndex((line, i) => i > jobStart && i < jobEnd && line === `      - name: ${stepName}`);
  assert.notEqual(stepAt, -1, `step ${stepName} exists in ${jobName}`);
  // The step ends at the next step item or the end of the job, so a body is never borrowed from another step.
  let stepEnd = lines.findIndex((line, i) => i > stepAt && i < jobEnd && /^ {6}- /.test(line));
  if (stepEnd === -1) stepEnd = jobEnd;
  const keys = lines.slice(stepAt + 1, stepEnd).filter((line) => /^ {8}[A-Za-z0-9_-]+:/.test(line)).map((line) => line.trim().split(":")[0]);
  assert.equal(keys.includes("if"), false, `step ${stepName} always runs`);
  assert.equal(keys.includes("continue-on-error"), false, `step ${stepName} can fail the job`);
  const runAt = lines.findIndex((line, i) => i > stepAt && i < stepEnd && /^ {8}run: \|\s*$/.test(line));
  assert.notEqual(runAt, -1, `step ${stepName} has a block run body`);
  const body = [];
  for (let i = runAt + 1; i < stepEnd && (lines[i] === "" || lines[i].startsWith("          ")); i++) body.push(lines[i].slice(10));
  return body.join("\n");
}

const script = stepScript("browser_starter", "Build the Fly demo image");

/** Run the step in `cwd` (a fresh fixture directory unless given), with a fake docker that records its arguments. */
function runIn(files, cwd = null, prepare = null) {
  const scratch = mkdtempSync(join(tmpdir(), "fly-image-"));
  const dir = cwd ?? scratch;
  const bin = join(scratch, ".bin");
  mkdirSync(bin);
  const record = join(scratch, ".docker-args");
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${JSON.stringify(record)}\n`);
  chmodSync(join(bin, "docker"), 0o755);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  if (prepare) prepare(dir);
  const result = spawnSync("bash", ["-c", script], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
  let args = null;
  try { args = readFileSync(record, "utf8").trimEnd().split("\n"); } catch { /* docker never ran */ }
  return { status: result.status, args };
}

// The step passes each option as one `--name=value` argument, so docker cannot read a path as a flag or as stdin.
const optionArg = (args, name) => {
  const found = args.filter((arg) => arg.startsWith(`--${name}=`));
  assert.ok(found.length <= 1, `at most one --${name}`);
  return found.length === 1 ? found[0].slice(name.length + 3) : null;
};
const dockerfileArg = (args) => optionArg(args, "file");

test("the real fly.toml in the checkout resolves to a Dockerfile in the checkout", () => {
  const { status, args } = runIn({}, repo);
  assert.equal(status, 0);
  const path = dockerfileArg(args);
  assert.equal(path.startsWith("./"), true);
  assert.equal(readFileSync(join(repo, path), "utf8").length > 0, true);
  assert.equal(args.at(-1), ".");
});

test("a dockerfile path changed only in fly.toml is the one CI builds", () => {
  const { status, args } = runIn({
    "fly.toml": 'app = "x"\n\n[build]\n  dockerfile = "deploy/alt/Dockerfile.x"\n\n[env]\n  A = "1"\n',
    "deploy/alt/Dockerfile.x": "FROM scratch\n",
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.equal(status, 0);
  assert.equal(dockerfileArg(args), "./deploy/alt/Dockerfile.x");
});

test("a dockerfile key outside [build] is not used", () => {
  const { status, args } = runIn({
    "fly.toml": '[env]\n  dockerfile = "deploy/fly-demo/Dockerfile"\n',
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.notEqual(status, 0);
  assert.equal(args, null);
});

test("a missing [build] dockerfile fails without building", () => {
  const { status, args } = runIn({ "fly.toml": '[build]\n  image = "x"\n', "deploy/fly-demo/Dockerfile": "FROM scratch\n" });
  assert.notEqual(status, 0);
  assert.equal(args, null);
});

test("a configured Dockerfile that does not exist fails without building", () => {
  const { status, args } = runIn({
    "fly.toml": '[build]\n  dockerfile = "deploy/gone/Dockerfile"\n',
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.notEqual(status, 0);
  assert.equal(args, null);
});

test("a [build] table quoted inside a multiline string is not the real [build] table", () => {
  const { status, args } = runIn({
    "fly.toml": '[env]\n  NOTE = """\n[build]\ndockerfile = "deploy/fly-demo/Dockerfile"\n"""\n\n[build]\n  dockerfile = "deploy/alt/Dockerfile.x"\n',
    "deploy/alt/Dockerfile.x": "FROM scratch\n",
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.equal(status, 0);
  assert.equal(dockerfileArg(args), "./deploy/alt/Dockerfile.x");
});

test("a literal-string dockerfile with a quoted path in its comment builds the literal path", () => {
  const { status, args } = runIn({
    "fly.toml": "[build]\n  dockerfile = 'deploy/alt/Dockerfile.x' # old = \"deploy/fly-demo/Dockerfile\"\n",
    "deploy/alt/Dockerfile.x": "FROM scratch\n",
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.equal(status, 0);
  assert.equal(dockerfileArg(args), "./deploy/alt/Dockerfile.x");
});

test("a comment on the [build] header still finds the dockerfile", () => {
  const { status, args } = runIn({
    "fly.toml": '[build] # Fly demo image\n  dockerfile = "deploy/fly-demo/Dockerfile"\n',
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.equal(status, 0);
  assert.equal(dockerfileArg(args), "./deploy/fly-demo/Dockerfile");
});

test("a non-string dockerfile value fails without building", () => {
  const { status, args } = runIn({
    "fly.toml": '[build]\n  dockerfile = 123 # = "deploy/fly-demo/Dockerfile"\n',
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.notEqual(status, 0);
  assert.equal(args, null);
});

test("a fly.toml that is not valid TOML fails without building", () => {
  const { status, args } = runIn({
    "fly.toml": '[build]\n  dockerfile = "deploy/fly-demo/Dockerfile"\n  dockerfile = "deploy/fly-demo/Dockerfile"\n',
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.notEqual(status, 0);
  assert.equal(args, null);
});

test("a dockerfile path that leaves the checkout fails without building", () => {
  const outside = mkdtempSync(join(tmpdir(), "fly-outside-"));
  writeFileSync(join(outside, "Dockerfile"), "FROM scratch\n");
  const { status, args } = runIn({ "fly.toml": `[build]\n  dockerfile = ${JSON.stringify(join(outside, "Dockerfile"))}\n` });
  assert.notEqual(status, 0);
  assert.equal(args, null);
});

test("a relative dockerfile path that climbs out of the checkout to an existing file fails without building", () => {
  const parent = mkdtempSync(join(tmpdir(), "fly-parent-"));
  const checkout = join(parent, "checkout");
  mkdirSync(checkout);
  mkdirSync(join(parent, "other/deploy/fly-demo"), { recursive: true });
  writeFileSync(join(parent, "other/deploy/fly-demo/Dockerfile"), "FROM scratch\n");
  const { status, args } = runIn({ "fly.toml": '[build]\n  dockerfile = "../other/deploy/fly-demo/Dockerfile"\n' }, checkout);
  assert.notEqual(status, 0);
  assert.equal(args, null);
});

// The changes job routes deploy/* to core (which runs this job), but *.md and some other prefixes elsewhere, so a
// Dockerfile kept outside deploy/, or named *.md, could change on its own without this job running.
for (const path of ["deploy/fly-demo/Dockerfile.md", "docs/Dockerfile", "clients/treehouse-mobile/Dockerfile", "Dockerfile", "-"]) {
  test(`a Dockerfile at ${JSON.stringify(path)}, outside deploy/ or named *.md, fails without building`, () => {
    const { status, args } = runIn({ "fly.toml": `[build]\n  dockerfile = ${JSON.stringify(path)}\n`, [path]: "FROM scratch\n" });
    assert.notEqual(status, 0);
    assert.equal(args, null);
  });
}

test("a configured symlink outside deploy/ that points into deploy/ fails without building", () => {
  // A docs-only change could retarget the link without running this job.
  const { status, args } = runIn({
    "fly.toml": '[build]\n  dockerfile = "docs/Dockerfile"\n',
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  }, null, (dir) => { mkdirSync(join(dir, "docs")); symlinkSync("../deploy/fly-demo/Dockerfile", join(dir, "docs/Dockerfile")); });
  assert.notEqual(status, 0);
  assert.equal(args, null);
});

test("a symlink under deploy/ that points outside deploy/ fails without building", () => {
  const { status, args } = runIn({
    "fly.toml": '[build]\n  dockerfile = "deploy/link/Dockerfile"\n',
    "docs/Dockerfile.md": "FROM scratch\n",
  }, null, (dir) => { mkdirSync(join(dir, "deploy/link"), { recursive: true }); symlinkSync("../../docs/Dockerfile.md", join(dir, "deploy/link/Dockerfile")); });
  assert.notEqual(status, 0);
  assert.equal(args, null);
});

test("a [build] build-target is the stage CI builds", () => {
  const { status, args } = runIn({
    "fly.toml": '[build]\n  dockerfile = "deploy/fly-demo/Dockerfile"\n  build-target = "missing-stage"\n',
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.equal(status, 0);
  assert.equal(optionArg(args, "target"), "missing-stage");
  assert.equal(dockerfileArg(args), "./deploy/fly-demo/Dockerfile");
});

test("no build-target builds the default stage", () => {
  const { status, args } = runIn({ "fly.toml": '[build]\n  dockerfile = "deploy/fly-demo/Dockerfile"\n', "deploy/fly-demo/Dockerfile": "FROM scratch\n" });
  assert.equal(status, 0);
  assert.equal(optionArg(args, "target"), null);
});

for (const extra of ['build-target = 7', '[build.args]\n  A = "1"', 'ignorefile = "deploy/x.dockerignore"', 'image = "x"']) {
  test(`a [build] setting CI does not reproduce (${extra.split("\n")[0]}) fails without building`, () => {
    const { status, args } = runIn({
      "fly.toml": `[build]\n  dockerfile = "deploy/fly-demo/Dockerfile"\n${extra}\n`,
      "deploy/fly-demo/Dockerfile": "FROM scratch\n",
    });
    assert.notEqual(status, 0);
    assert.equal(args, null);
  });
}

test("a Dockerfile named like a docker option is still read as a file", () => {
  const { status, args } = runIn({ "fly.toml": '[build]\n  dockerfile = "deploy/-"\n', "deploy/-": "FROM scratch\n" });
  assert.equal(status, 0);
  assert.equal(dockerfileArg(args), "./deploy/-");
});
