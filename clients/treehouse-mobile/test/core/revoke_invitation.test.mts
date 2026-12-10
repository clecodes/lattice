import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { drive, launchAdmin, launchJoiner, observeRelay, pause, PhoneDisks, poolIdentity, slotSeed, startCeremonyEnv } from "../support/ceremony_harness";
import type { AdminPhone, CeremonyEnv, CeremonyRun } from "../support/ceremony_harness";

// M2.4 revoke_invitation over the local BEAM relay with real sockets. Reference: the relay log pulled by the
// observer's own connection and judged by lattice-client's observeTreehouse, not the app's projection.

let env: CeremonyEnv;
before(async () => {
  env = await startCeremonyEnv();
});
after(async () => {
  await env?.stop();
});

const routed = () => env.relay.routes.map((r) => r.replica);

/** Sync until the relay has acknowledged every id this phone authored in the Space. */
async function untilAcked(admin: AdminPhone, id: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await admin.session.syncNow();
    const seen = await observeRelay(env, "");
    if (seen.spaceFrames.some((f) => f.id === id)) return;
    await pause(100);
  }
  throw new Error(`${id} never reached the relay`);
}

test("admin revokes an outstanding invitation: the desk shows it revoked and observeTreehouse over an independent pull honors the revoke", { timeout: 120_000 }, async () => {
  const admin = await launchAdmin(env, new PhoneDisks());
  try {
    const recipient = poolIdentity(env.takeSlot()).pubkey;
    const issued = await admin.session.issueInvitation(recipient, routed());
    assert.ok(issued.ok, JSON.stringify(issued));
    const id = issued.value.invitationId;
    assert.equal(admin.session.read().invitations.outstandingInvitations.find((i) => i.id === id)?.revoked, false);
    const revoked = await admin.session.revokeInvitation(id);
    assert.ok(revoked.ok, JSON.stringify(revoked));
    assert.equal(admin.session.read().invitations.outstandingInvitations.find((i) => i.id === id)?.revoked, true, "the desk shows it revoked");
    await untilAcked(admin, revoked.value.id);
    const seen = await observeRelay(env, recipient);
    assert.equal(seen.revokes, 1, "the relay log holds one honored revoke of this recipient's invitation");
  } finally {
    await admin.close();
  }
});

test("a member without revoke_invitation is refused no_capability and nothing is saved", { timeout: 300_000 }, async () => {
  const slot = env.takeSlot();
  const run: CeremonyRun = { joiner: await launchJoiner(new PhoneDisks(), slotSeed(slot)), admin: await launchAdmin(env, new PhoneDisks()), slot, artifacts: {} };
  try {
    assert.equal(await drive(run), "ready");
    const other = await run.admin.session.issueInvitation(poolIdentity(env.takeSlot()).pubkey, routed());
    assert.ok(other.ok);
    await untilAcked(run.admin, other.value.invitationId);
    const member = run.joiner.ceremony.session()!;
    await member.syncNow();
    assert.equal(member.read().status.phase, "member");
    const space = env.group.space.replica;
    const outbox = () => member.read().link.routes.find((r) => r.replica === space)?.pending ?? 0;
    const frames = () => JSON.stringify(member.read().audit);
    const before = [outbox(), frames()];
    const refused = await member.revokeInvitation(other.value.invitationId);
    assert.deepEqual(refused, { ok: false, reason: "no_capability" });
    assert.deepEqual([outbox(), frames()], before, "nothing saved");
  } finally {
    await run.joiner.close();
    await run.admin.close();
  }
});

test("revoking an already revoked invitation refuses already_revoked with nothing signed", { timeout: 120_000 }, async () => {
  const admin = await launchAdmin(env, new PhoneDisks());
  try {
    const issued = await admin.session.issueInvitation(poolIdentity(env.takeSlot()).pubkey, routed());
    assert.ok(issued.ok);
    assert.ok((await admin.session.revokeInvitation(issued.value.invitationId)).ok);
    const signs = admin.signs.count;
    assert.deepEqual(await admin.session.revokeInvitation(issued.value.invitationId), { ok: false, reason: "already_revoked" });
    assert.equal(admin.signs.count, signs, "nothing signed");
  } finally {
    await admin.close();
  }
});

test("a joiner verifying an offer whose invitation the admin revoked through the saga refuses revoked", { timeout: 300_000 }, async () => {
  const slot = env.takeSlot();
  const joiner = await launchJoiner(new PhoneDisks(), slotSeed(slot));
  const admin = await launchAdmin(env, new PhoneDisks());
  try {
    await joiner.ceremony.createKey();
    const request = await joiner.ceremony.joinRequest();
    assert.ok(request.ok);
    const scanned = await admin.ceremony.scanRequest(request.value, { joinerRealm: `j-${String(slot).padStart(2, "0")}` });
    assert.ok(scanned.ok);
    const recipient = scanned.value.recipient;
    assert.ok((await admin.ceremony.createInvitation(recipient)).ok);
    let on = false;
    for (let i = 0; i < 300 && !on; i++) {
      const w = await admin.ceremony.waitOnRelay(recipient);
      on = w.ok && w.value;
      if (!on) await pause(100);
    }
    const offer = await admin.ceremony.offer(recipient);
    assert.ok(offer.ok);
    assert.ok((await joiner.ceremony.reviewOffer(offer.value)).ok);
    assert.ok((await joiner.ceremony.confirmOffer()).ok);
    const revoked = await admin.ceremony.revoke(recipient);
    assert.ok(revoked.ok && revoked.value.revokeId, JSON.stringify(revoked));
    assert.equal(admin.ceremony.state().find((c) => c.recipient === recipient), undefined, "the record is gone once the revoke is saved");
    await untilAcked(admin, revoked.value.revokeId!);
    const verified = await joiner.ceremony.verify();
    assert.deepEqual(verified, { ok: false, reason: "revoked" });
    assert.equal((await observeRelay(env, recipient)).revokes, 1);
  } finally {
    await joiner.close();
    await admin.close();
  }
});
