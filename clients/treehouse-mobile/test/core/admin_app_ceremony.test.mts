import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";

// Row 624, the Core twin of the M2 exit run: the admin ceremony built exactly as the app builds it
// (createAdminCeremony over an AppSession and its routeConfig) as the loopback demo's steward, against the
// loopback relay whose manifest admits the joiner's key read from its join request. A joiner saga verifies the
// offer, is admitted and posts. Reference: the relay log pulled by the loopback server's own observer and
// judged by lattice-client's observeTreehouse.

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(what: string, step: () => Promise<T | null>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await step();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(150);
  }
}

test(
  "the admin ceremony built from an AppSession's routeConfig as the loopback steward issues an offer that a joiner saga verifies, is admitted, and posts, judged by the observer",
  { timeout: 300_000 },
  async (t) => {
    const { startLoopbackDemo } = await import("../support/loopback_demo");
    const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
    const { loadDemoIdentity } = await import("../../src/demo/identities");
    const { openAppSession } = await import("../../src/native/app_session");
    const { openMemoryLocalStore } = await import("../../src/local/local_store");
    const { createAdminCeremony } = await import("../../src/session/ceremony/admin_saga");
    const { defaultJoinerRealm } = await import("../../src/session/ceremony/offer_routes");
    const { identityFromSeed } = await import("../support/group_fixture");
    const { encodeTreehouseAcceptance, signTreehouseAcceptance } = await import("@treetopdevs/lattice-client");
    const { launchJoiner, PhoneDisks, postOnRelay } = await import("../support/ceremony_harness");
    const { nodeSqliteDb } = await import("../support/node_sqlite");

    // The joiner's key, known only through its public key (as the relay script reads it from the join request).
    const seed = randomBytes(32);
    const joinerKey = identityFromSeed("unused", seed).pubkey;
    const server = await startLoopbackDemo({ port: 0, admit: [{ realm: defaultJoinerRealm(joinerKey), pubkey: joinerKey }], observer: true });
    t.after(() => server.stop());

    // The admin phone: the app session over SQLite and a LocalStore, as composition.tsx opens the demo steward.
    const root = mkdtempSync(join(tmpdir(), "treehouse-admin-app-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const manifest = await fetchDemoEndpoints(server.origin);
    const founder = await loadDemoIdentity(server.origin, "steward");
    const local = await openMemoryLocalStore();
    const routes = manifest.endpoints.map((ep) => ({
      replica: ep.replica,
      product: ep.product as "Treehouse.Space" | "Treehouse.Thread",
      url: ep.ws_url,
      expectedPeerRealm: ep.peer_realm,
      expectedPeerPubkey: ep.peer_pubkey,
    }));
    const app = await openAppSession(
      { local, clock: { now: () => Date.now() }, openReplicaDb: async (name) => nodeSqliteDb(join(root, name)), readLegacyProfiles: async () => null, link: { pollMs: 0 } },
      { identity: founder, routes },
    );
    t.after(() => app.close());
    const admin = createAdminCeremony({ session: app.session, local, routes: () => app.routeConfig });
    t.after(() => admin.close());
    await admin.resume();
    const space = routes.find((r) => r.product === "Treehouse.Space")!.replica;
    const thread = routes.find((r) => r.product === "Treehouse.Thread")!.replica;
    // Invite is offered only once issue_invitation is allowed, after the first pull (the screen syncs first).
    await poll("issue_invitation allowed", async () => {
      await app.session.syncNow();
      return app.session.read().abilities.replicas[space]?.issue_invitation?.allowed ? true : null;
    });

    const joiner = await launchJoiner(new PhoneDisks(), seed);
    t.after(() => joiner.close());
    await joiner.ceremony.createKey();
    const request = await joiner.ceremony.joinRequest();
    assert.ok(request.ok);
    // The app's Paste passes no realm: the default realm is the one the relay script admitted.
    const scanned = await admin.scanRequest(request.value);
    assert.deepEqual(scanned, { ok: true, value: { recipient: joinerKey, joinerRealm: defaultJoinerRealm(joinerKey) } });
    assert.ok((await admin.name(joinerKey, "Sim joiner")).ok);
    assert.ok((await admin.createInvitation(joinerKey)).ok);
    await poll("invitation on relay", async () => {
      const w = await admin.waitOnRelay(joinerKey);
      return w.ok && w.value ? true : null;
    });
    const offer = await admin.offer(joinerKey);
    assert.ok(offer.ok);
    assert.ok((await joiner.ceremony.reviewOffer(offer.value)).ok);
    assert.ok((await joiner.ceremony.confirmOffer()).ok);
    await poll("invitation verified", async () => ((await joiner.ceremony.verify()).ok ? true : null));
    const acceptance = await joiner.ceremony.acceptance();
    assert.ok(acceptance.ok);
    assert.ok((await admin.scanAcceptance(acceptance.value)).ok);
    assert.ok((await admin.admit(joinerKey)).ok);
    // Row 624 review round 2: a normal admit is neither removed nor stale over the real session, so the admission
    // poll keeps running.
    const fresh = (step: string) => {
      const v = admin.state().find((x) => x.recipient === joinerKey)!;
      assert.equal(v.step, step);
      assert.equal(v.recipientRemoved, false, step);
      assert.equal(v.invitationStale, false, step);
    };
    fresh("admission_saved");
    await poll("admission on relay", async () => {
      const w = await admin.waitAdmissionOnRelay(joinerKey);
      return w.ok && w.value ? true : null;
    });
    fresh("admission_on_relay");
    await poll("joiner admitted", async () => {
      const c = await joiner.ceremony.checkAdmitted();
      return c.ok && c.value ? true : null;
    });
    assert.ok((await joiner.ceremony.finish()).ok);
    await postOnRelay(joiner, thread, "first post through the app ceremony");

    const seen = await server.observe(joinerKey);
    assert.equal(seen.honoredInvitations, 1);
    assert.equal(seen.admits, 1);
    assert.equal(seen.grants, 1);
    assert.deepEqual(seen.posts, ["first post through the app ceremony"]);
    // The admin side shows the name it gave and the member.
    assert.equal(local.petname(joinerKey), "Sim joiner");
    await app.session.syncNow();
    assert.ok(app.session.read().roster.members.some((m) => m.pubkey === joinerKey));

    // Row readmit: the same key, removed and then invited again, is admitted, and its finished ceremony is not
    // reported stale or revoked. The joiner saga is done, so its second acceptance is signed here, by its key.
    const firstId = admin.state().find((x) => x.recipient === joinerKey)!.invitationId;
    const removed = await app.session.removeMember(joinerKey);
    assert.ok(removed.ok, JSON.stringify(removed));
    await app.session.syncNow();
    assert.ok((await admin.scanRequest(request.value)).ok);
    const second = await admin.createInvitation(joinerKey);
    assert.ok(second.ok, JSON.stringify(second));
    assert.notEqual(second.value.invitationId, firstId);
    await poll("second invitation on relay", async () => {
      await app.session.syncNow();
      const w = await admin.waitOnRelay(joinerKey);
      return w.ok && w.value ? true : null;
    });
    assert.ok((await admin.offer(joinerKey)).ok);
    const held = await app.session.exportSpaceFrames();
    assert.ok(held.ok, JSON.stringify(held));
    const signed = await signTreehouseAcceptance({
      replica: space,
      frames: (JSON.parse(held.value.text) as { frames: CarrierOpFrame[] }).frames,
      invitationId: second.value.invitationId,
      signer: identityFromSeed("unused", seed).signer,
    });
    assert.ok((await admin.scanAcceptance(encodeTreehouseAcceptance(signed))).ok);
    const readmitted = await admin.admit(joinerKey);
    assert.ok(readmitted.ok, JSON.stringify(readmitted));
    assert.equal(readmitted.value.grantIds.length, 1);
    fresh("admission_saved");
    await poll("readmission on relay", async () => {
      const w = await admin.waitAdmissionOnRelay(joinerKey);
      return w.ok && w.value ? true : null;
    });
    fresh("admission_on_relay");
  },
);
