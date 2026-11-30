import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import {
  authorTreehouseCommand,
  carrierOpsToSemanticOps,
  decodeTreehouseAcceptance,
  encodeTreehouseAcceptance,
  frontier,
  memberCapability,
  treehouseCommandDecoders,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, TreehouseCommand } from "@treetopdevs/lattice-client";
import { connectAs } from "../support/local_relay";
import {
  launchAdmin,
  launchJoiner,
  observeRelay,
  pause,
  PhoneDisks,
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
