import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { decodeTreehouseOffer, encodeTreehouseAcceptance, encodeTreehouseOffer } from "@treetopdevs/lattice-client";
import { freshStoreEpoch, openSavedGroup } from "../../src/native/app_session";
import type { AppSession, AppSessionDeps } from "../../src/native/app_session";
import { keychainCustody } from "../../src/native/keychain_custody";
import { createSessionOwner } from "../../src/native/session_owner";
import type { Lease } from "../../src/native/session_owner";
import { openMemoryLocalStore } from "../../src/local/local_store";
import type { SavedGroup } from "../../src/local/local_store";
import type { TreehouseSession } from "../../src/session/session";
import { createJoinerCeremony } from "../../src/session/ceremony/joiner_saga";
import { createRejoin, openForRejoin, rejoinGroup } from "../../src/session/ceremony/rejoin";
import { JOINER_CEREMONY_ID, REJOIN_CEREMONY_ID } from "../../src/session/ceremony/types";
import { launchStage } from "../../src/ui/onboarding_view";
import { faultyKeys, faultyLocal, FaultPlan, launchAdmin, observeRelay, pause, PhoneDisks, poolIdentity, poolRealm, slotSeed, startCeremonyEnv } from "../support/ceremony_harness";
import type { AdminPhone, CeremonyEnv } from "../support/ceremony_harness";
import { nodeSqliteDb } from "../support/node_sqlite";

// Rows 636 and 743: a removed member joins the saved Group again from a new invitation. The phone runs the app's own
// session owner, openSavedGroup on node:sqlite files and both ceremonies, connected as src/composition.tsx connects
// them (that file loads Expo, so its few lines are repeated in `launch`). References: the saved records, the relay's
// own log judged by an observer, and what a relaunch finds. A crash is a FaultPlan at a named durable write.

let env: CeremonyEnv;
let admin: AdminPhone;
const roots: string[] = [];

before(async () => {
  env = await startCeremonyEnv();
  admin = await launchAdmin(env, new PhoneDisks());
});
after(async () => {
  await admin?.close();
  await env?.stop();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

class Phone {
  readonly disks = new PhoneDisks();
  readonly dir = mkdtempSync(join(tmpdir(), "treehouse-rejoin-"));
  readonly slot = env.takeSlot();
  readonly key = poolIdentity(this.slot).pubkey;
  constructor() {
    roots.push(this.dir);
  }
}

/** A step that must succeed, with its refusal in the failure. */
function done(outcome: { ok: boolean }): void {
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
}

async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await holds()) return;
    await pause(50);
  }
  assert.fail(`timed out: ${what}`);
}

