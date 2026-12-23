// Rows 730, 301, 302 and 707: hosted CI survives a failed or stalled download.
//
// The scripts are run for real with stub binaries first on PATH. `timeout` is the real coreutils one
// (on macOS, Homebrew's). Nothing here reaches a network, a package manager or an Android SDK.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
  ["zero attempts", ["Thing", "0", "30", "fetch"]],
  ["a limit that is not a number", ["Thing", "3", "1m", "fetch"]],
  ["a zero limit, which would mean no limit", ["Thing", "3", "0", "fetch"]],
]) {
  test(`retry: refuses ${label} without running anything`, (t) => {
    const box = sandbox(t, { fetch: 'echo "fetch" >> "$CALL_LOG"' });
    const run = box.run("retry_download.sh", args);
    assert.equal(run.status, 64);
    assert.equal(box.calls("fetch").length, 0);
  });
}
