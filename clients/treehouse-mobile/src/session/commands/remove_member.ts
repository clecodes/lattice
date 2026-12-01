import {
  authorTreehouseCommand,
  authorTreehouseGrantRevocation,
  base64ToBytes,
  frontier,
  memberCapability,
} from "@treetopdevs/lattice-client";
import type { CarrierDelegation, CarrierOpFrame, CarrierOpSigner, TreehouseProduct } from "@treetopdevs/lattice-client";
import { ok, refuse } from "../outcomes";
import type { Outcome, RemoveMemberRefusal } from "../outcomes";
import { abilityOf } from "../projections/abilities";
import { groupMemberKeys, spaceRoot } from "../projections/group_summary";
import { authorOf, honoredCommands, viewReplica } from "../projections/replica_view";
import type { ReplicaView } from "../projections/replica_view";
import { prejudge, saveInOrder } from "./pipeline";
import type { CommandContext } from "./pipeline";

// removeMember (M2.5, row 638): the admin holder removes a member. Upstream has no single "remove" primitive, so
// this is lattice-client's grant revocation (authorTreehouseGrantRevocation) once per live delegation of the
// member, in held Threads first and the Space last, then the Space's remove_member command. Every refusal the app
// can decide is made before any signature. The order is what makes it retry-safe (03): a revocation the judge
// already counts is not live, so it is skipped, and remove_member is signed only while the member is still in the
// judged member set. Every candidate is pre-judged against the held frames plus the earlier candidates of its
// replica, and nothing is saved unless all of them would count. A revocation is honored only when this key issued
// the delegation or roots the replica (lattice-client authority.ts collectRevokes), so one this key cannot revoke
// is refused before signing.

const SPACE: TreehouseProduct = "Treehouse.Space";
const THREAD: TreehouseProduct = "Treehouse.Thread";

/** Judged views of the held Space and every held Thread with frames (Threads in held order). */
export function heldViews(ctx: Pick<CommandContext, "store">, space: string): { space: ReplicaView | null; threads: ReplicaView[] } {
  const viewOf = (replica: string, product: TreehouseProduct) => {
    const frames = ctx.store.profile(replica)?.frames ?? [];
    return frames.length > 0 ? viewReplica(replica, product, frames) : null;
  };
  const held = ctx.store.replicas();
  const spaceHeld = held.find((r) => r.replica === space && r.product === SPACE);
  return {
    space: spaceHeld ? viewOf(space, SPACE) : null,
    threads: held.filter((r) => r.product === THREAD).flatMap((r) => viewOf(r.replica, THREAD) ?? []),
  };
}

/** The key of a replica's honored genesis author (its root), as spaceRoot reads it. */
const rootOf = (view: ReplicaView): string | null => spaceRoot(view);

/** True when a live delegation of another key descends from `ancestor` (revoking it would take theirs away too). */
function hasDependents(view: ReplicaView, ancestor: CarrierDelegation, member: string): boolean {
  const byId = new Map([...view.delegationStates.values()].map((s) => [s.delegation.id, s.delegation]));
  return view.live.some((d) => {
    if (d.audience === member) return false;
    const seen = new Set<string>();
    for (let parent = d.parent_id; parent !== null && !seen.has(parent); parent = byId.get(parent)?.parent_id ?? null) {
      if (parent === ancestor.id) return true;
      seen.add(parent);
    }
    return false;
  });
}

async function signerOf(ctx: CommandContext, key: string): Promise<CarrierOpSigner | null> {
  if ((await ctx.custody.status()) !== "available") return null;
  return { publicKey: base64ToBytes(key), sign: (bytes) => ctx.custody.sign(bytes) };
}

export async function removeMember(
  ctx: CommandContext,
  space: string,
  pubkey: string,
): Promise<Outcome<{ revocations: string[]; removal: string | null }, RemoveMemberRefusal>> {
  const key = ctx.myKey();
  if (key === null) return refuse("identity_unavailable");
  const views = heldViews(ctx, space);
  if (views.space === null) return refuse("no_space");
  const spaceView = views.space;
  if (pubkey === key) return refuse("self");
  const member = groupMemberKeys(spaceView).includes(pubkey);
  const removedByMe = honoredCommands(spaceView, "remove_member").some((op) => op.commandArgs?.[0] === pubkey && authorOf(op) === key);
  if (!member && !removedByMe) return refuse("not_a_member");
  if (pubkey === spaceRoot(spaceView)) return refuse("is_root");
  if (spaceView.state.admin === pubkey || spaceView.state.moderator === pubkey || views.threads.some((t) => t.state.moderator === pubkey))
    return refuse("holds_role");
  const ability = ctx.ability(space, "remove_member") ?? abilityOf(spaceView, key, "remove_member");
  if (!ability.allowed) return refuse(ability.reason === "not_holder" ? "not_holder" : "no_capability");
  const capability = memberCapability(spaceView.frames, key, space, { product: SPACE, command: "remove_member" });
  if (capability === null) return refuse("no_capability");

  // Every live delegation of the member, Threads first and the Space last; each must be one this key can revoke.
  const targets: { view: ReplicaView; delegation: CarrierDelegation }[] = [];
  for (const view of [...views.threads, spaceView])
    for (const delegation of view.live.filter((d) => d.audience === pubkey)) targets.push({ view, delegation });
  for (const { view, delegation } of targets) {
    if (delegation.issuer !== key && rootOf(view) !== key) return refuse("grant_not_revocable");
    if (hasDependents(view, delegation, pubkey)) return refuse("grant_has_dependents");
  }
  const removing = Array.isArray(spaceView.state.members) && (spaceView.state.members as unknown[]).includes(pubkey);
  if (targets.length === 0 && !removing) return ok({ revocations: [], removal: null });

  const signer = await signerOf(ctx, key);
  if (signer === null) return refuse("identity_unavailable");
  const candidates: { product: TreehouseProduct; frame: CarrierOpFrame }[] = [];
  const depsOf = (view: ReplicaView) => {
    const earlier = candidates.filter((c) => c.frame.replica === view.replica).map((c) => c.frame.id);
    // Each new frame of a replica follows the one authored before it, so the held frontier plus the chain is causal.
    return earlier.length > 0 ? [earlier[earlier.length - 1]!] : frontier(view.ops);
  };
  try {
    for (const { view, delegation } of targets) {
      const frame = await authorTreehouseGrantRevocation({ replica: view.replica, deps: depsOf(view), signer, delegationId: delegation.id });
      candidates.push({ product: view.product, frame });
    }
    if (removing)
      candidates.push({
        product: SPACE,
        frame: await authorTreehouseCommand({
          product: SPACE,
          replica: space,
          deps: depsOf(spaceView),
          signer,
          capId: capability.id,
          command: { command: "remove_member", recipient: pubkey },
        }),
      });
  } catch {
    return refuse("identity_unavailable");
  }
  const verdict = prejudge(ctx, candidates);
  if (verdict !== null) return refuse(verdict);
  const failed = await saveInOrder(ctx, candidates.map((c) => c.frame));
  if (failed !== null) return refuse(failed);
  ctx.nudge();
  const removal = removing ? candidates[candidates.length - 1]!.frame.id : null;
  return ok({ revocations: candidates.filter((c) => c.frame.id !== removal).map((c) => c.frame.id), removal });
}
