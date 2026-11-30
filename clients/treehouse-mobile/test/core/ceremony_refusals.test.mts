import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import {
  authorTreehouseCommand,
  carrierOpsToSemanticOps,
  decodeTreehouseAcceptance,
  decodeTreehouseOffer,
  encodeTreehouseAcceptance,
  frontier,
  memberCapability,
  treehouseCommandDecoders,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, TreehouseCommand } from "@treetopdevs/lattice-client";
import { JOINER_CEREMONY_ID } from "../../src/session/ceremony/types";
import { joinScreen } from "../../src/ui/join_view";
import { connectAs } from "../support/local_relay";
import {
  drive,
  FaultPlan,
  launchAdmin,
  launchJoiner,
  observeRelay,
  pause,
  PhoneDisks,
  poolIdentity,
  postOnRelay,
  poolRealm,
  slotSeed,
  startCeremonyEnv,
} from "../support/ceremony_harness";
import type { AdminPhone, CeremonyEnv, JoinerPhone } from "../support/ceremony_harness";

// M2.2 refusals over the local relay. The reasons are lattice-client's review and admit reasons, observed
// through the sagas; the Sim enrollment vectors carry no refusal reasons for these cases, so none of these is
// Sim-referenced. Ops the "admin" adds out of band (a revoke, a new Thread) are authored with lattice-client
// and relayed over the admin's own carrier connection.

let env: CeremonyEnv;
before(async () => {
  env = await startCeremonyEnv();
});
after(async () => {
  await env?.stop();
});

async function phones(slot: number | null): Promise<{ joiner: JoinerPhone; admin: AdminPhone }> {
  const seed = slot === null ? new Uint8Array(randomBytes(32)) : slotSeed(slot);
  return { joiner: await launchJoiner(new PhoneDisks(), seed), admin: await launchAdmin(env, new PhoneDisks()) };
}

async function close(p: { joiner: JoinerPhone; admin: AdminPhone }) {
  await p.joiner.close();
  await p.admin.close();
}

/** Admin scans the request (optionally assigning another realm) and hands out the offer once on the relay. */
async function offerFor(p: { joiner: JoinerPhone; admin: AdminPhone }, request: string, realm: string): Promise<{ recipient: string; offer: string }> {
  const scanned = await p.admin.ceremony.scanRequest(request, { joinerRealm: realm });
  assert.ok(scanned.ok);
  const recipient = scanned.value.recipient;
  assert.ok((await p.admin.ceremony.createInvitation(recipient)).ok);
  for (let i = 0; i < 100; i++) {
    const waited = await p.admin.ceremony.waitOnRelay(recipient);
    if (waited.ok && waited.value) break;
    await pause(100);
  }
  const offer = await p.admin.ceremony.offer(recipient);
  assert.ok(offer.ok, "offer handed out");
  return { recipient, offer: offer.value };
}

async function joinerRequest(joiner: JoinerPhone): Promise<string> {
  assert.ok((await joiner.ceremony.createKey()).ok);
  const request = await joiner.ceremony.joinRequest();
  assert.ok(request.ok);
  return request.value;
}

