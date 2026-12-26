import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { sha256 } from "@noble/hashes/sha2.js";

// On Hermes every await in verifyHeld is a microtask. These tests use that shape (Node's WebCrypto digest
// already yields a macrotask and would hide it) and a clock that moves 10 ms per digest, so slices are exact.

function hermesShape(t: TestContext) {
  const real = Object.getOwnPropertyDescriptor(globalThis.crypto, "subtle");
  let now = 1_000;
  t.mock.method(Date, "now", () => now);
  Object.defineProperty(globalThis.crypto, "subtle", {
    configurable: true,
    value: {
      digest: async (_algorithm: unknown, data: Uint8Array) => {
        now += 10;
        return sha256(new Uint8Array(data)).buffer;
      },
    },
  });
  t.after(() => {
    if (real) Object.defineProperty(globalThis.crypto, "subtle", real);
    else delete (globalThis.crypto as { subtle?: unknown }).subtle;
  });
}

/** One macrotask turn: a merge that is still pending afterwards gave the thread up. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function merging(t: TestContext) {
  const { createTreehouseSession } = await import("../../src/session/session");
  const { MemoryReplicaDisk, MemoryReplicaStore } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const { MemoryRelayLink } = await import("../../src/session/memory/relay_link");
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { verifyHeld } = await import("../../src/session/verify_held");
  const { buildGroup } = await import("../support/group_fixture");

  const group = await buildGroup({ members: 2 });
  const [me, other] = [group.members[0]!, group.members[1]!];
  const thread = group.thread.replica;
  const disk = new MemoryReplicaDisk();
  const store = new MemoryReplicaStore(disk, new ManualClock(1_000));
  await store.open();
  for (const [log, product] of [[group.space, "Treehouse.Space"], [group.thread, "Treehouse.Thread"]] as const) {
    await store.adopt(log.replica, product);
    await store.mergeSync(log.replica, log.frames, []);
  }
  const pulled = await other.post(group.thread.frames, "from the relay");

  /** The frames of the Thread as each check saw them. */
  const checked: string[][] = [];
  let host!: Parameters<Parameters<typeof createTreehouseSession>[0]["link"]>[0];
  let stopped = 0;
  const session = createTreehouseSession({
    local: await openMemoryLocalStore(),
    custody: MemoryKeyCustody.holding(me.signer),
    store,
    clock: new ManualClock(2_000),
    link: (h) => {
      host = h;
      const link = new MemoryRelayLink();
      link.stop = async () => void stopped++;
      return link;
    },
    verify: (held, verifier) => {
      checked.push(held.find((r) => r.replica === thread)!.profile!.frames.map((f) => f.id));
      return verifyHeld(held, { verifier });
    },
  });
  await session.open();
  assert.deepEqual(session.read().history, { ok: true });
  hermesShape(t);
  checked.length = 0;

  let settled = false;
  const merge = host.mergeSync(thread, [pulled], []);
  merge.then(
    () => (settled = true),
    () => (settled = true),
  );
  await turn();
  assert.equal(settled, false, "the merge gave up the JS thread before it finished");
  const ids = () => disk.replicas.get(thread)!.frames.map((f) => f.id);
  return { session, merge, thread, pulled, ids, checked, settled: () => settled, stopped: () => stopped };
}

test("verifyHeld gives up the JS thread once per slice and keeps its verdict", async (t) => {
  const { verifyHeld, strictOpVerifier } = await import("../../src/session/verify_held");
  const { buildGroup } = await import("../support/group_fixture");
  const group = await buildGroup({ members: 3 });
  const held = [
    { replica: group.space.replica, product: "Treehouse.Space" as const, profile: { frames: group.space.frames, outbox: [], acked: [] } },
    { replica: group.thread.replica, product: "Treehouse.Thread" as const, profile: { frames: group.thread.frames, outbox: [], acked: [] } },
  ];
  hermesShape(t);

  let inTurn = 0;
  let most = 0;
  let live = true;
  const tick = () => {
    inTurn = 0;
    if (live) setImmediate(tick);
  };
  setImmediate(tick);
  const result = await verifyHeld(held, {
    verifier: {
      verify(author, bytes, sig) {
        most = Math.max(most, ++inTurn);
        return strictOpVerifier.verify(author, bytes, sig);
      },
    },
  });
  live = false;
  assert.deepEqual(result, { ok: true });
  assert.ok(group.space.frames.length + group.thread.frames.length > 8);
  // 10 ms per frame against a 16 ms slice: two frames, then a timer.
  assert.ok(most <= 2, `${most} frames were checked in one turn`);
});

test("a post and a background during a yielding merge: the merge checks the post too, then commits", async (t) => {
  const m = await merging(t);
  const posted = await m.session.postMessage(m.thread, "while it verifies");
  assert.ok(posted.ok);
  assert.ok((await m.session.background()).ok);
  assert.equal(m.settled(), false, "both ran while the merge was still verifying");

  await m.merge;
  assert.ok(m.checked.length >= 2, "checked again after the post");
  const last = m.checked.at(-1)!;
  assert.ok(last.includes(posted.value.id) && last.includes(m.pulled.id), "the committed set is the checked set");
  assert.deepEqual([...m.ids()].sort(), [...last].sort());
  // Backgrounding stops the link; frames already received are still kept.
  assert.equal(m.stopped(), 1);
  await m.session.close();
});

test("close during a yielding merge: the merge writes nothing", async (t) => {
  const m = await merging(t);
  const before = m.ids();
  await m.session.close();
  assert.equal(m.settled(), false, "close did not wait for the merge");
  await assert.rejects(m.merge, /session_closed/);
  assert.deepEqual(m.ids(), before);
});

test("close and reopen during a yielding merge: the old merge still writes nothing", async (t) => {
  const m = await merging(t);
  const before = m.ids();
  await m.session.close();
  await m.session.open();
  await assert.rejects(m.merge, /session_closed/);
  assert.deepEqual(m.ids(), before);
  await m.session.close();
});
