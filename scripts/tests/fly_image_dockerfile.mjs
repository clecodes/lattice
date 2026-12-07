// Row 685: the CI image build must build the Dockerfile that fly.toml's [build] section names, so a
// change to fly.toml alone cannot leave CI building a different file from the one Fly builds. The
// test runs the workflow step's own shell body against synthetic fly.toml files, with a fake `docker`
// on PATH that records its arguments.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
function runIn(files, cwd = null) {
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
  const result = spawnSync("bash", ["-c", script], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
  let args = null;
  try { args = readFileSync(record, "utf8").trimEnd().split("\n"); } catch { /* docker never ran */ }
  return { status: result.status, args };
}

const dockerfileArg = (args) => args[args.indexOf("-f") + 1];

test("the real fly.toml in the checkout resolves to a Dockerfile in the checkout", () => {
  const { status, args } = runIn({}, repo);
  assert.equal(status, 0);
  const path = dockerfileArg(args);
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
  assert.equal(dockerfileArg(args), "deploy/alt/Dockerfile.x");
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
  assert.equal(dockerfileArg(args), "deploy/alt/Dockerfile.x");
});

test("a literal-string dockerfile with a quoted path in its comment builds the literal path", () => {
  const { status, args } = runIn({
    "fly.toml": "[build]\n  dockerfile = 'deploy/alt/Dockerfile.x' # old = \"deploy/fly-demo/Dockerfile\"\n",
    "deploy/alt/Dockerfile.x": "FROM scratch\n",
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.equal(status, 0);
  assert.equal(dockerfileArg(args), "deploy/alt/Dockerfile.x");
});

test("a comment on the [build] header still finds the dockerfile", () => {
  const { status, args } = runIn({
    "fly.toml": '[build] # Fly demo image\n  dockerfile = "deploy/fly-demo/Dockerfile"\n',
    "deploy/fly-demo/Dockerfile": "FROM scratch\n",
  });
  assert.equal(status, 0);
  assert.equal(dockerfileArg(args), "deploy/fly-demo/Dockerfile");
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
