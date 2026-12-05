import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { demoTransportRealm } from "../../src/demo/admission";
import { refusedUnauthenticated } from "../../src/demo/own_key";
import { drive, launchAdmin, observeRelay, PhoneDisks, postOnRelay } from "../support/ceremony_harness";
import type { AdminPhone } from "../support/ceremony_harness";
import { startDemoCeremonyEnv, startOwnKeyJoiner } from "../support/demo_ceremony_env";
import type { DemoCeremonyEnv, OwnKeyJoiner } from "../support/demo_ceremony_env";
import { identityFromSeed } from "../support/group_fixture";
import { connectAs } from "../support/local_relay";

// Row 632 (demo scaffolding; Core evidence): this phone's own key on a local demo-admission relay
// (scripts/demo_relay_node.exs, row 621), one relay for the whole file. The manifest admits the admin and an
// observer only; the joiner's key reaches the routes by admitting itself. References: the relay's own refusal of
// an unadmitted key at the hello, and the relay log pulled by the observer over its own connection and judged by
// lattice-client's observeTreehouse. Tests 7 to 9 run in order over one joiner.

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(what: string, step: () => Promise<T | null> | T | null, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await step();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(150);
  }
}

let envPromise: Promise<DemoCeremonyEnv> | null = null;
const env = () => (envPromise ??= startDemoCeremonyEnv());
const cleanups: (() => Promise<unknown> | unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await Promise.resolve(cleanup()).catch(() => undefined);
  if (envPromise) await (await envPromise).stop();
});

test("a key the relay was not told about is refused until it admits itself", { timeout: 300_000 }, async () => {
  const e = await env();
  const stranger = identityFromSeed("unused", randomBytes(32));
  const realm = demoTransportRealm(stranger.pubkey);
  const route = e.relay.routes[0]!;
  await assert.rejects(connectAs({ ...stranger, realm }, route), /unauthenticated/);
  const res = await fetch(`${e.admitOrigin}/demo/admit`, { method: "POST", body: JSON.stringify({ pubkey: stranger.pubkey }) });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { realm: string }).realm, realm);
  const client = await connectAs({ ...stranger, realm }, route);
  try {
    assert.ok((await client.advertise()).length > 0, "the admitted key reads the Space frontier");
  } finally {
    client.close();
  }
});

let joined: { joiner: OwnKeyJoiner; admin: AdminPhone; texts: string[] } | null = null;

test(
  "a fresh key joins a Group through the ceremony over a local demo-admission relay and posts, judged by an independent observer",
  { timeout: 400_000 },
  async () => {
    const e = await env();
    const slot = e.takeSlot();
    const joiner = await startOwnKeyJoiner(e, slot, { readmitIntervalMs: 0 });
    cleanups.push(() => joiner.close());
    const admin = await launchAdmin(e, new PhoneDisks());
    cleanups.push(() => admin.close());
    assert.equal(await drive({ joiner: joiner.phone, admin, slot, artifacts: {} }, { deadlineMs: 240_000 }), "ready");

    const app = joiner.app();
    assert.ok(app, "the ceremony opened the app session through ownKey.openGroup");
    assert.equal(app.routeConfig.localRealm, demoTransportRealm(joiner.publicKey), "the link dials the relay-derived realm");
    assert.equal(joiner.phone.local.group()?.localRealm, "j-00", "the saved Group keeps the offer's realm");
    assert.equal(joiner.ownKey.admission.state().posts, 1, "one admit for key creation and the open");
    assert.equal(joiner.ownKey.status(), "admitted");

    const text = "hello from this phone's own key";
    await postOnRelay(joiner.phone, e.group.thread.replica, text, 60_000);
    const seen = await observeRelay(e, joiner.publicKey);
    assert.equal(seen.admits, 1);
    assert.ok(seen.grants >= 1);
    assert.deepEqual(seen.posts, [text]);
    joined = { joiner, admin, texts: [text] };
  },
);

test("after a relay restart the phone re-admits once and syncs again", { timeout: 400_000 }, async () => {
  assert.ok(joined, "the join test ran first");
  const e = await env();
  const { joiner } = joined;
  const session = joiner.phone.ceremony.session()!;
  let sawRefused = false;
  const off = session.subscribe(
    (m) => m.link,
    (link) => {
      if (refusedUnauthenticated(link)) sawRefused = true;
    },
  );
  try {
    const before = joiner.ownKey.admission.state().posts;
    await e.restart();
    await poll("re-admitted and live", () => {
      const link = session.read().link;
      return sawRefused && joiner.ownKey.admission.state().posts > before && link.routes.every((r) => r.connection === "live") ? true : null;
    });
    // Settle: a late refusal of the other route needs a redial, not another POST.
    await pause(2_000);
    await session.syncNow();
    // The carrier can accept the redial before the restarted relay's admission listener binds (it starts
    // later in the supervision tree), so one unreachable POST may precede the one that admits.
    const more = joiner.ownKey.admission.state().posts - before;
    assert.ok(more >= 1 && more <= 2, `one admitting POST, at most one refused before it (saw ${more})`);
    assert.equal(joiner.ownKey.status(), "admitted");

    const second = "second post after the relay restarted";
    await postOnRelay(joiner.phone, e.group.thread.replica, second, 60_000);
    joined.texts.push(second);
    const seen = await observeRelay(e, joiner.publicKey);
    assert.deepEqual([...seen.posts].sort(), [...joined.texts].sort());
  } finally {
    off();
  }
});

test("a key over its 32 KiB budget sees read_only, not an error loop", { timeout: 400_000 }, async () => {
  assert.ok(joined, "the join test ran first");
  const e = await env();
  const { joiner } = joined;
  const session = joiner.phone.ceremony.session()!;
  const thread = e.group.thread.replica;
  const threadStopped = () => session.read().link.routes.find((r) => r.replica === thread)?.submitStopped === "read_only";
  let stoppedAt: { id: string; text: string } | null = null;
  let posts = 0;
  while (stoppedAt === null && posts < 12) {
    posts++;
    const text = `${posts} ${"x".repeat(3_990)}`;
    const posted = await session.postMessage(thread, text);
    assert.ok(posted.ok, `post ${posts} accepted on the phone`);
    stoppedAt = await poll(`post ${posts} on relay or stopped`, async () => {
      await session.syncNow();
      if (threadStopped()) return { id: posted.value.id, text };
      const delivery = session.read().timelines[thread]?.messages.find((m) => m.id === posted.value.id)?.delivery;
      return delivery === "on_relay" ? false : null;
    }, 60_000).then((v) => (v === false ? null : v));
    if (stoppedAt === null) joined.texts.push(text);
  }
  assert.ok(stoppedAt, "the relay stopped taking this key's posts");
  assert.ok(posts <= 10, `read_only came after ${posts} maximum-length posts`);
  assert.equal(joiner.ownKey.status(), "read_only");
  const postsBefore = joiner.ownKey.admission.state().posts;
  await session.syncNow();
  await session.syncNow();
  assert.equal(joiner.ownKey.admission.state().posts, postsBefore, "read_only sends no admit");
  assert.equal(joiner.ownKey.status(), "read_only");
  const kept = session.read().timelines[thread]?.messages.find((m) => m.id === stoppedAt!.id);
  assert.ok(kept, "the over-budget post stays on the phone");
  assert.notEqual(kept.delivery, "on_relay");
  const seen = await observeRelay(e, joiner.publicKey);
  assert.ok(!seen.posts.includes(stoppedAt.text), "the observer does not see the over-budget post");
  assert.deepEqual([...seen.posts].sort(), [...joined.texts].sort());
});
