import assert from "node:assert/strict";
import { after, test } from "node:test";
import { carrierDelegationsFromFrames, decodeCarrierOpFrame, liveTreehouseDelegations } from "@treetopdevs/lattice-client";
import { demoTransportRealm } from "../../src/demo/admission";
import type { SavedRoute } from "../../src/local/local_store";
import type { AppSession } from "../../src/native/app_session";
import { JOINER_CEREMONY_ID } from "../../src/session/ceremony/types";
import { drive, FaultPlan } from "../support/ceremony_harness";
import type { FaultMode } from "../support/ceremony_harness";
import { startOwnKeyJoiner } from "../support/demo_ceremony_env";
import {
  adminFromApp,
  FounderDisks,
  founderPhone,
  founderSeedRefusals,
  freshObserver,
  observeSlots,
  postAndAwait,
  startDemoSlotsEnv,
  until,
} from "../support/demo_slots_env";
import type { DemoSlotsEnv, FounderPhone } from "../support/demo_slots_env";
import { connectAs } from "../support/local_relay";

// Row 641 (demo scaffolding; Core evidence): Start a group against a real local `scripts/demo_relay_node.exs` with
// demo admission and the demo slot pool. Tests 10, 11, 12, 16 and 17 share one relay and one group, built once
// through the crash ladder, and the founder posts once through a shared helper (decision: lazy shared fixtures, so
// no test depends on declaration order, review round 3); tests 13, 14
// and 15 boot their own relays. References: the relay's own claims.json, the relay's refusals, and a freshly
// admitted observer's own pull judged by lattice-client's observeTreehouse. No relay restarts: base port 0 moves
// the slot ports on every boot.

const STEPS = ["intent_saved", "frames_saved", "space_claimed", "thread_claimed", "on_relay", "group_saved"] as const;
const NAME = "Demo group";

const cleanups: (() => Promise<unknown> | unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await Promise.resolve(cleanup()).catch(() => undefined);
});

let sharedEnv: Promise<DemoSlotsEnv> | null = null;
const env = () =>
  (sharedEnv ??= startDemoSlotsEnv().then((e) => {
    cleanups.push(() => e.stop());
    return e;
  }));

interface Started {
  env: DemoSlotsEnv;
  disks: FounderDisks;
  founder: FounderPhone;
  app: AppSession;
  routes: SavedRoute[];
  /** The Space replica named by the first frames_saved record that landed. */
  firstSpaceReplica: string;
  crashes: { step: string; mode: FaultMode; tripped: boolean }[];
  joinerRecordGone: boolean;
}

let started: Promise<Started> | null = null;

/**
 * The one group: a fresh key, a key_ready joiner record as the Trust card leaves it, then a crash at every saga step
 * before and after its save, each followed by a relaunch over the same disks, then a clean relaunch that finishes.
 */
function startGroup(): Promise<Started> {
  return (started ??= (async () => {
    const e = await env();
    const disks = new FounderDisks();
    cleanups.push(() => disks.remove());
    const first = await founderPhone(e, disks);
    await first.custody.create();
    await first.local.saveCeremony(JOINER_CEREMONY_ID, { side: "joiner", step: "key_ready", recipient: disks.publicKey });
    await first.close();
    const crashes: Started["crashes"] = [];
    let firstSpaceReplica: string | null = null;
    for (const step of STEPS)
      for (const mode of ["before", "after"] as const) {
        const phone = await founderPhone(e, disks, new FaultPlan({ tag: step, mode }));
        try {
          await (phone.local.provision() === null ? phone.startGroup.start(NAME) : phone.startGroup.resume());
        } catch {
          // The crash: the phone is dead from here on.
        }
        crashes.push({ step, mode, tripped: phone.fault.tripped });
        await phone.close();
        firstSpaceReplica ??= disks.phone.local.snapshot.provision?.spaceReplica ?? null;
      }
    const founder = await founderPhone(e, disks);
    cleanups.push(() => founder.close());
    const view = await founder.startGroup.resume();
    assert.equal(view.done, true, `finished: ${JSON.stringify(view)}`);
    const joinerRecordGone = founder.local.ceremony(JOINER_CEREMONY_ID) === null;
    const { stage, app } = await founder.launch();
    assert.equal(stage, "group");
    assert.ok(app);
    return { env: e, disks, founder, app, routes: founder.local.group()!.routes, firstSpaceReplica: firstSpaceReplica!, crashes, joinerRecordGone };
  })());
}

const observer = freshObserver();

const FOUNDER_TEXT = "hello from the founder";
let founderPost: Promise<void> | null = null;
/** The founder's one post, once the Group is pulled; shared, so tests 10 and 11 run alone or in any order. */
function founderPosted(s: Started): Promise<void> {
  return (founderPost ??= (async () => {
    const thread = s.founder.local.provision()!.threadReplica!;
    await until("the Group pulled", async () => {
      await s.app.session.syncNow();
      const m = s.app.session.read();
      return m.group && m.threads.threads.some((t) => t.replica === thread && t.held) ? m : null;
    });
    await postAndAwait(s.app.session, thread, FOUNDER_TEXT);
  })());
}

