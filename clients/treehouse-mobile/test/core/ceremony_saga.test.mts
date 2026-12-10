import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { decodeTreehouseAcceptance, decodeTreehouseJoinRequest, decodeTreehouseOffer } from "@treetopdevs/lattice-client";
import {
  drive,
  launchAdmin,
  pause,
  launchJoiner,
  observeRelay,
  PhoneDisks,
  postOnRelay,
  slotSeed,
  startCeremonyEnv,
} from "../support/ceremony_harness";
import type { CeremonyEnv, CeremonyRun } from "../support/ceremony_harness";

// M2.2: the joiner and admin sagas over the local BEAM relay with real sockets. Reference: the relay log,
// pulled by the observer's own connection and judged by lattice-client's observeTreehouse (not the app's
// projection). Artifact texts and seeds are never compared with assert.equal or printed: only lengths,
// counts, hashes and booleans.

let env: CeremonyEnv;
let run: CeremonyRun;
let joinerDisks: PhoneDisks;
let adminDisks: PhoneDisks;
let postId = "";

before(async () => {
  env = await startCeremonyEnv();
});
after(async () => {
  await run?.joiner.close();
  await run?.admin.close();
  await env?.stop();
});

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

test("joiner and admin complete the ceremony over the local relay and the joiner posts on_relay", { timeout: 300_000 }, async () => {
  const slot = env.takeSlot();
  joinerDisks = new PhoneDisks();
  adminDisks = new PhoneDisks();
  run = { joiner: await launchJoiner(joinerDisks, slotSeed(slot)), admin: await launchAdmin(env, adminDisks), slot, artifacts: {} };
  assert.equal(run.joiner.ceremony.state().step, "no_key");
  assert.equal(await drive(run), "ready");
  const session = run.joiner.ceremony.session()!;
  assert.equal(session.read().status.phase, "member");
  postId = await postOnRelay(run.joiner, env.group.thread.replica, "first post after joining");
  assert.ok(postId.length > 0);
  assert.equal(run.admin.ceremony.state()[0]?.step, "admission_on_relay");
});

test("the relay log, pulled by an independent connection and judged by observeTreehouse, holds one issue_invitation, one admit_member and one grant per scoped thread for the joiner, and the joiner's post", async () => {
  const recipient = run.joiner.ceremony.state().publicKey!;
  const seen = await observeRelay(env, recipient);
  assert.equal(seen.honoredInvitations, 1);
  assert.equal(seen.admits, 1);
  assert.equal(seen.grants, 1, "one scoped Thread, one grant");
  assert.ok(seen.threadFrames.some((f) => f.id === postId), "the joiner's post is in the relay's Thread log");
  assert.deepEqual(seen.posts, ["first post after joining"]);
});

test("artifacts carry no secret field and measured lengths are logged, without contents", (t) => {
  const { request, offer, acceptance } = run.artifacts;
  assert.ok(request && offer && acceptance, "all three artifacts were handed off");
  // lattice-client's decoders refuse a secret-named field (secret_field) anywhere in an artifact.
  assert.doesNotThrow(() => decodeTreehouseJoinRequest(request));
  assert.doesNotThrow(() => decodeTreehouseOffer(offer));
  assert.doesNotThrow(() => decodeTreehouseAcceptance(acceptance));
  const seedHex = Buffer.from(slotSeed(run.slot)).toString("hex");
  const seedB64 = Buffer.from(slotSeed(run.slot)).toString("base64");
  for (const text of [request, offer, acceptance]) {
    assert.equal(text.includes(seedHex) || text.includes(seedB64), false, "no seed in an artifact");
  }
  t.diagnostic(`artifact lengths: join request ${request.length}, offer ${offer.length}, acceptance ${acceptance.length} characters`);
});

test("repeating offer, acceptance or admit changes nothing durable", async () => {
  const recipient = run.joiner.ceremony.state().publicKey!;
  const durable = () => hash([joinerDisks.local.snapshot, [...joinerDisks.replicas.replicas], adminDisks.local.snapshot, [...adminDisks.replicas.replicas]]);
  const before = durable();
  const signsBefore = run.admin.signs.count;
  // Row 671: once this phone's admit is saved, the spent invitation's offer is never handed out again.
  assert.deepEqual(await run.admin.ceremony.offer(recipient), { ok: false, reason: "not_open" });
  const acceptance = await run.joiner.ceremony.acceptance();
  assert.ok(acceptance.ok);
  assert.equal(hash(acceptance.value), hash(run.artifacts.acceptance), "the same acceptance text");
  const admitted = await run.admin.ceremony.admit(recipient);
  assert.ok(admitted.ok);
  // Straight through the session too: lattice-client skips the parts already held.
  const again = await run.admin.session.admitAndGrant(acceptance.value);
  assert.deepEqual(again, { ok: true, value: { admit: null, grants: [] } });
  // Row 670: a spent invitation is never handed out as a new one, and none is minted.
  const reissued = await run.admin.session.issueInvitation(recipient, env.relay.routes.map((r) => r.replica));
  assert.deepEqual(reissued, { ok: false, reason: "already_admitted" });
  assert.equal(run.admin.signs.count, signsBefore, "nothing was signed");
  assert.equal(durable(), before, "no durable byte changed");
  const seen = await observeRelay(env, recipient);
  assert.equal(seen.honoredInvitations, 1);
  assert.equal(seen.admits, 1);
  assert.equal(seen.grants, 1);
});

