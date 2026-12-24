// Rows 730, 301, 302 and 707: hosted CI survives a failed or stalled download.
//
// The scripts are run for real with stub binaries first on PATH. `timeout` is the real coreutils one
// (on macOS, Homebrew's). Nothing here reaches a network, a package manager or an Android SDK.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const WORKFLOWS = fileURLToPath(new URL("../../.github/workflows/", import.meta.url));
const SCRIPTS = fileURLToPath(new URL("../../.github/scripts/", import.meta.url));

/** A temporary directory with a `bin` of stubs, a call log, and a way to run a script against them. */
function sandbox(t, stubs = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ci-downloads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const stub = (path, body) => {
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o755);
  };
  const all = {
    sleep: 'echo "sleep $*" >> "$CALL_LOG"',
    sudo: 'echo "sudo $*" >> "$CALL_LOG"\nexec "$@"',
    ...stubs,
  };
  for (const [name, body] of Object.entries(all)) stub(join(bin, name), body);
  return {
    dir,
    bin,
    stub,
    calls: (prefix = "") => readFileSync(log, "utf8").split("\n").filter((line) => line && line.startsWith(prefix)),
    run(script, args = [], env = {}) {
      // bash exits non-zero for a missing script, which would satisfy a test that expects a refusal.
      assert.ok(existsSync(join(SCRIPTS, script)), `${script} is missing`);
      return spawnSync("bash", [join(SCRIPTS, script), ...args], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALL_LOG: log, STATE: dir, ...env },
      });
    },
  };
}

const lines = (text, pattern) => text.split("\n").filter((line) => pattern.test(line));

