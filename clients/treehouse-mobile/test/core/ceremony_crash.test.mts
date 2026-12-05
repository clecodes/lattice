import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { DEVICE_SEED_KEY } from "../../src/native/custody";
import {
  drive,
  FaultPlan,
  launchAdmin,
  launchJoiner,
  observeRelay,
  PhoneDisks,
  POOL_SIZE,
  poolIdentity,
  postOnRelay,
  slotSeed,
  startCeremonyEnv,
} from "../support/ceremony_harness";
import type { CeremonyEnv, CeremonyRun, FaultMode } from "../support/ceremony_harness";
import { peopleScreen } from "../../src/ui/people_view";

// M2.2 crash and resume. A fault plan kills one phone at the durable save of a named step, before the write
// lands or right after it; every later write of that phone throws. The test then closes both phones' links,
// rebuilds every object over the same disks, resumes, and drives the ceremony on to the end. Reference: the
// relay log, pulled by the observer's own connection and judged by lattice-client's observeTreehouse. Each
// case uses a fresh joiner from the pre-admitted pool and fresh admin disks over the same relay.

let env: CeremonyEnv;
before(async () => {
  env = await startCeremonyEnv();
});
after(async () => {
  await env?.stop();
});

const MODES: FaultMode[] = ["before", "after"];

async function crashCase(side: "joiner" | "admin", step: string, mode: FaultMode): Promise<void> {
  const slot = env.takeSlot();
  const joinerDisks = new PhoneDisks();
  const adminDisks = new PhoneDisks();
  const fault = new FaultPlan({ tag: step, mode });
  const run: CeremonyRun = {
    joiner: await launchJoiner(joinerDisks, slotSeed(slot), side === "joiner" ? fault : new FaultPlan()),
    admin: await launchAdmin(env, adminDisks, side === "admin" ? fault : new FaultPlan()),
    slot,
    artifacts: {},
  };
  try {
    assert.equal(await drive(run), "crashed", `the ${side} crashed ${mode} ${step}`);
    assert.equal(fault.tripped, true);
  } finally {
    await run.joiner.close();
    await run.admin.close();
  }
  // Relaunch both phones over the same disks, with no fault, and finish.
  const resumed: CeremonyRun = {
    joiner: await launchJoiner(joinerDisks, slotSeed(slot)),
    admin: await launchAdmin(env, adminDisks),
    slot,
    artifacts: {},
  };
  try {
    assert.equal(await drive(resumed), "ready");
    const session = resumed.joiner.ceremony.session()!;
    assert.equal(session.read().status.phase, "member");
    const text = `${side} ${mode} ${step}`;
    await postOnRelay(resumed.joiner, env.group.thread.replica, text);
    // Invariants: one seed, a stable public key, and on the relay at most one honored invitation, exactly one
    // admit and exactly one grant per scoped Thread for this joiner, and its post.
    assert.equal(await joinerDisks.seedCount(), 1, "one seed in the key store");
    assert.equal((await joinerDisks.keys.getItem(DEVICE_SEED_KEY))?.length, 64);
    const key = resumed.joiner.ceremony.state().publicKey;
    assert.equal(key === poolIdentity(slot).pubkey, true, "the public key is the slot's key");
    const seen = await observeRelay(env, key!);
    assert.ok(seen.honoredInvitations <= 1, `at most one honored invitation (${seen.honoredInvitations})`);
    assert.equal(seen.admits, 1, "exactly one admit");
    assert.equal(seen.grants, 1, "exactly one grant for the one scoped Thread");
    assert.deepEqual(seen.posts, [text]);
  } finally {
    await resumed.joiner.close();
    await resumed.admin.close();
  }
}

const JOINER_STEPS = ["key_ready", "request_shown", "routes_saved", "invitation_verified", "acceptance_shown", "admitted", "ready"];
const ADMIN_STEPS = [
  "request_scanned",
  "invitation_saved",
  "invitation_on_relay",
  "offer_shown",
  "acceptance_scanned",
  "admission_saved",
  "admission_on_relay",
];

test(
  "joiner: crash before and after the durable save of each of key_ready, request_shown, routes_saved, invitation_verified, acceptance_shown, admitted, ready, then relaunch and resume to member",
  { timeout: 600_000 },
  async (t) => {
    for (const step of JOINER_STEPS) for (const mode of MODES) await t.test(`joiner ${mode} ${step}`, () => crashCase("joiner", step, mode));
  },
);