test("a fresh key starts a group, lands in the Group with its first Thread and posts; an independent observer counts the post honored", { timeout: 600_000 }, async () => {
  const s = await startGroup();
  const record = s.founder.local.provision()!;
  assert.equal(s.app.routeConfig.localRealm, demoTransportRealm(s.disks.publicKey), "dials its demo realm");
  assert.equal(s.founder.local.group()!.localRealm, "mobile-device");
  const thread = record.threadReplica!;
  const models = await until("the Group pulled", async () => {
    await s.app.session.syncNow();
    const m = s.app.session.read();
    return m.group && m.threads.threads.some((t) => t.replica === thread && t.held) ? m : null;
  });
  assert.equal(models.group!.name, NAME);
  assert.deepEqual(
    models.threads.threads.map((t) => t.title),
    ["General"],
  );
  assert.equal(models.abilities.replicas[thread]?.post?.allowed, true, "can post");
  assert.equal(models.abilities.replicas[record.spaceReplica!]?.issue_invitation?.allowed, true, "can invite");
  await founderPosted(s);
  const seen = await observeSlots(s.env, s.routes, observer);
  assert.equal(seen.quarantined, 0);
  assert.deepEqual(seen.posts.filter((p) => p.author === s.disks.publicKey).map((p) => p.text), [FOUNDER_TEXT]);
  assert.ok(seen.members.includes(s.disks.publicKey), "the founder is the Space root");
});

test("a second fresh key joins through the invitation ceremony over demo admission and posts; the observer counts 2 members, both posts honored, and the founder's grant chained from its own Thread delegation", { timeout: 600_000 }, async () => {
  const s = await startGroup();
  const thread = s.founder.local.provision()!.threadReplica!;
  await founderPosted(s);
  const joiner = await startOwnKeyJoiner(s.env, 1, { readmitIntervalMs: 0 });
  cleanups.push(() => joiner.close());
  const admin = await adminFromApp(s.founder, s.app);
  cleanups.push(() => admin.close());
  assert.equal(await drive({ joiner: joiner.phone, admin, slot: 1, artifacts: {} }, { deadlineMs: 300_000 }), "ready");
  assert.equal(joiner.app()?.routeConfig.localRealm, demoTransportRealm(joiner.publicKey), "the joiner dials its own demo realm");
  const text = "hello from the joiner";
  await postAndAwait(joiner.phone.ceremony.session()!, thread, text);
  const seen = await observeSlots(s.env, s.routes, observer);
  assert.equal(seen.quarantined, 0, "both logs judged whole");
  assert.deepEqual([...seen.members].sort(), [s.disks.publicKey, joiner.publicKey].sort());
  assert.equal(seen.posts.filter((p) => p.author === s.disks.publicKey).length, 1);
  assert.deepEqual(seen.posts.filter((p) => p.author === joiner.publicKey).map((p) => p.text), [text]);
  const live = liveTreehouseDelegations("Treehouse.Thread", seen.threadFrames, thread);
  const founderGrant = live.find((d) => d.audience === s.disks.publicKey)!;
  const joinerGrant = live.find((d) => d.audience === joiner.publicKey)!;
  assert.ok(founderGrant && joinerGrant);
  assert.equal(joinerGrant.parent_id, founderGrant.id, "chained from the founder's own Thread delegation");
  const genesis = carrierDelegationsFromFrames([seen.threadFrames.find((f) => f.deps.length === 0)!])[0]!;
  assert.equal(founderGrant.parent_id, genesis.id, "the founder's grant hangs off T's genesis");
});

test("a crash at every saga step before and after its save resumes without a second claim: claims.json lists exactly two claims, both this group's; one seed on the phone's disks; same Space replica", { timeout: 600_000 }, async () => {
  const s = await startGroup();
  assert.equal(s.crashes.length, 12);
  assert.deepEqual(s.crashes.filter((c) => !c.tripped), [], "every crash point was reached");
  const record = s.founder.local.provision()!;
  const claims = s.env.claims();
  assert.equal(claims.length, 2);
  assert.deepEqual(
    claims.map((c) => [c.replica, c.root, c.product]).sort(),
    [
      [record.spaceReplica, s.disks.publicKey, "space"],
      [record.threadReplica, record.threadRoot, "thread"],
    ].sort(),
  );
  assert.equal(await s.disks.phone.seedCount(), 1, "one seed: the phone's own; T's never reached a disk");
  assert.equal(record.spaceReplica, s.firstSpaceReplica, "the Space replica never changed");
  assert.equal(s.joinerRecordGone, true, "the key_ready joiner record was dropped for the Group");
});