test("retry: a command that fails twice then succeeds", (t) => {
  const box = sandbox(t, { fetch: 'echo "fetch $*" >> "$CALL_LOG"\n[ "$(grep -c ^fetch "$CALL_LOG")" -ge 3 ]' });
  const run = box.run("retry_download.sh", ["Thing", "3", "30", "fetch", "a b"]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(box.calls("fetch"), ["fetch a b", "fetch a b", "fetch a b"]);
  assert.deepEqual(box.calls("sleep"), ["sleep 15", "sleep 30"]);
  assert.equal(lines(run.stdout, /^::warning::Thing:/).length, 2);
  assert.equal(lines(run.stdout, /^::error::/).length, 0);
});

test("retry: a command that always fails is run exactly N times and then fails loudly", (t) => {
  const box = sandbox(t, { fetch: 'echo "fetch" >> "$CALL_LOG"\nexit 7' });
  const run = box.run("retry_download.sh", ["Thing", "3", "30", "fetch"]);
  assert.equal(run.status, 7);
  assert.equal(box.calls("fetch").length, 3);
  assert.equal(box.calls("sleep").length, 2);
  assert.match(run.stdout, /^::error::Thing: gave up after 3 attempts \(last exit 7\)$/m);
});

test("retry: a hung command is killed at the limit and counts as an attempt", (t) => {
  const box = sandbox(t, { fetch: 'echo "fetch" >> "$CALL_LOG"\n/bin/sleep 30' });
  const started = Date.now();
  const run = box.run("retry_download.sh", ["Thing", "2", "1", "fetch"]);
  assert.ok(Date.now() - started < 20_000, "the limit did not stop the command");
  assert.equal(run.status, 124);
  assert.equal(box.calls("fetch").length, 2);
  assert.match(run.stdout, /gave up after 2 attempts \(last exit 124\)/);
});

test("retry: sudo stays outside timeout, so the signal reaches the root process", (t) => {
  const box = sandbox(t, { fetch: 'echo "fetch $*" >> "$CALL_LOG"' });
  const run = box.run("retry_download.sh", ["Thing", "2", "30", "sudo", "fetch", "update"]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(box.calls("sudo"), ["sudo timeout -k 10 30 fetch update"]);
  assert.deepEqual(box.calls("fetch"), ["fetch update"]);
});

for (const [label, args] of [
  ["no command", ["Thing", "3", "30"]],
  ["sudo with no command", ["Thing", "3", "30", "sudo"]],
  ["zero attempts", ["Thing", "0", "30", "fetch"]],
  ["a limit that is not a number", ["Thing", "3", "1m", "fetch"]],
  ["a zero limit, which would mean no limit", ["Thing", "3", "0", "fetch"]],
]) {
  test(`retry: refuses ${label} without running anything`, (t) => {
    const box = sandbox(t, { fetch: 'echo "fetch" >> "$CALL_LOG"' });
    const run = box.run("retry_download.sh", args);
    assert.equal(run.status, 64);
    assert.equal(box.calls("fetch").length, 0);
    assert.equal(box.calls("sudo").length, 0);
  });
}

const NDK = "ndk/27.1.12297006";

/** A sandbox with an ANDROID_HOME whose sdkmanager logs its answer and arguments, then runs `body`. */
function androidSandbox(t, body) {
  const box = sandbox(t);
  const home = join(box.dir, "android");
  const tools = join(home, "cmdline-tools/latest/bin");
  mkdirSync(tools, { recursive: true });
  box.stub(join(tools, "sdkmanager"), `read -r answer\necho "sdkmanager $answer $*" >> "$CALL_LOG"\n${body}`);
  return { ...box, home, install: (env = {}) => box.run("android_sdk_install.sh", [], { ANDROID_HOME: home, ...env }) };
}
const PACKAGE_DIRS = [NDK, "platforms/android-36", "build-tools/36.0.0"];
/** What sdkmanager does for one package it has installed in full. */
const unpack = (dir) =>
  `mkdir -p "$ANDROID_HOME/${dir}" && touch "$ANDROID_HOME/${dir}/package.xml"` +
  (dir === NDK ? ` "$ANDROID_HOME/${dir}/source.properties"` : "");
const UNPACK = PACKAGE_DIRS.map(unpack).join("\n");

test("sdk: accepts the licences, installs the three packages and finds the NDK", (t) => {
  const box = androidSandbox(t, UNPACK);
  const run = box.install();
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(box.calls("sdkmanager"), ["sdkmanager y --install ndk;27.1.12297006 platforms;android-36 build-tools;36.0.0"]);
});

for (const missing of PACKAGE_DIRS) {
  test(`sdk: fails when sdkmanager exits 0 but leaves no ${missing}`, (t) => {
    const box = androidSandbox(t, PACKAGE_DIRS.filter((dir) => dir !== missing).map(unpack).join("\n"));
    assert.notEqual(box.install().status, 0);
    assert.equal(box.calls("sdkmanager").length, 1);
  });
}

test("sdk: fails when the NDK has package.xml but no source.properties", (t) => {
  const box = androidSandbox(t, `${UNPACK}\nrm "$ANDROID_HOME/${NDK}/source.properties"`);
  assert.notEqual(box.install().status, 0);
  assert.equal(box.calls("sdkmanager").length, 1);
});

test("sdk: fails when sdkmanager fails, even with an NDK already there", (t) => {
  const box = androidSandbox(t, `${UNPACK}\nexit 1`);
  assert.notEqual(box.install().status, 0);
  assert.equal(box.calls("sdkmanager").length, 1);
});

for (const dir of PACKAGE_DIRS) {
  test(`sdk: clears ${dir} without package.xml before installing, and keeps it with one`, (t) => {
    for (const complete of [false, true]) {
      const box = androidSandbox(t, UNPACK);
      const path = join(box.home, dir);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "leftover"), "");
      if (complete) writeFileSync(join(path, "package.xml"), "");
      assert.equal(box.install().status, 0);
      assert.equal(existsSync(join(path, "leftover")), complete);
    }
  });
}

