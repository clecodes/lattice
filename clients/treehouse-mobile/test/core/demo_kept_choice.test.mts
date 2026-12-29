import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ownKeyStatusLine } from "../../src/demo/copy";
import { restoredChoice } from "../../src/demo/identities";
import { createKeptChoice } from "../../src/demo/kept_choice";
import { openSqliteLocalStore } from "../../src/local/sqlite_local_store";
import type { LocalSqliteDb } from "../../src/local/sqlite_local_store";
import { nodeSqliteDb } from "../support/node_sqlite";

// Row 645 (demo scaffolding; Core evidence): the demo choice across relaunches, and the share left.

const cleanups: (() => void)[] = [];
after(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
});
const origin = "https://demo.example";

test("the admitted line states the share left in the relay's last admit answer, and nothing when it has none", () => {
  const now = 1_000_000;
  const line = (budgetLeftBytes: number | null | undefined, expiresAtMs = now + 20 * 3_600_000) =>
    ownKeyStatusLine("admitted", { expiresAtMs, ...(budgetLeftBytes === undefined ? {} : { budgetLeftBytes }) }, now);
  assert.match(line(32_768), /About 32 KiB of this key's share was left when this phone last asked; Reconnect asks again\./);
  assert.match(line(1_500), /About 1 KiB of /);
  assert.match(line(0), /Less than 1 KiB of this key's share was left/);
  assert.doesNotMatch(line(null), /KiB/);
  assert.doesNotMatch(line(undefined), /KiB/);
  assert.doesNotMatch(line(32_768, now), /KiB/);
});

test("the demo choice is restored only on the same demo origin, and own only with a join record", () => {
  assert.equal(restoredChoice({ choice: "neighbor", origin }, origin, false), "neighbor");
  assert.equal(restoredChoice({ choice: "own", origin }, origin, true), "own");
  assert.equal(restoredChoice({ choice: "own", origin }, origin, false), "steward");
  assert.equal(restoredChoice({ choice: "neighbor", origin }, "https://other.example", true), "steward");
  assert.equal(restoredChoice({ choice: "founder", origin }, origin, true), "steward");
  assert.equal(restoredChoice({}, origin, true), "steward");
});

test("a launch restores the last choice whose connect succeeded, and keeps it for its own reconnects", async () => {
  const root = mkdtempSync(join(tmpdir(), "treehouse-demo-choice-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "local.db");
  /** One launch of the app over the same file: its connects, each as composition makes them; returns what each ran. */
  const launch = async () => {
    const db = nodeSqliteDb(file);
    cleanups.push(() => db.close());
    const store = await openSqliteLocalStore(db as unknown as LocalSqliteDb);
    let launches = 0;
    const kept = createKeptChoice(() => launches++);
    const connect = async (role: string, outcome: "group" | "key_mismatch" | "offline" = "group", superseded = false) => {
      let ran = "";
      const lease = { live: true };
      const run = kept.connect({ lease, store, origin, role, joinRecord: true }, async (choice) => {
        ran = choice;
        if (superseded) lease.live = false;
        if (outcome === "offline") throw new Error("offline");
        return { stage: outcome };
      });
      if (outcome === "offline") await assert.rejects(run, /offline/);
      else await run;
      return ran;
    };
    return { store, connect, kept, launches: () => launches };
  };
  const first = await launch();
  assert.deepEqual(first.store.setting("demoChoice"), {});
  assert.equal(await first.connect(""), "steward");
  assert.equal(await first.connect("own"), "own");
  // A connect that failed, and one a later connect superseded, keep nothing.
  await first.connect("neighbor", "offline");
  await first.connect("neighbor", "group", true);

  const second = await launch();
  assert.equal(second.kept.choiceOf(""), "steward", "before the first connect has read it");
  assert.equal(await second.connect("", "offline"), "own");
  // The provider asks this for each connect's stage: a Reconnect of a restored own key is not a public role's.
  assert.equal(second.kept.choiceOf(""), "own");
  assert.equal(await second.connect("neighbor"), "neighbor");
  assert.equal(await second.connect(""), "own", "the launch's choice stays what an empty role stands for");
  assert.equal(second.launches(), 1);
  // A key problem is not restored.
  await second.connect("own", "key_mismatch");
  assert.equal(await (await launch()).connect(""), "steward");
});

test("a choice that cannot be saved does not fail its connect", async () => {
  const store = { setting: () => ({}), setSetting: async () => Promise.reject(new Error("disk")) } as never;
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    const connected = await createKeptChoice(() => undefined).connect({ lease: { live: true }, store, origin, role: "", joinRecord: false }, async () => ({ stage: "group" }));
    assert.equal(connected.stage, "group");
  } finally {
    console.warn = warn;
  }
});
