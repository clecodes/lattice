import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FENCED_LITERALS, KNOWN_APP_STRING, fenceViolations } from "../support/export_fence.mjs";

// Row 692: the release bundle holds no demo or self-check literal. The source import graph is checked by
// demo_fence.test.mts; this checks what Metro and Hermes actually wrote.

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BUNDLE = "_expo/static/js/ios/index-0.hbc";

const metadata = (bundle: string) => JSON.stringify({ fileMetadata: { ios: { bundle } } });

/** An export directory holding the given files, removed after the test. It names BUNDLE as its iOS bundle. */
function exportDir(t: { after(fn: () => void): void }, files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), "export-fence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries({ "metadata.json": metadata(BUNDLE), ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

test("the fence covers the demo and self-check literals", () => {
  assert.deepEqual(
    [...FENCED_LITERALS],
    [
      "lattice-demo-wss",
      "EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN",
      "DEMO_KEYS_PUBLIC",
      "Their keys are public",
      "Run Self-check",
      "demo-endpoints.json",
      "treehouse_selfcheck_throwaway_v1",
      "treehouse_selfcheck_v1.db",
      "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    ],
  );
});

test("a bundle with the known app string and no fenced literal passes", (t) => {
  const dir = exportDir(t, { [BUNDLE]: `\0\x01${KNOWN_APP_STRING}\0` });
  assert.deepEqual(fenceViolations(dir), []);
});

for (const literal of FENCED_LITERALS) {
  for (const encoding of ["utf8", "utf16le"] as const) {
    // Hermes stores a string that holds any non-ASCII character as UTF-16.
    test(`${literal} stored as ${encoding} is reported with its file`, (t) => {
      const dir = exportDir(t, {
        [BUNDLE]: KNOWN_APP_STRING,
        "_expo/static/js/ios/chunk.hbc": Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(`x ${literal} y`, encoding)]),
      });
      assert.deepEqual(fenceViolations(dir), [`_expo/static/js/ios/chunk.hbc: holds "${literal}"`]);
    });
  }
}

const NO_BUNDLE = `the iOS bundle ${BUNDLE} is missing`;

for (const [label, files, reason] of [
  ["an export with no script", {}, NO_BUNDLE],
  ["a source map alone", { [`${BUNDLE}.map`]: KNOWN_APP_STRING }, NO_BUNDLE],
  ["a bundle it does not name", { "_expo/static/js/ios/other.hbc": KNOWN_APP_STRING }, NO_BUNDLE],
  ["unreadable metadata", { "metadata.json": "{", [BUNDLE]: KNOWN_APP_STRING }, "no readable metadata.json"],
  ["metadata with no iOS entry", { "metadata.json": "{}", [BUNDLE]: KNOWN_APP_STRING }, "metadata.json names no iOS Hermes bundle"],
  [
    "metadata that names a source map",
    { "metadata.json": metadata(`${BUNDLE}.map`), [`${BUNDLE}.map`]: KNOWN_APP_STRING },
    "metadata.json names no iOS Hermes bundle",
  ],
] as const) {
  test(`${label} fails`, (t) => {
    assert.deepEqual(fenceViolations(exportDir(t, files)), [reason]);
  });
}

test("metadata that names a bundle outside the iOS output directory fails", (t) => {
  for (const [name, at] of [
    ["_expo/static/js/ios/../../../../assets/old.hbc", "assets/old.hbc"],
    ["_expo/static/js/ios/../android/old.hbc", "_expo/static/js/android/old.hbc"],
  ] as const) {
    const dir = exportDir(t, { "metadata.json": metadata(name), [at]: KNOWN_APP_STRING });
    assert.deepEqual(fenceViolations(dir), ["metadata.json names no iOS Hermes bundle"]);
  }
});

const LINKED = "the iOS bundle is reached through a link";

for (const [label, link, target] of [
  // A clean bundle of an earlier run, beside the name this export reports.
  ["a bundle that is a link to another file of the output", BUNDLE, "_expo/static/js/ios/earlier.hbc"],
  ["a bundle that is a link to a file outside the output", BUNDLE, "assets/earlier.hbc"],
  ["an iOS output directory that is a link", "_expo/static/js/ios", "assets"],
] as const) {
  test(`${label} fails`, (t) => {
    const at = link === BUNDLE ? target : "assets/index-0.hbc";
    const dir = exportDir(t, { [at]: KNOWN_APP_STRING });
    mkdirSync(dirname(join(dir, link)), { recursive: true });
    symlinkSync(join(dir, target), join(dir, link));
    assert.deepEqual(fenceViolations(dir), [LINKED]);
  });
}

test("the known app string in another file does not stand in for the one in the bundle", (t) => {
  const dir = exportDir(t, { [BUNDLE]: "nothing the app says", [`${BUNDLE}.map`]: KNOWN_APP_STRING });
  assert.deepEqual(fenceViolations(dir), [`the iOS bundle does not hold the known app string "${KNOWN_APP_STRING}"`]);
});