test("sdk: refuses to run without ANDROID_HOME", (t) => {
  const box = androidSandbox(t, UNPACK);
  const run = box.install({ ANDROID_HOME: "" });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /ANDROID_HOME is not set/);
  assert.equal(box.calls("sdkmanager").length, 0);
});

// The workflows, parsed with the YAML parser in Ruby, as the sibling workflow tests do.
const PARSE = `require "yaml"; require "json"; require "date"
puts JSON.generate(ARGV.to_h { |p| [File.basename(p), YAML.safe_load(File.read(p), permitted_classes: [Date, Time, Symbol])] })`;
const parsed = spawnSync(
  "ruby",
  ["-e", PARSE, ...readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name)).map((name) => join(WORKFLOWS, name))],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
);
if (parsed.status !== 0) throw new Error(`ruby is needed to parse workflow YAML: ${parsed.error?.message ?? parsed.stderr}`);
const workflows = JSON.parse(parsed.stdout);

/** Every step of every workflow, with the job it belongs to. */
const steps = Object.entries(workflows).flatMap(([file, doc]) =>
  Object.entries(doc.jobs).flatMap(([job, body]) => (body.steps ?? []).map((step, index) => ({ file, job, index, step }))),
);
const runsOf = (pattern) => steps.filter(({ step }) => pattern.test(step.run ?? ""));

/** Every workflow `run` block and every CI shell script other than the helper itself. */
const sources = [
  ...steps.filter(({ step }) => step.run).map(({ file, job, step }) => ({ where: `${file} ${job}: ${step.name}`, text: step.run })),
  ...readdirSync(SCRIPTS)
    .filter((name) => name !== "retry_download.sh")
    .map((name) => ({ where: name, text: readFileSync(join(SCRIPTS, name), "utf8") })),
];