test("a full pool (16 preclaimed) refuses the Space claim and claims nothing for this key", { timeout: 600_000 }, async () => {
  const e = await startDemoSlotsEnv({ preclaim: 16 });
  cleanups.push(() => e.stop());
  assert.equal(e.slotsReady, "DEMO_SLOTS_READY 16/16");
  const disks = new FounderDisks();
  cleanups.push(() => disks.remove());
  const phone = await founderPhone(e, disks);
  cleanups.push(() => phone.close());
  await phone.custody.create();
  const view = await phone.startGroup.start(NAME);
  assert.equal(view.step, "frames_saved");
  assert.equal(view.refusal, "full");
  assert.equal(view.canCancel, true);
  const claims = e.claims();
  assert.equal(claims.length, 16);
  assert.ok(claims.every((c) => c.root !== disks.publicKey), "nothing claimed for this key");
});

test("one free slot (15 preclaimed): the Space is reserved, the Thread claim is full_after_space, and nothing is relayed", { timeout: 600_000 }, async () => {
  const e = await startDemoSlotsEnv({ preclaim: 15 });
  cleanups.push(() => e.stop());
  assert.equal(e.slotsReady, "DEMO_SLOTS_READY 15/16");
  const disks = new FounderDisks();
  cleanups.push(() => disks.remove());
  const phone = await founderPhone(e, disks);
  cleanups.push(() => phone.close());
  await phone.custody.create();
  const view = await phone.startGroup.start(NAME);
  assert.equal(view.step, "space_claimed");
  assert.equal(view.refusal, "full_after_space");
  assert.equal(view.canCancel, false, "the Space slot is spent: Continue only");
  const record = phone.local.provision()!;
  assert.equal(record.spaceSlot, 16);
  assert.ok(e.claims().some((c) => c.root === disks.publicKey && c.replica === record.spaceReplica));
  // Nothing relayed: the observer finds the reserved Space slot empty.
  const realm = demoTransportRealm(observer.pubkey);
  assert.equal((await fetch(`${e.admitOrigin}/demo/admit`, { method: "POST", body: JSON.stringify({ pubkey: observer.pubkey }) })).status, 200);
  const client = await connectAs({ ...observer, realm }, record.spaceRoute!);
  try {
    assert.deepEqual((await client.pull([])).map((f) => decodeCarrierOpFrame(f as never).id), []);
  } finally {
    client.close();
  }
  assert.equal(phone.local.group(), null);
});

test("a demo-admission relay without slots answers 404 and Start reports no_slots, signing nothing onto any relay", { timeout: 600_000 }, async () => {
  const e = await startDemoSlotsEnv({ slots: false });
  cleanups.push(() => e.stop());
  assert.equal(e.slotsReady, null);
  assert.equal((await fetch(`${e.admitOrigin}/demo/slots/claim`, { method: "POST", body: "{}" })).status, 404);
  const disks = new FounderDisks();
  cleanups.push(() => disks.remove());
  const phone = await founderPhone(e, disks);
  cleanups.push(() => phone.close());
  await phone.custody.create();
  const view = await phone.startGroup.start(NAME);
  assert.equal(view.refusal, "no_slots");
  assert.equal(view.step, "frames_saved");
  assert.equal(view.canCancel, true);
  assert.deepEqual(e.claims(), []);
  assert.equal(phone.local.group(), null);
  // The manifest's own routes hold only the fixture's frames: nothing of this phone's reached any relay.
  const realm = demoTransportRealm(observer.pubkey);
  assert.equal((await fetch(`${e.admitOrigin}/demo/admit`, { method: "POST", body: JSON.stringify({ pubkey: observer.pubkey }) })).status, 200);
  for (const route of e.relay.routes) {
    const client = await connectAs({ ...observer, realm }, route);
    try {
      const frames = (await client.pull([])).map((f) => decodeCarrierOpFrame(f as never));
      assert.ok(frames.every((f) => f.author === e.group.admin.pubkey));
    } finally {
      client.close();
    }
  }
});

test("the relay manifest's founder seed cannot open either new route under its realm, demo-key or demo-slot-root, and its admit is 409 key_in_use", { timeout: 600_000 }, async () => {
  const s = await startGroup();
  const seed = await founderSeedRefusals(s.env, s.routes);
  assert.equal(seed.tried, 6);
  assert.equal(seed.refused, 6, "refused unauthenticated on both slots under all three realms");
  assert.equal(seed.admitStatus, 409);
  assert.equal(seed.admitError, "key_in_use");
});

test("the claimant re-admits with 200, not 409, after claiming", { timeout: 600_000 }, async () => {
  const s = await startGroup();
  const record = s.founder.local.provision()!;
  for (const key of [s.disks.publicKey, record.threadRoot!]) {
    const res = await fetch(`${s.env.admitOrigin}/demo/admit`, { method: "POST", body: JSON.stringify({ pubkey: key }) });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { realm: string }).realm, demoTransportRealm(key));
  }
});
