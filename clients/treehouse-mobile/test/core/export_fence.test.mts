import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FENCED_LITERALS, KNOWN_APP_STRING, fenceViolations } from "../support/export_fence.mjs";

// Row 692: the release bundle holds no demo or self-check literal. The source import graph is checked by
// demo_fence.test.mts; this checks what Metro and Hermes actually wrote.

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BUNDLE = "_expo/static/js/ios/index-0.hbc";

/** An export directory holding the given files, removed after the test. */
function exportDir(t: { after(fn: () => void): void }, files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), "export-fence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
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

for (const [label, files] of [
  ["an export with no script directory", { "metadata.json": "{}" }],
  ["an empty script directory", { "_expo/static/js/ios/.keep/x": "" }],
  ["a bundle outside the script directory", { "index.hbc": KNOWN_APP_STRING }],
] as const) {
  test(`${label} fails`, (t) => {
    const dir = exportDir(t, files);
    if (label === "an empty script directory") rmSync(join(dir, "_expo/static/js/ios/.keep/x"));
    assert.deepEqual(fenceViolations(dir), ["no bundle under _expo/static/js"]);
  });
}

test("a bundle without the known app string fails, so a scan of the wrong file cannot pass", (t) => {
  const dir = exportDir(t, { [BUNDLE]: "nothing the app says" });
  assert.deepEqual(fenceViolations(dir), [`no bundle holds the known app string "${KNOWN_APP_STRING}"`]);
});

test("the command exits non-zero on a violation or a missing argument, and zero on a clean export", (t) => {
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
