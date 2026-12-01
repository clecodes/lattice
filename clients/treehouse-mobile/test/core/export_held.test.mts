import assert from "node:assert/strict";
import { test } from "node:test";

// PR 239 review round 2 (Codex, CodeRabbit): the export flow, run with stand-ins for the file writer and the
// share sheet. An export belongs to the app session it started from; once that session is replaced (a demo role
// or origin switch, a re-sync) it writes, shares and reports nothing more.

type Deps = import("../../src/ui/export_held").ExportHeldDeps;

async function harness(over: Partial<Deps> = {}) {
  const { runExportHeld } = await import("../../src/ui/export_held");
  const strings = await import("../../src/ui/strings");
  const calls: string[] = [];
  const shared: unknown[] = [];
  const errors: string[] = [];
  let current = true;
  const deps: Deps = {
    session: {
      exportSpaceFrames: async () => {
        calls.push("export");
        return { ok: true, value: { fileName: "space.json", text: "{\"frames\":[]}" } } as never;
      },
    },
    current: () => current,
    ios: true,
    write: async (fileName) => {
      calls.push("write");
      return { uri: `file:///documents/${fileName}` };
    },
    share: async (content) => {
      calls.push("share");
      shared.push(content);
    },
    // The banner holds one text: null clears it.
    setError: (text) => void (text === null ? (errors.length = 0) : errors.push(text)),
    ...over,
  };
  return { run: () => runExportHeld(deps), calls, shared, errors, strings, supersede: () => (current = false) };
}

test("an export that finishes on its own session writes the file, shares it and names it", async () => {
  const ios = await harness();
  assert.equal(await ios.run(), "space.json");
  assert.deepEqual(ios.calls, ["export", "write", "share"]);
  assert.deepEqual(ios.shared, [{ url: "file:///documents/space.json", title: "space.json" }], "iOS shares the file");
  assert.deepEqual(ios.errors, []);

  const android = await harness({ ios: false });
  assert.equal(await android.run(), "space.json");
  assert.deepEqual(android.shared, [{ message: "{\"frames\":[]}", title: "space.json" }], "Android shares the text");
});

test("a session replaced while the frames are read: nothing is written, shared or reported", async () => {
  let supersede!: () => void;
  const h = await harness({
    session: {
      exportSpaceFrames: async () => {
        supersede();
        return { ok: false, reason: "export_failed" } as never;
      },
    },
  });
  supersede = h.supersede;
  assert.equal(await h.run(), null);
  assert.deepEqual(h.calls, [], "the old key's file is not written and its share sheet never opens");
  assert.deepEqual(h.errors, [], "the old session's refusal is not shown over the new one");
});

test("a session replaced while the file is written: the share sheet does not open", async () => {
  let supersede!: () => void;
  const h = await harness({
    write: async () => {
      supersede();
      return { uri: "file:///documents/space.json" };
    },
  });
  supersede = h.supersede;
  assert.equal(await h.run(), null);
  assert.deepEqual(h.calls, ["export"], "no share after the switch");
  assert.deepEqual(h.errors, []);
});

test("a session replaced while the share sheet is open: the old file name is not handed back", async () => {
  let supersede!: () => void;
  const h = await harness({
    share: async () => {
      supersede();
    },
  });
  supersede = h.supersede;
  assert.equal(await h.run(), null);
});

test("a failed write says so and shares the text; a refusal shows its copy and shares nothing", async () => {
  const failed = await harness({
    write: async () => {
      throw new Error("disk full");
    },
  });
  assert.equal(await failed.run(), null);
  assert.deepEqual(failed.errors, [failed.strings.exportFile.writeFailed]);
  assert.deepEqual(failed.shared, [{ message: "{\"frames\":[]}", title: "space.json" }], "the export is not lost");

  const refused = await harness({ session: { exportSpaceFrames: async () => ({ ok: false, reason: "no_space" }) as never } });
  assert.equal(await refused.run(), null);
  assert.deepEqual(refused.errors, [refused.strings.refusalCopy.no_space]);
  assert.deepEqual(refused.calls, []);
});

test("a new export clears the previous export's error (CodeRabbit, round 3)", async () => {
  // Review: a failed write left its banner up beside the next export's "Saved as".
  let fail = true;
  const h = await harness({
    write: async (fileName) => {
      if (fail) throw new Error("disk full");
      return { uri: `file:///documents/${fileName}` };
    },
  });
  assert.equal(await h.run(), null);
  assert.deepEqual(h.errors, [h.strings.exportFile.writeFailed]);
  fail = false;
  assert.equal(await h.run(), "space.json");
  assert.deepEqual(h.errors, [], "the earlier write failure is no longer shown");
});