async function launch(phone: Phone, fault = new FaultPlan(), opts: { refuseRoutes?: string } = {}) {
  const custody = keychainCustody(faultyKeys(phone.disks.keys, fault), { random: () => Uint8Array.from(slotSeed(phone.slot)) });
  const local = faultyLocal(phone.disks.local, fault);
  const deps: AppSessionDeps = {
    local,
    clock: { now: () => Date.now() },
    async openReplicaDb(name) {
      const db = nodeSqliteDb(join(phone.dir, name));
      return { ...db, runAsync: async (sql, ...params) => (fault.check(), db.runAsync(sql, ...params)), closeAsync: async () => db.close() };
    },
    readLegacyProfiles: async () => null,
    link: { pollMs: 0 },
  };
  /** The addresses each opened session dialed. */
  const opens: string[] = [];
  const owner = createSessionOwner({ stage: null, error: null, describe: () => ({ error: null, notice: null }), opened: () => undefined });
  const connect = () =>
    owner.connect(async (lease: Lease) => {
      let dialed: SavedGroup | null = null;
      const open = async (group: SavedGroup): Promise<AppSession> => {
        const identity = custody.identity(group.localRealm)!;
        const opening = await openForRejoin(local, identity.publicKeyBase64, group, async (wanted) => {
          const url = wanted.routes[0]!.url;
          if (opts.refuseRoutes && url.includes(opts.refuseRoutes)) throw new Error("invalid_route");
          const app = await openSavedGroup(deps, identity, wanted);
          opens.push(new URL(url).hostname);
          return app;
        });
        dialed = opening.dialed;
        return opening.opened;
      };
      const ceremony = lease.hold(
        createJoinerCeremony({
          custody,
          local,
          now: () => Date.now(),
          openGroup: async (group) => (await lease.replace(() => open(group))).session,
          groupSession: () => lease.session?.session ?? null,
          closeGroup: () => lease.closeSession(),
          freshStoreEpoch: (key) => freshStoreEpoch(deps, key),
          unsentCount: () => lease.session?.unsentCount() ?? 0,
          heldPhase: () => lease.session?.heldPhase() ?? null,
        }),
      );
      await ceremony.resume();
      const stage = launchStage({ custody: (await custody.status()) as "none" | "available", ceremonyStep: local.ceremony(JOINER_CEREMONY_ID)?.step ?? null, groupSaved: local.group() !== null });
      const group = local.group();
      if (stage === "group" && lease.session === null && group) await lease.open(() => open(group));
      const rejoin = lease.hold(createRejoin({ local, publicKey: () => ceremony.state().publicKey, groupSession: () => lease.session?.session ?? null, dialed: () => dialed }));
      return { identity: null, app: stage === "group" ? lease.session : null, detail: null, stage, joiner: { ceremony, custody, app: () => lease.session }, rejoin, openAdmin: null };
    });
  await connect();
  return {
    owner,
    local,
    fault,
    opens,
    connect,
    get joiner() {
      return owner.snapshot().joiner!;
    },
    get rejoin() {
      return owner.snapshot().rejoin!;
    },
    get session() {
      return owner.snapshot().app!.session;
    },
    close: () => owner.end().catch(() => undefined),
  };
}
type Launched = Awaited<ReturnType<typeof launch>>;

/** The admin's offer for this key; `host` rewrites the address its routes dial. */
async function offerFor(phone: Phone, request: string, host?: string): Promise<string> {
  done(await admin.session.syncNow());
  const scanned = await admin.ceremony.scanRequest(request, { joinerRealm: poolRealm(phone.slot) });
  assert.ok(scanned.ok, JSON.stringify(scanned));
  done(await admin.ceremony.createInvitation(phone.key));
  await until("invitation on the relay", async () => {
    const waited = await admin.ceremony.waitOnRelay(phone.key);
    return waited.ok && waited.value;
  });
  const offer = await admin.ceremony.offer(phone.key);
  assert.ok(offer.ok, JSON.stringify(offer));
  if (!host) return offer.value;
  const decoded = decodeTreehouseOffer(offer.value);
  return encodeTreehouseOffer({ ...decoded, routes: decoded.routes.map((r) => ({ ...r, url: r.url!.replace("127.0.0.1", host) })) });
}

async function admit(phone: Phone, acceptance: string): Promise<void> {
  done(await admin.ceremony.scanAcceptance(acceptance));
  const admitted = await admin.ceremony.admit(phone.key);
  assert.ok(admitted.ok, JSON.stringify(admitted));
  await until("admission on the relay", async () => {
    const waited = await admin.ceremony.waitAdmissionOnRelay(phone.key);
    return waited.ok && waited.value;
  });
}

/** A phone that joined and opened the Group, then was removed and knows it. */
async function removedMember(): Promise<{ phone: Phone; app: Launched; firstOffer: string }> {
  const phone = new Phone();
  const app = await launch(phone);
  done(await app.joiner.createKey());
  const request = await app.joiner.joinRequest();
  assert.ok(request.ok, JSON.stringify(request));
  const firstOffer = await offerFor(phone, request.value);
  done(await app.joiner.reviewOffer(firstOffer));
  done(await app.joiner.confirmOffer());
  done(await app.joiner.verify());
  const acceptance = await app.joiner.acceptance();
  assert.ok(acceptance.ok, JSON.stringify(acceptance));
  await admit(phone, acceptance.value);
  await until("joined", async () => {
    const checked = await app.joiner.checkAdmitted();
    return checked.ok && checked.value;
  });
  assert.ok(await app.owner.finishJoin());
  assert.equal(app.rejoin.state().offered, false, "a member is offered nothing");
  await remove(phone, app);
  return { phone, app, firstOffer };
}

