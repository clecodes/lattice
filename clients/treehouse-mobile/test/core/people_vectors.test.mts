import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  carrierOpsToSemanticOps,
  materialize,
  memberCapability,
  treehouseCommandDecoders,
  treehouseCommandRoles,
  treehouseSpaceSchema,
  treehouseThreadSchema,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, TreehouseCommand, TreehouseProduct } from "@treetopdevs/lattice-client";
import { projectAbilities } from "../../src/session/projections/abilities";
import { viewReplica } from "../../src/session/projections/replica_view";
import { projectRoster } from "../../src/session/projections/roster";
import { projectSessionStatus } from "../../src/session/projections/session_status";
import { holderRefusal } from "../../src/session/commands/pipeline";
import { authorAs } from "../support/authoring";
import { openPhone } from "../support/command_session";
import type { CommandPhone } from "../support/command_session";
import { buildGroup, testIdentity } from "../support/group_fixture";
import type { TestIdentity } from "../support/group_fixture";
import { loadTreehouseVector } from "../support/vectors";

// Row 638 (M2.5) against Sim. Every expected holder and member set is read from the JSON `Lattice.Sim` wrote
// (expectAtFrontier and expectAtFullFrontier); Sim names holders by realm, mapped to keys through the vector's own
// realmByPubkey. The prefixes are the frontiers Sim published, each a causal closure of its `include` ids.

type SpaceState = { admin: string | null; moderator: string | null; members: string[]; membership_events: { action: string; recipient: string }[] };

/** Sim's published frontiers for a vector: each perspective's causal closure, then the full log. */
function simFrontiers(name: string): { label: string; frames: CarrierOpFrame[]; state: SpaceState }[] {
  const vector = loadTreehouseVector(name);
  // The raw file again, for expectAtFrontier (vectors.ts reads only the full frontier).
  const raw = JSON.parse(readFileSync(new URL(`../../../lattice-client/test/vectors/${name}.json`, import.meta.url), "utf8")) as { expectAtFrontier: { include: string[]; note: string; state: SpaceState }[] };
  const byId = new Map(vector.frames.map((f) => [f.id, f]));
  const closure = (include: string[]) => {
    const seen = new Set<string>();
    const walk = (id: string) => {
      if (seen.has(id) || !byId.has(id)) return;
      seen.add(id);
      for (const dep of byId.get(id)!.deps) walk(dep);
    };
    include.forEach(walk);
    return vector.frames.filter((f) => seen.has(f.id));
  };
  return [
    ...raw.expectAtFrontier.map((p) => ({ label: p.note, frames: closure(p.include), state: p.state })),
    { label: "full", frames: vector.frames, state: vector.expected.state as SpaceState },
  ];
}

test("Roster pills and role-transfer Abilities equal Sim's admin and moderator over treehouse_space_roles at every prefix", () => {
  const vector = loadTreehouseVector("treehouse_space_roles");
  const keyOf = (realm: string | null) => (realm === null ? null : Object.entries(vector.realmByPubkey).find(([, r]) => r === realm)?.[0] ?? null);
  let compared = 0;
  for (const { label, frames, state } of simFrontiers("treehouse_space_roles")) {
    const space = viewReplica(vector.replica, "Treehouse.Space", frames);
    const admin = keyOf(state.admin);
    const moderator = keyOf(state.moderator);
    for (const me of Object.keys(vector.realmByPubkey)) {
      const roster = projectRoster({ space, threads: [], myKey: me, petname: () => null, spaceRoute: null, waitingIds: new Set() });
      for (const entry of roster.members)
        assert.deepEqual(
          entry.roles,
          [...(entry.pubkey === admin ? ["admin"] : []), ...(entry.pubkey === moderator ? ["moderator"] : [])],
          `${label}: pills of ${vector.realmByPubkey[entry.pubkey]}`,
        );
      const abilities = projectAbilities({ views: [space], myKey: me }).replicas[vector.replica]!;
      assert.equal(abilities.transfer_admin?.allowed, me === admin, `${label}: transfer_admin for ${vector.realmByPubkey[me]}`);
      assert.equal(abilities.change_moderator?.allowed, me === moderator, `${label}: change_moderator for ${vector.realmByPubkey[me]}`);
      compared++;
    }
  }
  assert.ok(compared >= 6, "two frontiers, three keys");
});