test("joiner: relaunch at offer_reviewed returns to request_shown with no group saved", { timeout: 120_000 }, async () => {
  const slot = env.takeSlot();
  const joinerDisks = new PhoneDisks();
  const joiner = await launchJoiner(joinerDisks, slotSeed(slot));
  const admin = await launchAdmin(env, new PhoneDisks());
  try {
    await joiner.ceremony.createKey();
    const request = await joiner.ceremony.joinRequest();
    assert.ok(request.ok);
    const scanned = await admin.ceremony.scanRequest(request.value, { joinerRealm: `j-${String(slot).padStart(2, "0")}` });
    assert.ok(scanned.ok);
    assert.ok((await admin.ceremony.createInvitation(scanned.value.recipient)).ok);
    let on = false;
    for (let i = 0; i < 50 && !on; i++) {
      const w = await admin.ceremony.waitOnRelay(scanned.value.recipient);
      on = w.ok && w.value;
      if (!on) await new Promise((r) => setTimeout(r, 100));
    }
    const offer = await admin.ceremony.offer(scanned.value.recipient);
    assert.ok(offer.ok);
    assert.ok((await joiner.ceremony.reviewOffer(offer.value)).ok);
    assert.equal(joiner.ceremony.state().step, "offer_reviewed");
  } finally {
    await joiner.close();
    await admin.close();
  }
  const relaunched = await launchJoiner(joinerDisks, slotSeed(slot));
  try {
    assert.equal(relaunched.ceremony.state().step, "request_shown");
    assert.equal(relaunched.ceremony.state().review, null);
    assert.equal(relaunched.local.group(), null, "no Group saved");
  } finally {
    await relaunched.close();
  }
});

test(
  "admin: crash before and after each of request_scanned, invitation_saved, invitation_on_relay, offer_shown, acceptance_scanned, admission_saved, admission_on_relay, then resume",
  { timeout: 600_000 },
  async (t) => {
    for (const step of ADMIN_STEPS) for (const mode of MODES) await t.test(`admin ${mode} ${step}`, () => crashCase("admin", step, mode));
    assert.ok(env.slotsUsed() <= POOL_SIZE, "the joiner pool was not exhausted");
  },
);