async function remove(phone: Phone, app: Launched): Promise<void> {
  done(await admin.session.syncNow());
  const removed = await admin.session.removeMember(phone.key);
  assert.ok(removed.ok, JSON.stringify(removed));
  done(await admin.session.syncNow());
  await until("the removal arrives", async () => {
    await app.session.syncNow();
    return app.session.read().status.phase === "removed";
  });
}

const saved = (app: Launched) => ({ finished: app.local.ceremony(JOINER_CEREMONY_ID), group: app.local.group(), rejoin: app.local.ceremony(REJOIN_CEREMONY_ID) });

test("a removed member pastes a new invitation, keeps the Group while waiting, and posts again once admitted", { timeout: 120_000 }, async () => {
  const { phone, app, firstOffer } = await removedMember();
  let now = app;
  try {
    const start = saved(app);
    assert.equal(start.finished!.step, "ready");
    assert.deepEqual([app.rejoin.state().offered, app.rejoin.state().step], [true, "request"]);
    assert.deepEqual(await app.rejoin.reviewOffer(firstOffer), { ok: false, reason: "member_removed" }, "the earlier invitation");

    const offer = await offerFor(phone, app.rejoin.state().request!);
    done(await app.rejoin.reviewOffer(offer));
    assert.deepEqual(saved(app), start, "a review writes nothing");
    const confirmed = await app.rejoin.confirmOffer();
    assert.ok(confirmed.ok, JSON.stringify(confirmed));
    assert.equal(app.rejoin.state().redial, false, "the same routes keep the session");
    assert.equal(app.rejoin.state().step, "acceptance_shown");
    assert.deepEqual([saved(app).finished, saved(app).group], [start.finished, start.group], "the finished join is untouched");
    assert.equal(app.session.read().invitations.ceremonies.length, 0, "no unfinished join is listed");

    // Relaunched while waiting: still the Group, still the same acceptance.
    await app.close();
    now = await launch(phone);
    assert.equal(now.owner.snapshot().stage, "group");
    assert.ok(now.session.read().group, "the Group is readable");
    const { acceptance, offered } = now.rejoin.state();
    assert.ok(offered && acceptance);
    await admit(phone, acceptance);
    await until("member again", async () => (await now.rejoin.check()).ok && now.session.read().status.phase === "member");
    await until("the record is cleared", () => saved(now).rejoin === null);
    assert.equal(now.rejoin.state().offered, false);
    assert.deepEqual([saved(now).finished, saved(now).group], [start.finished, start.group]);

    const text = `back ${phone.slot}`;
    await until("the new grant", async () => {
      await now.session.syncNow();
      return (await now.session.postMessage(env.group.thread.replica, text)).ok;
    });
    await now.session.syncNow();
    const seen = await observeRelay(env, phone.key);
    assert.equal(seen.admits, 2);
    assert.ok(seen.posts.includes(text), "the relay's log counts the post");
  } finally {
    await now.close();
  }
});