test("Roster members and the removed phase equal Sim over treehouse_space_membership", () => {
  const vector = loadTreehouseVector("treehouse_space_membership");
  const keyOf = (realm: string | null) => (realm === null ? null : Object.entries(vector.realmByPubkey).find(([, r]) => r === realm)?.[0] ?? null);
  const root = keyOf("root")!;
  // One more prefix: the causal past of the honored remove_member op. Its expected member set is Sim's own
  // membership_events (full frontier), replayed up to and including the removal.
  const fullState = vector.expected.state as SpaceState;
  const removal = carrierOpsToSemanticOps([...vector.frames], {}, treehouseCommandDecoders("Treehouse.Space")).find((op) => op.command === "remove_member")!;
  const byId = new Map(vector.frames.map((f) => [f.id, f]));
  const past = new Set<string>();
  const walk = (id: string) => {
    if (past.has(id) || !byId.has(id)) return;
    past.add(id);
    byId.get(id)!.deps.forEach(walk);
  };
  walk(removal.id);
  const upTo = fullState.membership_events.slice(0, fullState.membership_events.findIndex((e) => e.action === "remove") + 1);
  const replayed = new Set<string>();
  for (const e of upTo) (e.action === "remove" ? replayed.delete(e.recipient) : replayed.add(e.recipient));
  const throughRemoval = { label: "through the removal", frames: vector.frames.filter((f) => past.has(f.id)), state: { ...fullState, members: [...replayed], membership_events: upTo } };
  let removedSeen = 0;
  for (const { label, frames, state } of [...simFrontiers("treehouse_space_membership"), throughRemoval]) {
    const space = viewReplica(vector.replica, "Treehouse.Space", frames);
    const roster = projectRoster({ space, threads: [], myKey: root, petname: () => null, spaceRoute: null, waitingIds: new Set() });
    const expected = new Set([root, keyOf(state.admin), keyOf(state.moderator), ...state.members].filter((k): k is string => k !== null));
    assert.deepEqual(new Set(roster.members.map((m) => m.pubkey)), expected, `${label}: roster keys`);
    for (const key of Object.keys(vector.realmByPubkey)) {
      // Sim's membership_events, replayed: the last event for this key says whether it is out of the group.
      const last = state.membership_events.filter((e) => e.recipient === key).at(-1);
      const phase = projectSessionStatus({
        custody: "available",
        myKey: key,
        history: { ok: true },
        space,
        held: [{ replica: vector.replica, profile: { frames, outbox: [], acked: [] } as never }],
      }).phase;
      if (expected.has(key)) assert.equal(phase, "member", `${label}: ${vector.realmByPubkey[key]} is a member`);
      else if (last?.action === "remove") {
        assert.equal(phase, "removed", `${label}: ${vector.realmByPubkey[key]} was removed`);
        removedSeen++;
      }
      else assert.notEqual(phase, "removed", `${label}: ${vector.realmByPubkey[key]} was never removed`);
    }
  }
  // Sim's events hold a removal followed by a re-admission, so the full frontier also pins that a re-admitted key is
  // a member, not "removed".
  assert.ok(removedSeen >= 1, "the removed phase was compared at the removal");
});

const judgeOf = (product: TreehouseProduct, frames: readonly CarrierOpFrame[]) =>
  materialize(product === "Treehouse.Space" ? treehouseSpaceSchema : treehouseThreadSchema, carrierOpsToSemanticOps([...frames], {}, treehouseCommandDecoders(product)));

test("the pipeline's pre-sign holder gate equals the pre-judge verdict of a really signed candidate for every key and holder-gated command over a transferred fixture", async () => {
  // A transferred fixture: the admin hands admin and moderator to alice (Space and Thread); bob stays a member.
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const admin = await openPhone({ group });
  assert.ok((await admin.session.changeModerator(alice.pubkey)).ok);
  assert.ok((await admin.session.transferAdmin(alice.pubkey)).ok);
  const space = admin.store.profile(group.space.replica)!.frames;
  const thread = [...admin.store.profile(group.thread.replica)!.frames];
  await admin.close();
  const post = await bob.post(thread, "a post to moderate");
  thread.push(post);
  const fixture = { ...group, space: { replica: group.space.replica, frames: [...space] }, thread: { replica: group.thread.replica, frames: thread } };
  const invitation = carrierOpsToSemanticOps([...space], {}, treehouseCommandDecoders("Treehouse.Space")).find((op) => op.command === "issue_invitation")!.id;

  const commands: { product: TreehouseProduct; replica: string; frames: CarrierOpFrame[]; command: TreehouseCommand }[] = [
    { product: "Treehouse.Space", replica: group.space.replica, frames: [...space], command: { command: "issue_invitation", recipient: testIdentity("fresh").pubkey, threads: [group.thread.replica] } },
    { product: "Treehouse.Space", replica: group.space.replica, frames: [...space], command: { command: "revoke_invitation", invitationId: invitation } },
    { product: "Treehouse.Space", replica: group.space.replica, frames: [...space], command: { command: "remove_member", recipient: bob.pubkey } },
    { product: "Treehouse.Thread", replica: group.thread.replica, frames: thread, command: { command: "moderator_tombstone", postId: post.id, targetId: post.id } },
    { product: "Treehouse.Thread", replica: group.thread.replica, frames: thread, command: { command: "archive_thread" } },
  ];
  let gated = 0;
  let refusedByGate = 0;
  for (const who of [group.admin, alice, bob]) {
    const phone: CommandPhone = await openPhone({ group: fixture, as: () => who });
    try {
      const ctx = { ability: (replica: string, command: string) => phone.session.read().abilities.replicas[replica]?.[command] ?? null } as never;
      for (const { product, replica, frames, command } of commands) {
        if (treehouseCommandRoles(product, command.command).length === 0) continue;
        // Only where a candidate can really be signed: this key holds a grant that carries the command.
        const cap = memberCapability(frames, who.pubkey, replica, { product, command: command.command });
        if (cap === null) continue;
        gated++;
        const gate = holderRefusal(ctx, replica, command.command);
        const frame = await authorAs(who, product, frames, command, cap.id);
        const verdict = judgeOf(product, [...frames, frame]).quarantineReasons.get(frame.id) ?? null;
        const holderReason = verdict === "not_holder" || verdict === "stale_holder";
        if (gate !== null) refusedByGate++;
        assert.equal(gate !== null, holderReason, `${who.realm} ${command.command}: gate ${gate} judge ${verdict}`);
      }
    } finally {
      await phone.close();
    }
  }
  assert.ok(gated >= 5 && refusedByGate >= 3, `gated ${gated}, refused ${refusedByGate}: the former holder is refused for each command`);
});