const INVOCATION = /retry_download\.sh"?\s+"[^"]+"\s+([1-9]\d*)\s+([1-9]\d*)\s+(.+?)\s*$/;

/** Each use of the helper: its attempts, limit and wrapped command. A use it cannot read has no command. */
function uses(list) {
  return list.flatMap(({ where, text }) =>
    text
      .replace(/\\\n\s*/g, "")
      .split("\n")
      .filter((line) => !/^\s*#/.test(line) && line.includes("retry_download.sh"))
      .map((line) => {
        const match = INVOCATION.exec(line);
        return { where, attempts: Number(match?.[1]), limit: Number(match?.[2]), command: match?.[3] ?? null };
      }),
  );
}

// Downloads that are safe to run again. A build or a test never belongs here: a retry hides its failure.
const ALLOWED = [
  "bash .github/scripts/android_sdk_install.sh",
  "sudo apt-get update --error-on=any",
  "sudo apt-get install -y --download-only \"${packages[@]}\"",
];
const notAllowed = (list) => uses(list).filter((use) => !ALLOWED.includes(use.command));

/** The longest the helper can take, in seconds. */
const worstSeconds = ({ attempts, limit }) => attempts * (limit + 10) + (15 * attempts * (attempts - 1)) / 2;

/** The helper calls in a step must fit under the step's own timeout. */
function assertCapped(step, where, calls) {
  const needed = calls.reduce((sum, call) => sum + worstSeconds(call), 0);
  assert.ok(step["timeout-minutes"] * 60 >= needed, `${where} needs a step timeout of at least ${needed} seconds`);
}

test("workflow: the helper wraps the allowed downloads and nothing else", () => {
  assert.deepEqual(notAllowed(sources), []);
  assert.deepEqual([...new Set(uses(sources).map((use) => use.command))].sort(), [...ALLOWED].sort());
});

for (const [label, text] of [
  ["a test run", '.github/scripts/retry_download.sh "Tests" 3 600 mix test'],
  ["a build behind an allowed command", '.github/scripts/retry_download.sh "x" 3 60 sudo apt-get update --error-on=any && ./gradlew check'],
  ["a continued line", '.github/scripts/retry_download.sh "x" 2 60 \\\n  npm run build'],
  ["zero attempts", '.github/scripts/retry_download.sh "x" 0 60 sudo apt-get update --error-on=any'],
  ["a zero limit", '.github/scripts/retry_download.sh "x" 3 0 sudo apt-get update --error-on=any'],
  ["a helper held in a variable", "retry=.github/scripts/retry_download.sh"],
]) {
  test(`workflow: a wrapped command outside the allowlist is reported: ${label}`, () => {
    assert.equal(notAllowed([...sources, { where: "fixture", text }]).length, 1);
  });
}

test("workflow: the four Android jobs install the NDK through the helper, under a step timeout", () => {
  // The packages are named in the script alone, so no step can install them unretried.
  assert.deepEqual(runsOf(/ndk;/), []);
  const installs = runsOf(/android_sdk_install\.sh/);
  assert.deepEqual(installs.map(({ job }) => job).sort(), [
    "android_pilot",
    "android_pilot_verify",
    "treehouse_android_launch",
    "treehouse_android_preview",
  ]);
  for (const { job, step } of installs) {
    const calls = uses([{ where: job, text: step.run }]);
    assert.deepEqual(calls.map((call) => call.command), ["bash .github/scripts/android_sdk_install.sh"], job);
    assertCapped(step, job, calls);
  }
});

const PACKAGES =
  "libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev";

/** A sandbox whose apt-get logs its arguments and fails for the phase named in FAIL. */
function aptSandbox(t) {
  return sandbox(t, {
    "apt-get": [
      'echo "apt-get $*" >> "$CALL_LOG"',
      'case " $* " in *" --download-only "*) phase=download ;; *) phase=install ;; esac',
      '[ "$phase" != "${FAIL:-}" ]',
    ].join("\n"),
  });
}

test("tauri: downloads first, then installs from the archives alone", (t) => {
  const box = aptSandbox(t);
  const run = box.run("tauri_apt_install.sh");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(box.calls("apt-get"), [
    `apt-get install -y --download-only ${PACKAGES}`,
    `apt-get install -y --no-download ${PACKAGES}`,
  ]);
});

test("tauri: a download that keeps failing never reaches the install", (t) => {
  const box = aptSandbox(t);
  assert.notEqual(box.run("tauri_apt_install.sh", [], { FAIL: "download" }).status, 0);
  assert.deepEqual(box.calls("apt-get"), Array(2).fill(`apt-get install -y --download-only ${PACKAGES}`));
});

test("tauri: a failing install runs once, because retrying dpkg is not safe", (t) => {
  const box = aptSandbox(t);
  assert.notEqual(box.run("tauri_apt_install.sh", [], { FAIL: "install" }).status, 0);
  assert.equal(box.calls("apt-get install -y --no-download").length, 1);
});

// Without --error-on=any, apt-get update only warns on a transient fetch error, keeps the old index and
// exits 0. The stub does the same.
test("apt index: a transient fetch error is retried, then fails", (t) => {
  const box = sandbox(t, {
    "apt-get": [
      'echo "apt-get $*" >> "$CALL_LOG"',
      'echo "W: Failed to fetch" >&2',
      'case " $* " in *" --error-on=any "*) exit 100 ;; esac',
    ].join("\n"),
    tee: "cat > /dev/null",
  });
  const run = box.run("apt_archive_cache.sh", [], { APT_ARCHIVE_CACHE: join(box.dir, "apt"), RUNNER_TEMP: box.dir });
  assert.notEqual(run.status, 0);
  assert.equal(box.calls("apt-get").length, 3);
  assert.match(run.stdout, /^::error::apt index update: gave up after 3 attempts/m);
});

test("workflow: every apt index verification step has a timeout that fits the retries", () => {
  const update = uses(sources).filter((use) => use.where === "apt_archive_cache.sh");
  assert.deepEqual(update.map((use) => use.command), ["sudo apt-get update --error-on=any"]);
  const callers = runsOf(/apt_archive_cache\.sh/);
  assert.deepEqual(callers.map(({ job }) => job).sort(), ["treehouse_native_variants", "unit", "verify"]);
  for (const { job, step } of callers) assertCapped(step, job, update);
});

test("workflow: both Tauri prerequisite steps use the one script, under a timeout that fits it", () => {
  const downloads = uses(sources).filter((use) => use.where === "tauri_apt_install.sh");
  assert.equal(downloads.length, 1);
  assert.deepEqual(runsOf(/libwebkit2gtk/), []);
  const callers = runsOf(/tauri_apt_install\.sh/);
  assert.deepEqual(callers.map(({ job }) => job).sort(), ["treehouse_native_variants", "unit"]);
  // This bounds the download only. The dpkg install that follows gets what is left of the step cap.
  for (const { job, step } of callers) assertCapped(step, job, downloads);
});

test("workflow: the apt caches that restore Tauri archives are keyed on the package list", () => {
  for (const job of ["unit", "treehouse_native_variants"]) {
    const restore = steps.find((s) => s.job === job && /-apt-(tauri|treehouse-native)-/.test(s.step.with?.key ?? ""));
    assert.ok(restore, job);
    for (const script of ["tauri_apt_install.sh", "retry_download.sh"]) {
      assert.ok(restore.step.with.key.includes(`'.github/scripts/${script}'`), `${job}: ${script}`);
    }
  }
});

const GRADLE_PROPERTIES = [
  "systemProp.org.gradle.internal.repository.max.tentatives=6",
  "systemProp.org.gradle.internal.repository.initial.backoff=2000",
  "systemProp.org.gradle.internal.network.retry.max.attempts=6",
  "systemProp.org.gradle.internal.network.retry.initial.backOff=2000",
  "systemProp.org.gradle.internal.http.connectionTimeout=30000",
  "systemProp.org.gradle.internal.http.socketTimeout=30000",
];

test("gradle: appends the retry properties to the user home, keeping what is there", (t) => {
  for (const before of [null, "org.gradle.jvmargs=-Xmx2g\n", "no.final.newline=true"]) {
    const box = sandbox(t);
    const home = join(box.dir, "gradle-home");
    if (before !== null) {
      mkdirSync(home);
      writeFileSync(join(home, "gradle.properties"), before);
    }
    const run = box.run("gradle_download_retries.sh", [], { GRADLE_USER_HOME: home });
    assert.equal(run.status, 0, run.stderr);
    const written = readFileSync(join(home, "gradle.properties"), "utf8").split("\n").filter(Boolean);
    assert.deepEqual(written, [...(before ? [before.trimEnd()] : []), ...GRADLE_PROPERTIES]);
  }
});

test("gradle: uses ~/.gradle when GRADLE_USER_HOME is unset", (t) => {
  const box = sandbox(t);
  const run = box.run("gradle_download_retries.sh", [], { GRADLE_USER_HOME: "", HOME: box.dir });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(box.dir, ".gradle/gradle.properties")));
});