test("an offer with other routes connects under them; stopping goes back and leaves the saved state as it was", { timeout: 120_000 }, async () => {
  const { phone, app } = await removedMember();
  try {
    const start = saved(app);
    const offer = await offerFor(phone, app.rejoin.state().request!, "localhost");
    done(await app.rejoin.reviewOffer(offer));
    done(await app.rejoin.confirmOffer());
    assert.equal(app.rejoin.state().redial, true);
    assert.equal(app.rejoin.state().step, "routes_saved");
    await app.connect();
    assert.equal(app.opens.at(-1), "localhost");
    await until("the invitation is checked by itself", () => app.rejoin.state().step === "acceptance_shown");
    assert.deepEqual([saved(app).finished, saved(app).group], [start.finished, start.group]);

    done(await app.rejoin.cancel());
    assert.equal(app.rejoin.state().redial, true);
    await app.connect();
    assert.equal(app.opens.at(-1), "127.0.0.1");
    assert.deepEqual(saved(app), start);
    assert.deepEqual([app.rejoin.state().offered, app.rejoin.state().step, app.rejoin.state().redial], [true, "request", false]);

    // Again, to the end: the checked offer's routes are the Group's from now on, also after a relaunch.
    done(await app.rejoin.reviewOffer(offer));
    done(await app.rejoin.confirmOffer());
    await app.connect();
    await until("acceptance", () => app.rejoin.state().step === "acceptance_shown");
    await admit(phone, app.rejoin.state().acceptance!);
    await until("settled", async () => (await app.rejoin.check()).ok && saved(app).rejoin === null);
    assert.equal(app.rejoin.state().redial, false, "the session already dials them");
    assert.equal(saved(app).finished!.step, "ready");
    await app.connect();
    assert.equal(app.opens.at(-1), "localhost");
    assert.ok(saved(app).group!.routes.every((r) => r.url.includes("localhost")));
    assert.equal(app.session.read().status.phase, "member");
  } finally {
    await app.close();
  }
});

test("a crash at each write of a rejoin is picked up by the next launch", { timeout: 240_000 }, async () => {
  const { phone, app } = await removedMember();
  let now: Launched = app;
  try {
    for (const mode of ["before", "after"] as const) {
      // Each round names the address the saved Group does not, so its routes are taken over at the end.
      const [from, to] = mode === "before" ? ["127.0.0.1", "localhost"] : ["localhost", "127.0.0.1"];
      const host = () => new URL(saved(now).group!.routes[0]!.url).hostname;
      const offer = await offerFor(phone, now.rejoin.state().request!, to);
      for (const tag of ["routes_saved", "acceptance_shown"]) {
        await now.close();
        now = await launch(phone, new FaultPlan({ tag, mode }));
        if (now.rejoin.state().step === "request") {
          done(await now.rejoin.reviewOffer(offer));
          await now.rejoin.confirmOffer();
          if (now.rejoin.state().redial) await now.connect();
        }
        await until(`crash ${mode} ${tag}`, () => now.fault.tripped);
        await now.close();
        now = await launch(phone);
        assert.equal(now.owner.snapshot().stage, "group", `${mode} ${tag}`);
        assert.equal(saved(now).finished!.step, "ready");
        assert.equal(saved(now).rejoin === null, tag === "routes_saved" && mode === "before");
        assert.equal(host(), from);
      }
      if (now.rejoin.state().step === "request") {
        done(await now.rejoin.reviewOffer(offer));
        done(await now.rejoin.confirmOffer());
        if (now.rejoin.state().redial) await now.connect();
      }
      await until("acceptance", () => now.rejoin.state().step === "acceptance_shown");
      const { acceptance } = now.rejoin.state();
      await now.close();
      await admit(phone, acceptance!);
      // The writes that end it: the finished join and the Group take the routes first, then the delete.
      for (const tag of ["ready", "group", "deleted"]) {
        now = await launch(phone, new FaultPlan({ tag, mode }));
        await until(`crash ${mode} ${tag}`, async () => (await now.rejoin?.check(), now.fault.tripped));
        await now.close();
      }
      now = await launch(phone);
      await until("settled", async () => (await now.rejoin.check()).ok && saved(now).rejoin === null);
      assert.equal(now.session.read().status.phase, "member");
      assert.equal(now.rejoin.state().offered, false);
      assert.equal(saved(now).finished!.step, "ready");
      assert.equal(host(), to);
      assert.equal(now.opens.at(-1), to);
      if (mode === "before") await remove(phone, now);
    }
  } finally {
    await now.close();
  }
});