test("the script exits non-zero on a violation or a missing argument, and zero on a clean export", (t) => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", join(APP, "test/support/export_fence.mts"), ...args], {
      cwd: APP,
      encoding: "utf8",
    });
  const clean = run(exportDir(t, { [BUNDLE]: KNOWN_APP_STRING }));
  assert.equal(clean.status, 0, clean.stderr);
  const dirty = run(exportDir(t, { [BUNDLE]: `${KNOWN_APP_STRING} DEMO_KEYS_PUBLIC` }));
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /index-0\.hbc: holds "DEMO_KEYS_PUBLIC"/);
  assert.equal(run().status, 1);
});

// What CI runs is `npm run export:fence`, so it is run here as written, in a copy of the app whose `expo` is
// a stub. FAKE_EXPO picks what the stub does; FAKE_MARK orders two runs.
const STUB = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const mode = process.env.FAKE_EXPO;
const mark = process.env.FAKE_MARK;
if (args.slice(0, 4).join(" ") !== "export --platform ios --clear" || args[4] !== "--output-dir") process.exit(9);
if (mode === "fails") process.exit(3);
if (mode !== "writes-nothing") {
  const dir = path.resolve(args[5]);
  fs.mkdirSync(path.join(dir, path.dirname(${JSON.stringify(BUNDLE)})), { recursive: true });
  fs.writeFileSync(path.join(dir, "metadata.json"), ${JSON.stringify(metadata(BUNDLE))});
  const extra = mode === "clean" ? "" : " DEMO_KEYS_PUBLIC";
  fs.writeFileSync(path.join(dir, ${JSON.stringify(BUNDLE)}), ${JSON.stringify(KNOWN_APP_STRING)} + extra);
}
if (mode === "dirty-then-waits") {
  fs.writeFileSync(mark + ".written", "");
  const wait = () => (fs.existsSync(mark) ? process.exit(0) : setTimeout(wait, 20));
  setTimeout(() => process.exit(8), 60000).unref();
  wait();
}
`;

function appCopy(t: { after(fn: () => void): void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "export-fence-app-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "test/support"), { recursive: true });
  mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
  copyFileSync(join(APP, "package.json"), join(dir, "package.json"));
  copyFileSync(join(APP, "test/support/export_fence.mts"), join(dir, "test/support/export_fence.mts"));
  symlinkSync(join(APP, "node_modules/.bin/tsx"), join(dir, "node_modules/.bin/tsx"));
  writeFileSync(join(dir, "node_modules/.bin/package.json"), `{"type":"commonjs"}`);
  writeFileSync(join(dir, "node_modules/.bin/expo"), STUB);
  chmodSync(join(dir, "node_modules/.bin/expo"), 0o755);
  return dir;
}

const leftOver = (dir: string) => readdirSync(dir).filter((name) => name.startsWith(".export-ci"));

function fence(dir: string, mode: string, mark = "") {
  const child = spawn("npm", ["run", "export:fence"], { cwd: dir, env: { ...process.env, FAKE_EXPO: mode, FAKE_MARK: mark } });
  let text = "";
  child.stdout.on("data", (chunk) => (text += chunk));
  child.stderr.on("data", (chunk) => (text += chunk));
  return new Promise<{ status: number | null; text: string }>((done) => child.on("close", (status) => done({ status, text })));
}

for (const [mode, status, output] of [
  ["clean", 0, /export fence: ok/],
  ["dirty", 1, /holds "DEMO_KEYS_PUBLIC"/],
  ["fails", 1, /expo export failed \(exit 3\)/],
  ["writes-nothing", 1, /no readable metadata\.json/],
] as const) {
  test(`npm run export:fence with an export that ${mode === "clean" || mode === "dirty" ? `is ${mode}` : mode}`, async (t) => {
    const dir = appCopy(t);
    const run = await fence(dir, mode);
    assert.equal(run.status, status, run.text);
    assert.match(run.text, output);
    assert.deepEqual(leftOver(dir), []);
  });
}

test("a clean export that runs while another run is between its export and its scan does not hide it", async (t) => {
  const dir = appCopy(t);
  const mark = join(dir, "mark");
  const dirty = fence(dir, "dirty-then-waits", mark);
  let early: string | undefined;
  void dirty.then((run) => (early = run.text));
  // Bounded: an export that never reaches the mark fails here rather than at the job's time limit.
  for (const until = Date.now() + 60_000; !existsSync(`${mark}.written`); ) {
    assert.equal(early, undefined, `the first run ended before its export: ${early}`);
    assert.ok(Date.now() < until, "the first run never exported");
    await new Promise((next) => setTimeout(next, 20));
  }
  const clean = await fence(dir, "clean");
  assert.equal(clean.status, 0, clean.text);
  writeFileSync(mark, "");
  const run = await dirty;
  assert.equal(run.status, 1, run.text);
  assert.match(run.text, /holds "DEMO_KEYS_PUBLIC"/);
});