test("admin: crash after the revoke is appended and before the record is deleted; resume refuses offer() with revoked and Cancel clears it", { timeout: 180_000 }, async () => {
  const slot = env.takeSlot();
  const adminDisks = new PhoneDisks();
  const joiner = await launchJoiner(new PhoneDisks(), slotSeed(slot));
  // The record deletion is the only write tagged "deleted"; the revoke frame is appended before it.
  const admin = await launchAdmin(env, adminDisks, new FaultPlan({ tag: "deleted", mode: "before" }));
  let recipient = "";
  try {
    await joiner.ceremony.createKey();
    const request = await joiner.ceremony.joinRequest();
    assert.ok(request.ok);
    const scanned = await admin.ceremony.scanRequest(request.value, { joinerRealm: `j-${String(slot).padStart(2, "0")}` });
    assert.ok(scanned.ok);
    recipient = scanned.value.recipient;
    assert.ok((await admin.ceremony.createInvitation(recipient)).ok);
    let on = false;
    for (let i = 0; i < 300 && !on; i++) {
      const w = await admin.ceremony.waitOnRelay(recipient);
      on = w.ok && w.value;
      if (!on) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok((await admin.ceremony.offer(recipient)).ok);
    const revoked = await admin.ceremony.revoke(recipient);
    assert.deepEqual(revoked, { ok: false, reason: "storage_failed" });
    assert.equal(admin.fault.tripped, true);
  } finally {
    await joiner.close();
    await admin.close();
  }
  const resumed = await launchAdmin(env, adminDisks);
  try {
    const view = resumed.ceremony.state().find((c) => c.recipient === recipient);
    assert.equal(view?.step, "offer_shown", "the record survived the crash");
    assert.equal(view?.invitationRevoked, true, "its invitation is revoked in the held Space");
    assert.deepEqual(await resumed.ceremony.offer(recipient), { ok: false, reason: "revoked" });
    assert.deepEqual(await resumed.ceremony.waitOnRelay(recipient), { ok: false, reason: "revoked" });
    assert.ok((await resumed.ceremony.cancel(recipient)).ok);
    assert.equal(resumed.ceremony.state().find((c) => c.recipient === recipient), undefined, "Cancel clears it");
    // The revoke signed before the crash reaches the relay exactly once (never signed again on resume).
    let seen = await observeRelay(env, recipient);
    for (let i = 0; i < 300 && seen.revokes === 0; i++) {
      await resumed.session.syncNow();
      seen = await observeRelay(env, recipient);
      if (seen.revokes === 0) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(seen.revokes, 1);
  } finally {
    await resumed.close();
  }
});

test("admin: a crash between signing and saving the step never strands a usable invitation or revokes a spent one", { timeout: 300_000 }, async (t) => {
  // Before invitation_saved: the invitation is appended but the record still says request_scanned, so the screen
  // offers Cancel. Cancel signs nothing (row 624 review: the held invitation may be another admin phone's, with a
  // live offer); it says Revoke should be offered, and People lists the invitation with Revoke.
  await t.test("cancel at request_scanned signs nothing and leaves an invitation signed before the step was saved for Revoke", async () => {
    const slot = env.takeSlot();
    const adminDisks = new PhoneDisks();
    const run: CeremonyRun = {
      joiner: await launchJoiner(new PhoneDisks(), slotSeed(slot)),
      admin: await launchAdmin(env, adminDisks, new FaultPlan({ tag: "invitation_saved", mode: "before" })),
      slot,
      artifacts: {},
    };
    let recipient = "";
    try {
      assert.equal(await drive(run), "crashed");
      recipient = run.joiner.ceremony.state().publicKey!;
    } finally {
      await run.joiner.close();
      await run.admin.close();
    }
    const resumed = await launchAdmin(env, adminDisks);
    try {
      assert.equal(resumed.ceremony.state().find((c) => c.recipient === recipient)?.step, "request_scanned");
      const held = resumed.session.admissionFacts(recipient);
      assert.ok(held, "the invitation signed before the crash is held");
      const signsBefore = resumed.signs.count;
      assert.deepEqual(await resumed.ceremony.cancel(recipient), { ok: true, value: { revokeOffered: true } });
      assert.equal(resumed.signs.count, signsBefore, "Cancel signs nothing");
      assert.equal(resumed.ceremony.state().find((c) => c.recipient === recipient), undefined, "Cancel clears the record");
      const models = resumed.session.read();
      assert.equal(models.invitations.outstandingInvitations.find((i) => i.id === held!.invitationId)?.revoked, false);
      const screen = peopleScreen(
        { roster: models.roster, invitations: models.invitations, abilities: models.abilities, spaceReplica: models.group!.replica },
        resumed.ceremony.state(),
        (k, p) => p ?? k,
      );
      assert.deepEqual(
        screen.outstanding.filter((o) => o.invitationId === held!.invitationId).map((o) => o.revoke),
        [true],
        "People lists the stranded invitation once, with Revoke",
      );
      // Revoke from People (after its confirmation) leaves no usable invitation.
      assert.ok((await resumed.session.revokeInvitation(held!.invitationId)).ok);
      assert.equal(resumed.session.admissionFacts(recipient), null, "no usable invitation is left");
    } finally {
      await resumed.close();
    }
  });
  // Before admission_saved: the admit is appended but the record still says acceptance_scanned; Revoke is refused.
  await t.test("revoke refuses not_open once an admit is held for the invitation", async () => {
    const slot = env.takeSlot();
    const adminDisks = new PhoneDisks();
    const run: CeremonyRun = {
      joiner: await launchJoiner(new PhoneDisks(), slotSeed(slot)),
      admin: await launchAdmin(env, adminDisks, new FaultPlan({ tag: "admission_saved", mode: "before" })),
      slot,
      artifacts: {},
    };
    let recipient = "";
    try {
      assert.equal(await drive(run), "crashed");
      recipient = run.joiner.ceremony.state().publicKey!;
    } finally {
      await run.joiner.close();
      await run.admin.close();
    }
    const resumed = await launchAdmin(env, adminDisks);
    try {
      assert.equal(resumed.ceremony.state().find((c) => c.recipient === recipient)?.step, "acceptance_scanned");
      const signs = resumed.signs.count;
      assert.deepEqual(await resumed.ceremony.revoke(recipient), { ok: false, reason: "not_open" });
      assert.equal(resumed.signs.count, signs, "nothing signed");
      assert.ok(resumed.ceremony.state().some((c) => c.recipient === recipient), "the record stays");
    } finally {
      await resumed.close();
    }
  });
});