test("membership wins over a record left on disk, and an unchecked offer's routes are never adopted", { timeout: 120_000 }, async () => {
  const { phone, app, firstOffer } = await removedMember();
  let now = app;
  try {
    const group = app.local.group();
    // Admitted by one invitation, with a record on disk for another, unchecked, that names other routes.
    const offer = await offerFor(phone, app.rejoin.state().request!);
    done(await app.rejoin.reviewOffer(offer));
    done(await app.rejoin.confirmOffer());
    const record = saved(app).rejoin!;
    await admit(phone, record.acceptance!);
    await until("settled", async () => (await app.rejoin.check()).ok && saved(app).rejoin === null);
    const decoded = decodeTreehouseOffer(firstOffer);
    assert.notEqual(decoded.invitationId, record.invitationId);
    const elsewhere = encodeTreehouseOffer({ ...decoded, routes: decoded.routes.map((r) => ({ ...r, url: r.url!.replace("127.0.0.1", "localhost") })) });
    await app.local.saveCeremony(REJOIN_CEREMONY_ID, { ...record, step: "routes_saved", invitationId: decoded.invitationId, offer: elsewhere });
    await app.close();
    now = await launch(phone);
    assert.equal(now.rejoin.state().offered, false, "never offered, before the delete too");
    await until("cleared", () => saved(now).rejoin === null);
    assert.deepEqual(now.local.group(), group);
    assert.equal(saved(now).finished!.step, "ready");
    await until("asks to dial the saved routes", () => now.rejoin.state().redial);
  } finally {
    await now.close();
  }
});

test("a Group saved without a join record can be joined again, and gets no invented record", { timeout: 120_000 }, async () => {
  const { phone, app } = await removedMember();
  let now = app;
  try {
    await app.local.saveCeremony(JOINER_CEREMONY_ID, null);
    await app.close();
    now = await launch(phone);
    assert.deepEqual([now.owner.snapshot().stage, now.rejoin.state().offered], ["group", true]);
    const offer = await offerFor(phone, now.rejoin.state().request!, "localhost");
    done(await now.rejoin.reviewOffer(offer));
    done(await now.rejoin.confirmOffer());
    await now.connect();
    await until("acceptance", () => now.rejoin.state().step === "acceptance_shown");
    await admit(phone, now.rejoin.state().acceptance!);
    await until("settled", async () => (await now.rejoin.check()).ok && saved(now).rejoin === null);
    assert.equal(saved(now).finished, null);
    assert.ok(now.local.group()!.routes[0]!.url.includes("localhost"));
  } finally {
    await now.close();
  }
});

test("routes that cannot open leave the Group readable, and the rejoin can be stopped there", { timeout: 120_000 }, async () => {
  const { phone, app } = await removedMember();
  let now = app;
  try {
    const start = saved(app);
    const offer = await offerFor(phone, app.rejoin.state().request!, "localhost");
    done(await app.rejoin.reviewOffer(offer));
    done(await app.rejoin.confirmOffer());
    await app.close();
    now = await launch(phone, new FaultPlan(), { refuseRoutes: "localhost" });
    assert.equal(now.opens.at(-1), "127.0.0.1");
    assert.ok(now.session.read().group);
    await until("it says so", () => now.rejoin.state().refusal === "invalid_route");
    assert.equal(now.rejoin.state().redial, false, "it does not connect in a loop");
    assert.equal(now.rejoin.state().step, "routes_saved", "the invitation is on the saved relay, and is not signed for over it");
    done(await now.rejoin.check());
    assert.equal(now.rejoin.state().redial, true, "Try again connects again");
    await now.connect();
    assert.equal(now.opens.at(-1), "127.0.0.1");
    done(await now.rejoin.cancel());
    assert.equal(now.rejoin.state().redial, false);
    assert.deepEqual(saved(now), start);
  } finally {
    await now.close();
  }
});