test("offer is not available before the invitation is on the relay", { timeout: 120_000 }, async () => {
  const slot = env.takeSlot();
  const joiner = await launchJoiner(new PhoneDisks(), slotSeed(slot));
  const admin = await launchAdmin(env, new PhoneDisks());
  try {
    await joiner.ceremony.createKey();
    const request = await joiner.ceremony.joinRequest();
    assert.ok(request.ok);
    assert.equal((await admin.session.goOffline()).ok, true);
    const scanned = await admin.ceremony.scanRequest(request.value, { joinerRealm: `j-${String(slot).padStart(2, "0")}` });
    assert.ok(scanned.ok);
    const created = await admin.ceremony.createInvitation(scanned.value.recipient);
    assert.ok(created.ok && !created.value.reused);
    assert.deepEqual(await admin.ceremony.offer(scanned.value.recipient), { ok: false, reason: "not_open" });
    assert.deepEqual(await admin.ceremony.waitOnRelay(scanned.value.recipient), { ok: true, value: false }, "offline: not on the relay");
    assert.deepEqual(await admin.ceremony.offer(scanned.value.recipient), { ok: false, reason: "not_open" });
    assert.equal((await admin.session.goOnline()).ok, true);
    let onRelay = false;
    for (let i = 0; i < 50 && !onRelay; i++) {
      const waited = await admin.ceremony.waitOnRelay(scanned.value.recipient);
      onRelay = waited.ok && waited.value;
      if (!onRelay) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(onRelay, true);
    const offer = await admin.ceremony.offer(scanned.value.recipient);
    assert.equal(offer.ok, true);
    assert.equal(admin.ceremony.state().find((c) => c.recipient === scanned.value.recipient)?.step, "offer_shown");
  } finally {
    await joiner.close();
    await admin.close();
  }
});

test("name() saves the petname on the record at every step and the desk shows it", { timeout: 300_000 }, async () => {
  const slot = env.takeSlot();
  const joiner = await launchJoiner(new PhoneDisks(), slotSeed(slot));
  const disks = new PhoneDisks();
  const admin = await launchAdmin(env, disks);
  try {
    await joiner.ceremony.createKey();
    const request = await joiner.ceremony.joinRequest();
    assert.ok(request.ok);
    const scanned = await admin.ceremony.scanRequest(request.value, { joinerRealm: `j-${String(slot).padStart(2, "0")}` });
    assert.ok(scanned.ok);
    const recipient = scanned.value.recipient;
    let n = 0;
    const check = async (step: string) => {
      const name = `name ${++n}`;
      assert.deepEqual(await admin.ceremony.name(recipient, name), { ok: true, value: null }, step);
      assert.equal(admin.local.ceremonies().find((c) => c.side === "admin" && c.recipient === recipient)?.petname, name, `${step}: saved on the record`);
      assert.equal(admin.local.petname(recipient), name, `${step}: saved as the petname`);
      assert.equal(admin.ceremony.state().find((c) => c.recipient === recipient)?.petname, name, `${step}: the saga view`);
      const desk = admin.session.read().invitations.ceremonies.find((c) => c.recipient === recipient);
      if (step !== "admission_on_relay") assert.equal(desk?.petname, name, `${step}: the desk shows it`);
      assert.equal(admin.ceremony.state().find((c) => c.recipient === recipient)?.step, step, "naming never moves the step");
    };
    await check("request_scanned");
    // A rescan with the same realm and a new name saves the name on the record too.
    assert.ok((await admin.ceremony.scanRequest(request.value, { petname: "rescanned" })).ok);
    assert.equal(admin.local.ceremonies().find((c) => c.side === "admin" && c.recipient === recipient)?.petname, "rescanned");
    assert.ok((await admin.ceremony.createInvitation(recipient)).ok);
    await check("invitation_saved");
    for (let i = 0; i < 300; i++) {
      const w = await admin.ceremony.waitOnRelay(recipient);
      if (w.ok && w.value) break;
      await pause(100);
    }
    await check("invitation_on_relay");
    const offer = await admin.ceremony.offer(recipient);
    assert.ok(offer.ok);
    await check("offer_shown");
    assert.ok((await joiner.ceremony.reviewOffer(offer.value)).ok);
    assert.ok((await joiner.ceremony.confirmOffer()).ok);
    let verified = await joiner.ceremony.verify();
    for (let i = 0; i < 50 && !verified.ok; i++) {
      await pause(200);
      verified = await joiner.ceremony.verify();
    }
    assert.ok(verified.ok, JSON.stringify(verified));
    const acceptance = await joiner.ceremony.acceptance();
    assert.ok(acceptance.ok);
    assert.ok((await admin.ceremony.scanAcceptance(acceptance.value)).ok);
    await check("acceptance_scanned");
    assert.ok((await admin.ceremony.admit(recipient)).ok);
    await check("admission_saved");
    for (let i = 0; i < 300; i++) {
      const w = await admin.ceremony.waitAdmissionOnRelay(recipient);
      if (w.ok && w.value) break;
      await pause(100);
    }
    await check("admission_on_relay");
    // The record keeps the name as the LocalStore does: trimmed, at most 40 code points.
    assert.ok((await admin.ceremony.name(recipient, ` ${"n".repeat(45)} `)).ok);
    assert.equal(admin.local.ceremonies().find((c) => c.side === "admin" && c.recipient === recipient)?.petname, "n".repeat(40));
    assert.equal(admin.local.petname(recipient), "n".repeat(40));
    // Empty clears it.
    assert.ok((await admin.ceremony.name(recipient, "  ")).ok);
    assert.equal(admin.local.ceremonies().find((c) => c.side === "admin" && c.recipient === recipient)?.petname, undefined);
    assert.equal(admin.local.petname(recipient), null);
  } finally {
    await joiner.close();
    await admin.close();
  }
});