// Gradle, directly or through the Tauri Android build.
const RUNS_GRADLE = /\bgradlew\b|tauri (-- )?android|tauri:android/;

test("workflow: a Gradle command is recognised in each spelling the workflows use", () => {
  for (const run of ["./gradlew check", "npm run tauri -- android build", "npm run tauri:android:build:release"]) {
    assert.match(run, RUNS_GRADLE);
  }
  assert.doesNotMatch(".github/scripts/gradle_download_retries.sh", RUNS_GRADLE);
});

test("workflow: every job that runs Gradle writes the retry properties first", () => {
  const gradle = runsOf(RUNS_GRADLE);
  const jobs = [...new Set(gradle.map(({ file, job }) => `${file} ${job}`))].sort();
  assert.deepEqual(jobs, [
    "flagship.yml android_pilot",
    "flagship.yml android_pilot_verify",
    "flagship.yml treehouse_android_launch",
    "flagship.yml treehouse_android_preview",
  ]);
  for (const name of jobs) {
    const own = (list) => list.filter(({ file, job }) => `${file} ${job}` === name);
    const [setup] = own(runsOf(/gradle_download_retries\.sh/));
    assert.ok(setup, `${name} never writes the properties`);
    for (const later of own(gradle)) {
      assert.ok(setup.index < later.index, `${name}: ${later.step.name} runs Gradle before the properties exist`);
      // A condition on the setup step must not be able to skip it while Gradle still runs.
      if (setup.step.if !== undefined) assert.equal(setup.step.if, later.step.if, `${name}: ${later.step.name}`);
    }
  }
});