test("a revoked invitation and another Group's offer are refused before anything is saved", { timeout: 120_000 }, async () => {
  const { phone, app } = await removedMember();
  try {
    const start = saved(app);
    const offer = await offerFor(phone, app.rejoin.state().request!);
    const decoded = decodeTreehouseOffer(offer);
    const space = `${decoded.space.slice(0, -4)}AAAA`;
    const other = encodeTreehouseOffer({ ...decoded, space, routes: decoded.routes.map((r) => (r.replica === decoded.space ? { ...r, replica: space } : r)) });
    assert.deepEqual(await app.rejoin.reviewOffer(other), { ok: false, reason: "wrong_replica" });
    // Revoked while the phone is offline and the offer is under review: Confirm saves it, and the check finds out.
    done(await app.rejoin.reviewOffer(offer));
    done(await app.session.goOffline());
    done(await admin.ceremony.revoke(phone.key));
    await until("the revoke is on the relay", async () => (await admin.session.syncNow(), (await observeRelay(env, phone.key)).revokes === 1));
    assert.deepEqual(await app.rejoin.confirmOffer(), { ok: false, reason: "revoked" });
    assert.equal(app.rejoin.state().step, "routes_saved");
    assert.deepEqual(await app.rejoin.reviewOffer(offer), { ok: false, reason: "revoked" }, "known now, so refused at once");
    done(await app.rejoin.cancel());
    assert.deepEqual(saved(app), start);

    // Revoked and heard of during the review: Confirm saves nothing.
    const second = await offerFor(phone, app.rejoin.state().request!);
    done(await app.rejoin.reviewOffer(second));
    done(await admin.ceremony.revoke(phone.key));
    await until("the phone hears of it", async () => {
      await admin.session.syncNow();
      await app.session.syncNow();
      const held = await app.session.reviewInvitation(decodeTreehouseOffer(second).invitationId);
      return !held.ok && held.reason === "revoked";
    });
    assert.deepEqual(await app.rejoin.confirmOffer(), { ok: false, reason: "revoked" });
    assert.deepEqual(saved(app), start);
  } finally {
    await app.close();
  }
});

/** The ceremony alone over a memory store and a session whose phase the test sets. */
async function alone() {
  const key = poolIdentity(0).pubkey;
  const group: SavedGroup = {
    localRealm: "j-00",
    space: env.group.space.replica,
    routes: env.routes.map(({ replica, url, expectedPeerRealm, expectedPeerPubkey, product }) => ({ replica, url, expectedPeerRealm, expectedPeerPubkey, product })),
  };
  const threads = [{ replica: env.group.thread.replica, archived: false }];
  const routes = group.routes.map(({ product: _product, ...r }) => ({ ...r, url: r.url.replace("127.0.0.1", "localhost") }));
  const offer = encodeTreehouseOffer({ space: group.space, invitationId: env.group.space.frames[0]!.id, threads, routes, localRealm: "j-00" } as Parameters<typeof encodeTreehouseOffer>[0]);
  const signer = poolIdentity(0).signer;
  const acceptanceOf = async (invitationId: string) => encodeTreehouseAcceptance({ replica: group.space, invitationId, recipient: key, acceptance: Buffer.from(await signer.sign(new Uint8Array(1))).toString("base64") });
  const acceptance = await acceptanceOf(env.group.space.frames[0]!.id);
  const local = await openMemoryLocalStore();
  await local.saveGroup(group);
  let phase = "removed";
  let told = () => undefined as void;
  let sign: () => Promise<{ ok: true; value: string }> = async () => ({ ok: true, value: acceptance });
  let dialed: SavedGroup = group;
  let connection = "live";
  let comparison: { seq: number; heldFrames: number } | null | undefined = { seq: 1, heldFrames: 1 };
  const session = {
    read: () => ({ status: { phase }, group: null, linkStatus: { syncEnabled: true }, link: { configured: true, routes: [{ replica: group.space, connection, comparison }] } }),
    subscribe: (_select: unknown, listener: () => void) => ((told = listener), () => undefined),
    syncNow: async () => ({ ok: true, value: null }),
    reviewInvitation: async () => ({ ok: true, value: {} }),
    signAcceptance: () => sign(),
  } as unknown as TreehouseSession;
  const rejoin = createRejoin({ local, publicKey: () => key, groupSession: () => session, dialed: () => dialed });
  rejoin.refresh();
  return {
    local,
    group,
    offer,
    rejoin,
    dial: () => void (dialed = rejoinGroup(local, key)!),
    connection: (next: string, compared: typeof comparison = { seq: 1, heldFrames: 1 }) => void ((connection = next), (comparison = compared)),
    compared: (next: typeof comparison) => void (comparison = next),
    acceptance,
    acceptanceOf,
    set: (next: string) => ((phase = next), told()),
    signs: (next: typeof sign) => void (sign = next),
  };
}