/** Author one Space command as the admin over the relay's Space log and relay it. */
async function adminSpaceCommand(command: TreehouseCommand): Promise<CarrierOpFrame> {
  const route = env.relay.routes.find((r) => r.replica === env.group.space.replica)!;
  const frames = (await observeRelay(env, "none")).spaceFrames;
  const cap = memberCapability(frames, env.group.admin.pubkey, env.group.space.replica, { product: "Treehouse.Space", command: command.command })!;
  const frame = await authorTreehouseCommand({
    product: "Treehouse.Space",
    replica: env.group.space.replica,
    deps: frontier(carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Space"))),
    signer: env.group.admin.signer,
    capId: cap.id,
    command,
  });
  const client = await connectAs(env.group.admin, route);
  try {
    const report = await client.relay(frame);
    assert.deepEqual(report.accepted, [frame.id]);
  } finally {
    client.close();
  }
  return frame;
}

async function confirmAndVerify(joiner: JoinerPhone, offer: string) {
  assert.ok((await joiner.ceremony.reviewOffer(offer)).ok);
  assert.ok((await joiner.ceremony.confirmOffer()).ok);
  return joiner.ceremony.verify();
}

test("wrong recipient offer refuses wrong_recipient", { timeout: 120_000 }, async () => {
  const otherSlot = env.takeSlot();
  const intended = await phones(env.takeSlot());
  const other = await phones(otherSlot);
  try {
    const request = await joinerRequest(intended.joiner);
    await joinerRequest(other.joiner);
    // The admin made the offer for the intended phone but gave it the other phone's relay name, so the other
    // phone can reach the relay and see that the invitation names a different key.
    const { offer } = await offerFor(intended, request, poolRealm(otherSlot));
    assert.deepEqual(await confirmAndVerify(other.joiner, offer), { ok: false, reason: "wrong_recipient" });
    assert.equal(other.joiner.ceremony.state().refusal, "wrong_recipient");
    assert.equal(other.joiner.ceremony.state().step, "routes_saved", "nothing past the saved routes");
  } finally {
    await close(intended);
    await close(other);
  }
});

test("revoked invitation refuses revoked", { timeout: 120_000 }, async () => {
  const slot = env.takeSlot();
  const p = await phones(slot);
  try {
    const { offer } = await offerFor(p, await joinerRequest(p.joiner), poolRealm(slot));
    const invitationId = p.admin.ceremony.state()[0]!.invitationId!;
    await adminSpaceCommand({ command: "revoke_invitation", invitationId } as TreehouseCommand);
    assert.deepEqual(await confirmAndVerify(p.joiner, offer), { ok: false, reason: "revoked" });
  } finally {
    await close(p);
  }
});

test("joiner without relay admission is relay_refused at verify", { timeout: 120_000 }, async () => {
  // A key the relay manifest does not admit, under the admin's default realm for it.
  const p = await phones(null);
  try {
    const request = await joinerRequest(p.joiner);
    const scanned = await p.admin.ceremony.scanRequest(request);
    assert.ok(scanned.ok);
    assert.match(scanned.value.joinerRealm, /^m-[0-9a-f]{12}$/);
    const { offer } = await offerFor(p, request, scanned.value.joinerRealm);
    assert.deepEqual(await confirmAndVerify(p.joiner, offer), { ok: false, reason: "relay_refused" });
  } finally {
    await close(p);
  }
});

test("flipped acceptance byte refuses invalid_acceptance and signs nothing", { timeout: 120_000 }, async () => {
  const slot = env.takeSlot();
  const p = await phones(slot);
  try {
    const { offer, recipient } = await offerFor(p, await joinerRequest(p.joiner), poolRealm(slot));
    assert.ok((await confirmAndVerify(p.joiner, offer)).ok);
    const acceptance = await p.joiner.ceremony.acceptance();
    assert.ok(acceptance.ok);
    const decoded = decodeTreehouseAcceptance(acceptance.value);
    const signature = Buffer.from(decoded.acceptance, "base64");
    signature[0] = signature[0]! ^ 0x01;
    const flipped = encodeTreehouseAcceptance({ ...decoded, acceptance: signature.toString("base64") });
    const signsBefore = p.admin.signs.count;
    const opCounts = () => p.admin.session.read().audit.replicas.map((r) => r.opCount).join(",");
    const framesBefore = opCounts();
    assert.ok((await p.admin.ceremony.scanAcceptance(flipped)).ok, "saved before admit signs anything");
    assert.deepEqual(await p.admin.ceremony.admit(recipient), { ok: false, reason: "invalid_acceptance" });
    assert.equal(p.admin.signs.count, signsBefore, "nothing was signed");
    assert.equal(opCounts(), framesBefore, "nothing was added to the held history");
    // The real acceptance, scanned again, admits.
    assert.ok((await p.admin.ceremony.scanAcceptance(acceptance.value)).ok);
    assert.ok((await p.admin.ceremony.admit(recipient)).ok);
  } finally {
    await close(p);
  }
});

test("pasting the wrong artifact kind refuses wrong_product at every paste", { timeout: 120_000 }, async () => {
  const slot = env.takeSlot();
  const p = await phones(slot);
  try {
    const request = await joinerRequest(p.joiner);
    const { offer, recipient } = await offerFor(p, request, poolRealm(slot));
    // Joiner: the offer paste given a join request.
    assert.deepEqual(await p.joiner.ceremony.reviewOffer(request), { ok: false, reason: "wrong_product" });
    // Admin: the request paste given an offer, the acceptance paste given a join request or an offer.
    assert.deepEqual(await p.admin.ceremony.scanRequest(offer), { ok: false, reason: "wrong_product" });
    assert.deepEqual(await p.admin.ceremony.scanAcceptance(request), { ok: false, reason: "wrong_product" });
    assert.deepEqual(await p.admin.ceremony.scanAcceptance(offer), { ok: false, reason: "wrong_product" });
    assert.equal(p.admin.ceremony.state().find((c) => c.recipient === recipient)?.step, "offer_shown", "no step moved");
    assert.equal(p.joiner.ceremony.state().step, "request_shown");
  } finally {
    await close(p);
  }
});

test("an invitation revoked after the acceptance takes a replacement offer and a new acceptance", { timeout: 120_000 }, async () => {
  const slot = env.takeSlot();
  const p = await phones(slot);
  try {
    const request = await joinerRequest(p.joiner);
    const first = await offerFor(p, request, poolRealm(slot));
    assert.ok((await confirmAndVerify(p.joiner, first.offer)).ok);
    assert.ok((await p.joiner.ceremony.acceptance()).ok);
    const firstId = p.admin.ceremony.state()[0]!.invitationId!;
    assert.deepEqual(await p.joiner.ceremony.reviewOffer(first.offer), { ok: false, reason: "not_open" }, "a live invitation is not replaced");
    await adminSpaceCommand({ command: "revoke_invitation", invitationId: firstId } as TreehouseCommand);
    assert.deepEqual(await p.joiner.ceremony.checkAdmitted(), { ok: false, reason: "revoked" });
    assert.ok(joinScreen(p.joiner.ceremony.state()).actions.some((a) => a.id === "paste"), "Paste is offered");
    // The admin starts over for the same key and, holding the revoke, issues a new invitation.
    assert.ok((await p.admin.ceremony.cancel(first.recipient)).ok);
    assert.ok((await p.admin.session.syncNow()).ok);
    const second = await offerFor(p, request, poolRealm(slot));
    const secondId = p.admin.ceremony.state()[0]!.invitationId!;
    assert.notEqual(secondId, firstId);
    assert.ok((await p.joiner.ceremony.reviewOffer(second.offer)).ok);
    assert.ok((await p.joiner.ceremony.confirmOffer()).ok);
    assert.equal(p.joiner.ceremony.state().acceptance, null, "the revoked invitation's acceptance is dropped");
    assert.ok((await p.joiner.ceremony.verify()).ok);
    const acceptance = await p.joiner.ceremony.acceptance();
    assert.ok(acceptance.ok);
    assert.equal(decodeTreehouseAcceptance(acceptance.value).invitationId === secondId, true, "the new acceptance names the new invitation");
    assert.ok((await p.admin.ceremony.scanAcceptance(acceptance.value)).ok);
    assert.ok((await p.admin.ceremony.admit(second.recipient)).ok);
  } finally {
    await close(p);
  }
});

test("a removal after the saved admitted step refuses checkAdmitted and Open", { timeout: 120_000 }, async () => {
  const slot = env.takeSlot();
  const joinerDisks = new PhoneDisks();
  const run = {
    joiner: await launchJoiner(joinerDisks, slotSeed(slot), new FaultPlan({ tag: "ready", mode: "before" })),
    admin: await launchAdmin(env, new PhoneDisks()),
    slot,
    artifacts: {},
  };
  try {
    assert.equal(await drive(run), "crashed", "closed before Open saved ready");
  } finally {
    await run.joiner.close();
    await run.admin.close();
  }
  await adminSpaceCommand({ command: "remove_member", recipient: poolIdentity(slot).pubkey } as TreehouseCommand);
  const joiner = await launchJoiner(joinerDisks, slotSeed(slot));
  try {
    assert.equal(joiner.ceremony.state().step, "admitted");
    assert.deepEqual(await joiner.ceremony.checkAdmitted(), { ok: false, reason: "member_removed" });
    assert.notEqual(joinScreen(joiner.ceremony.state()).panel, "ready", "no \"You're in\"");
    assert.deepEqual(await joiner.ceremony.finish(), { ok: false, reason: "member_removed" });
    assert.equal(joiner.local.ceremony(JOINER_CEREMONY_ID)?.step, "admitted", "ready is never saved");
  } finally {
    await joiner.close();
  }
  // With the removal held, a relaunch says so on resume, from the held frames, before any action.
  const relaunched = await launchJoiner(joinerDisks, slotSeed(slot));
  try {
    assert.equal(relaunched.ceremony.state().step, "admitted");
    assert.equal(relaunched.ceremony.state().refusal, "member_removed");
    assert.notEqual(joinScreen(relaunched.ceremony.state()).panel, "ready");
  } finally {
    await relaunched.close();
  }
});

test("a rescanned request corrects the realm only before the invitation; the returned realm is the offer's", { timeout: 120_000 }, async () => {
  // Row 624 review round 2: a rescan with another realm returned it while the record and the offer kept the first.
  const slot = env.takeSlot();
  const p = await phones(slot);
  try {
    const request = await joinerRequest(p.joiner);
    const realm = poolRealm(slot);
    const other = `${realm}-x`;
    const first = await p.admin.ceremony.scanRequest(request, { joinerRealm: other });
    assert.ok(first.ok && first.value.joinerRealm === other);
    const corrected = await p.admin.ceremony.scanRequest(request, { joinerRealm: realm });
    assert.ok(corrected.ok && corrected.value.joinerRealm === realm, "corrected before the invitation");
    assert.equal(p.admin.ceremony.state()[0]!.joinerRealm, realm, "the correction is saved");
    const { recipient, offer } = await offerFor(p, request, realm);
    assert.equal(decodeTreehouseOffer(offer).localRealm, realm, "the offer carries the saved realm");
    assert.deepEqual(await p.admin.ceremony.scanRequest(request, { joinerRealm: other }), { ok: false, reason: "not_open" }, "no correction once the offer exists");
    const again = await p.admin.ceremony.scanRequest(request);
    assert.ok(again.ok && again.value.joinerRealm === realm, "a plain rescan returns the saved realm");
    assert.equal(p.admin.ceremony.state().find((v) => v.recipient === recipient)!.joinerRealm, realm);
  } finally {
    await close(p);
  }
});

test("a member removed after admission is enrolled again with a fresh invitation pasted as a replacement", { timeout: 240_000 }, async () => {
  // Row 624 review round 2: the admin's rescan reused the finished record and handed out the dead offer, and the
  // joiner's copy asked for a new invitation that could not be pasted.
  const slot = env.takeSlot();
  const p = await phones(slot);
  const until = async (step: () => Promise<boolean>, what: string) => {
    for (let i = 0; i < 150; i++) {
      if (await step()) return;
      await pause(100);
    }
    assert.fail(`timed out: ${what}`);
  };
  const enroll = async (offer: string, recipient: string) => {
    assert.ok((await p.joiner.ceremony.reviewOffer(offer)).ok, "offer reviewed");
    assert.ok((await p.joiner.ceremony.confirmOffer()).ok);
    assert.ok((await p.joiner.ceremony.verify()).ok);
    const acceptance = await p.joiner.ceremony.acceptance();
    assert.ok(acceptance.ok);
    assert.ok((await p.admin.ceremony.scanAcceptance(acceptance.value)).ok);
    const admitted = await p.admin.ceremony.admit(recipient);
    assert.ok(admitted.ok, `admit: ${admitted.ok ? "" : admitted.reason}`);
    await until(async () => {
      const w = await p.admin.ceremony.waitAdmissionOnRelay(recipient);
      return w.ok && w.value;
    }, "admission on the relay");
    await until(async () => {
      const c = await p.joiner.ceremony.checkAdmitted();
      return c.ok && c.value;
    }, "joiner admitted");
    return decodeTreehouseAcceptance(acceptance.value).invitationId;
  };
  try {
    const request = await joinerRequest(p.joiner);
    const first = await offerFor(p, request, poolRealm(slot));
    const firstId = await enroll(first.offer, first.recipient);
    assert.equal(p.admin.ceremony.state()[0]!.step, "admission_on_relay");
    await adminSpaceCommand({ command: "remove_member", recipient: first.recipient } as TreehouseCommand);
    assert.deepEqual(await p.joiner.ceremony.checkAdmitted(), { ok: false, reason: "member_removed" });
    assert.ok(joinScreen(p.joiner.ceremony.state()).actions.some((a) => a.id === "paste"), "Paste is offered after the removal");
    assert.deepEqual(await p.joiner.ceremony.reviewOffer(first.offer), { ok: false, reason: "not_open" }, "the removed invitation is not pasted again");
    // The admin, holding the removal, scans the same request again: a fresh ceremony and a new invitation.
    assert.ok((await p.admin.session.syncNow()).ok);
    const second = await offerFor(p, request, poolRealm(slot));
    const view = p.admin.ceremony.state().find((v) => v.recipient === first.recipient)!;
    assert.notEqual(view.invitationId, firstId, "a new invitation, not the finished one");
    assert.notEqual(decodeTreehouseOffer(second.offer).invitationId, firstId);
    const secondId = await enroll(second.offer, second.recipient);
    assert.notEqual(secondId, firstId);
    assert.equal(p.joiner.ceremony.state().step, "admitted");
    assert.equal(joinScreen(p.joiner.ceremony.state()).panel, "ready", "\"You're in\" for the new admission");
    // Past the invitation review: current membership (the session's phase) decides checkAdmitted and Open.
    assert.deepEqual(await p.joiner.ceremony.checkAdmitted(), { ok: true, value: true });
    const opened = await p.joiner.ceremony.finish();
    assert.ok(opened.ok, `Open: ${opened.ok ? "" : opened.reason}`);
    assert.equal(opened.value.read().status.phase, "member");
    const marker = `re-enrolled ${slot}`;
    await postOnRelay(p.joiner, env.group.thread.replica, marker);
    const seen = await observeRelay(env, first.recipient);
    assert.equal(seen.admits, 2, "two honored admits, one per enrollment");
    assert.ok(seen.posts.includes(marker), "the judge counts the re-enrolled member's post");
  } finally {
    await close(p);
  }
});

// Last: it adds a Thread to the Space, so no later invitation in this file could cover the scope.
test("thread added after the invitation refuses stale_scope", { timeout: 120_000 }, async () => {
  const slot = env.takeSlot();
  const p = await phones(slot);
  try {
    const { offer } = await offerFor(p, await joinerRequest(p.joiner), poolRealm(slot));
    const nonce = randomBytes(12).toString("base64url");
    await adminSpaceCommand({ command: "create_thread", title: "Later", threadReplica: `replica:treehouse:thread:${nonce}` } as TreehouseCommand);
    assert.deepEqual(await confirmAndVerify(p.joiner, offer), { ok: false, reason: "stale_scope" });
  } finally {
    await close(p);
  }
});