/** Steps that cache anything under a Gradle home. */
const gradleCaches = steps.filter(({ step }) => String(step.with?.path ?? "").includes(".gradle"));
const CACHE_SHA = "0057852bfaa89a56745cba8c7296529d2fc39830";
const ANDROID_CACHE_JOBS = ["treehouse_android_launch", "treehouse_android_preview"];
const byHalf = (half) => gradleCaches.filter(({ step }) => step.uses === `actions/cache/${half}@${CACHE_SHA}`);

test("cache: only the Treehouse Android jobs cache Gradle, and only the preview job on main saves", () => {
  const restores = byHalf("restore");
  const saves = byHalf("save");
  assert.equal(restores.length + saves.length, gradleCaches.length, "a Gradle cache uses another action");
  assert.deepEqual(restores.map(({ job }) => job).sort(), ANDROID_CACHE_JOBS);
  assert.deepEqual(saves.map(({ job }) => job), ["treehouse_android_preview"]);
  const [save] = saves;
  assert.equal(
    save.step.if,
    `github.event_name == 'push' && github.ref == 'refs/heads/main' && steps.gradle_cache.outputs.cache-hit != 'true'`,
  );
  assert.equal(save.step.with.key, "${{ steps.gradle_cache.outputs.cache-primary-key }}");
});

test("cache: both jobs restore the same path and exact key, before Gradle runs", () => {
  const restores = byHalf("restore");
  const [save] = byHalf("save");
  // actions/cache derives the entry version from the path text, so save and restore must agree.
  for (const { job, index, step } of restores) {
    assert.equal(step.id, "gradle_cache", job);
    assert.equal(step.with.path, save.step.with.path, job);
    assert.equal(step.with.key, restores[0].step.with.key, job);
    assert.equal(step.with["restore-keys"], undefined, job);
    const first = runsOf(RUNS_GRADLE).find((later) => later.job === job);
    assert.ok(index < first.index, job);
  }
  assert.equal(save.step.with.path.trim(), "~/.gradle/caches/modules-2");
  assert.ok(runsOf(RUNS_GRADLE).every((run) => run.job !== save.job || run.index < save.index));
  // An exclusion pattern does not reach inside a cached directory, so the lock files are removed.
  const drop = steps.find((s) => s.job === save.job && s.index === save.index - 1);
  assert.equal(drop.step.if, save.step.if);
  for (const name of ["modules-2.lock", "gc.properties"]) assert.ok(drop.step.run.includes(`caches/modules-2/${name}`), name);
});

test("cache: every file pattern in the key matches a tracked file", () => {
  const { key } = byHalf("restore")[0].step.with;
  const patterns = [.../hashFiles\(([^)]*)\)/.exec(key)[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  assert.ok(patterns.length >= 6);
  for (const pattern of patterns) {
    const found = spawnSync("git", ["ls-files", "--", `:(glob)${pattern}`], { cwd: ROOT, encoding: "utf8" });
    assert.equal(found.status, 0, found.stderr);
    assert.notEqual(found.stdout.trim(), "", `${pattern} matches no tracked file, so it would never change the key`);
  }
});