test("closing waits for a write under way, so the next connect reads what it left", async () => {
  const t = await alone();
  done(await t.rejoin.reviewOffer(t.offer));
  const save = t.local.saveCeremony;
  let land!: () => void;
  const landing = new Promise<void>((resolve) => (land = resolve));
  let started = false;
  t.local.saveCeremony = async (id, record) => {
    started = true;
    await landing;
    return save(id, record);
  };
  const confirming = t.rejoin.confirmOffer();
  await until("the write starts", () => started);
  let closed = false;
  const closing = t.rejoin.close().then(() => (closed = true));
  await pause(20);
  assert.equal(closed, false);
  land();
  await closing;
  assert.equal(t.local.ceremony(REJOIN_CEREMONY_ID)?.step, "routes_saved");
  await confirming;
});

test("admitted while the acceptance is signed: not by this offer, so its routes are not taken over", async () => {
  const t = await alone();
  done(await t.rejoin.reviewOffer(t.offer));
  done(await t.rejoin.confirmOffer());
  t.dial();
  t.signs(async () => (t.set("member"), { ok: true, value: t.acceptance }));
  done(await t.rejoin.check());
  await until("cleared", () => t.local.ceremony(REJOIN_CEREMONY_ID) === null);
  assert.deepEqual(t.local.group(), t.group);
  assert.equal(t.rejoin.state().redial, true);
});

test("removed again before a queued clean-up runs: the confirmed offer stands", async () => {
  const t = await alone();
  done(await t.rejoin.reviewOffer(t.offer));
  done(await t.rejoin.confirmOffer());
  t.dial();
  t.signs(async () => {
    // Admitted and removed again while the check runs: the clean-up it queued finds no member.
    t.set("member");
    t.set("removed");
    return { ok: true, value: t.acceptance };
  });
  done(await t.rejoin.check());
  await pause(20);
  assert.equal(t.local.ceremony(REJOIN_CEREMONY_ID)?.step, "acceptance_shown");
  assert.deepEqual(t.local.group(), t.group);
});

test("a saved offer this build cannot read is not a step, and a new Confirm replaces it", async () => {
  const t = await alone();
  await t.local.saveCeremony(REJOIN_CEREMONY_ID, { side: "joiner", rejoin: true, step: "routes_saved", recipient: poolIdentity(0).pubkey, space: t.group.space, offer: "a newer format", invitationId: "i", threads: [] });
  t.rejoin.refresh();
  assert.deepEqual([t.rejoin.state().offered, t.rejoin.state().step], [true, "request"]);
  done(await t.rejoin.reviewOffer(t.offer));
  done(await t.rejoin.confirmOffer());
  assert.equal(t.local.ceremony(REJOIN_CEREMONY_ID)?.offer, t.offer);
});

test("an invitation held already is not signed for while the offer's own Space route does not answer", async () => {
  const t = await alone();
  done(await t.rejoin.reviewOffer(t.offer));
  done(await t.rejoin.confirmOffer());
  t.dial();
  // Live with a failed sync (null), and live with none finished yet (absent), are no answer either.
  for (const [connection, compared] of [["reconnecting"], ["connecting"], ["idle"], ["live", null], ["live", "absent"]] as const) {
    t.connection(connection);
    if (compared !== undefined) t.compared(compared === "absent" ? undefined : compared);
    assert.deepEqual(await t.rejoin.check(), { ok: false, reason: "relay_refused" }, connection);
    assert.equal(t.rejoin.state().step, "routes_saved");
  }
  t.connection("live");
  done(await t.rejoin.check());
  assert.equal(t.rejoin.state().step, "acceptance_shown");
});

test("a record that does not match its own offer, or has no acceptance, is not a step", async () => {
  const t = await alone();
  done(await t.rejoin.reviewOffer(t.offer));
  done(await t.rejoin.confirmOffer());
  const whole = t.local.ceremony(REJOIN_CEREMONY_ID)!;
  const { threads: _threads, ...noThreads } = whole;
  const other = await t.acceptanceOf(env.group.space.frames[1]!.id);
  for (const broken of [{ ...whole, step: "acceptance_shown", acceptance: other }, { ...whole, step: "acceptance_shown", acceptance: "a newer format" }, { ...whole, invitationId: "another" }, { ...whole, threads: [] }, noThreads, { ...whole, step: "acceptance_shown" }]) {
    await t.local.saveCeremony(REJOIN_CEREMONY_ID, broken);
    assert.equal(rejoinGroup(t.local, whole.recipient), null);
  }
  for (const good of [whole, { ...whole, step: "acceptance_shown", acceptance: t.acceptance }]) {
    await t.local.saveCeremony(REJOIN_CEREMONY_ID, good);
    assert.ok(rejoinGroup(t.local, whole.recipient));
  }
});

test("a phone that has not pulled the Space yet can stop a saved rejoin, and not start another", async () => {
  const t = await alone();
  t.set("key_only");
  assert.equal(t.rejoin.state().offered, false);
  assert.deepEqual(await t.rejoin.reviewOffer(t.offer), { ok: false, reason: "not_open" });
  t.set("removed");
  done(await t.rejoin.reviewOffer(t.offer));
  done(await t.rejoin.confirmOffer());
  t.set("key_only");
  assert.equal(t.rejoin.state().offered, true);
  assert.deepEqual(await t.rejoin.reviewOffer(t.offer), { ok: false, reason: "not_open" });
  done(await t.rejoin.cancel());
  assert.equal(t.local.ceremony(REJOIN_CEREMONY_ID), null);
});

test("Stop after a take-over that stopped halfway asks for the Group the next launch opens", async () => {
  const t = await alone();
  await t.local.saveCeremony(JOINER_CEREMONY_ID, { side: "joiner", step: "ready", recipient: poolIdentity(0).pubkey, offer: t.offer, invitationId: "i", threads: [] });
  done(await t.rejoin.reviewOffer(t.offer));
  done(await t.rejoin.confirmOffer());
  t.dial();
  // The finished join already names the offer's routes; the Group write had failed.
  assert.notDeepEqual(t.local.group(), rejoinGroup(t.local, poolIdentity(0).pubkey));
  done(await t.rejoin.cancel());
  assert.equal(t.rejoin.state().redial, false, "a launch restores the Group from the finished join");
});

test("a take-over updates the finished join also when the Group row already names the offer's routes", async () => {
  const t = await alone();
  const key = poolIdentity(0).pubkey;
  const old = encodeTreehouseOffer({ ...decodeTreehouseOffer(t.offer), routes: decodeTreehouseOffer(t.offer).routes.map((r) => ({ ...r, url: r.url!.replace("localhost", "127.0.0.1") })) });
  await t.local.saveCeremony(JOINER_CEREMONY_ID, { side: "joiner", step: "ready", recipient: key, offer: old, invitationId: "i", threads: [] });
  done(await t.rejoin.reviewOffer(t.offer));
  done(await t.rejoin.confirmOffer());
  t.dial();
  await t.local.saveGroup(rejoinGroup(t.local, key));
  done(await t.rejoin.check());
  assert.equal(t.rejoin.state().step, "acceptance_shown");
  t.set("member");
  await until("cleared", () => t.local.ceremony(REJOIN_CEREMONY_ID) === null);
  const finished = t.local.ceremony(JOINER_CEREMONY_ID)!;
  assert.deepEqual([finished.step, finished.offer], ["ready", t.offer]);
});
