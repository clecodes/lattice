import { authorTreehouseRoleTransfer, base64ToBytes, frontier } from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, TreehouseProduct } from "@treetopdevs/lattice-client";
import { ok, refuse } from "../outcomes";
import type { Outcome, RoleTransferRefusal } from "../outcomes";
import { roleParent, roleTransferAbility } from "../projections/abilities";
import type { RoleTransferAction } from "../projections/abilities";
import { groupMemberKeys } from "../projections/group_summary";
import type { ReplicaView } from "../projections/replica_view";
import { prejudge, saveInOrder } from "./pipeline";
import type { CommandContext } from "./pipeline";
import { heldViews } from "./remove_member";

export { roleParent };

// Role transfers (M2.5, row 638): changeModerator and transferAdmin. Each is lattice-client's
// authorTreehouseRoleTransfer, an authority op (not a command) that hands the role to the recipient with a new
// delegation keeping the parent's ops. The parent is roleParent: the delegation of this key's current acquisition of
// the role, in the judge's canonical order. The holder check is the judge's materialized holder field;
// everything the app can decide is decided before any signature, then each frame is pre-judged and the frames are
// saved in order. changeModerator moves the one Group moderator (03) in every held Thread first and the Space
// last, skipping a replica the recipient already holds, so a retry after a crash signs only what is missing. It
// refuses `thread_not_available` while a Thread the Space references is not held with frames.

type Target = { view: ReplicaView; action: RoleTransferAction };

async function transfer(
  ctx: CommandContext,
  key: string,
  pubkey: string,
  targets: readonly Target[],
): Promise<Outcome<string[], RoleTransferRefusal>> {
  // Every replica is checked before the first signature.
  const parents = [];
  for (const { view, action } of targets) {
    const role = action === "transfer_admin" ? "admin" : "moderator";
    const ability = ctx.ability(view.replica, action) ?? roleTransferAbility(view, key, action);
    const parent = roleParent(view, key, role);
    if (!ability.allowed || parent === null) {
      if (!ability.allowed && ability.reason !== "not_holder" && ability.reason !== "no_capability") return refuse(ability.reason);
      return refuse("not_holder");
    }
    parents.push(parent);
  }
  if ((await ctx.custody.status()) !== "available") return refuse("identity_unavailable");
  const signer = { publicKey: base64ToBytes(key), sign: (bytes: Uint8Array) => ctx.custody.sign(bytes) };
  const candidates: { product: TreehouseProduct; frame: CarrierOpFrame }[] = [];
  try {
    for (const [i, { view, action }] of targets.entries()) {
      const { frame } = await authorTreehouseRoleTransfer({
        replica: view.replica,
        deps: frontier(view.ops),
        signer,
        parent: parents[i]!,
        recipient: pubkey,
        action,
      });
      candidates.push({ product: view.product, frame });
    }
  } catch {
    return refuse("identity_unavailable");
  }
  const verdict = prejudge(ctx, candidates);
  if (verdict !== null) return refuse(verdict);
  const failed = await saveInOrder(ctx, candidates.map((c) => c.frame));
  if (failed !== null) return refuse(failed);
  ctx.nudge();
  return ok(candidates.map((c) => c.frame.id));
}

/** The checks both transfers make on the recipient, before anything is signed. */
function recipientRefusal(ctx: CommandContext, space: ReplicaView, pubkey: string): RoleTransferRefusal | null {
  if (pubkey === ctx.myKey()) return "self";
  if (!groupMemberKeys(space).includes(pubkey)) return "not_a_member";
  return null;
}

export async function changeModerator(ctx: CommandContext, space: string, pubkey: string): Promise<Outcome<{ transfers: string[] }, RoleTransferRefusal>> {
  const key = ctx.myKey();
  if (key === null) return refuse("identity_unavailable");
  const views = heldViews(ctx, space);
  if (views.space === null) return refuse("no_space");
  const early = recipientRefusal(ctx, views.space, pubkey);
  if (early !== null) return refuse(early);
  // Review round 1: a Thread the Space references but this phone does not hold with frames would keep the old
  // moderator, so the one Group moderator (03) can't be moved until it arrives.
  if (views.missing.length > 0) return refuse("thread_not_available");
  const all = [...views.threads, views.space];
  const targets = all.filter((view) => view.state.moderator !== pubkey).map((view): Target => ({ view, action: "change_moderator" }));
  if (targets.length === 0) return refuse("already_holds_role");
  const done = await transfer(ctx, key, pubkey, targets);
  return done.ok ? ok({ transfers: done.value }) : done;
}

export async function transferAdmin(ctx: CommandContext, space: string, pubkey: string): Promise<Outcome<{ id: string }, RoleTransferRefusal>> {
  const key = ctx.myKey();
  if (key === null) return refuse("identity_unavailable");
  const views = heldViews(ctx, space);
  if (views.space === null) return refuse("no_space");
  const early = recipientRefusal(ctx, views.space, pubkey);
  if (early !== null) return refuse(early);
  if (views.space.state.admin === pubkey) return refuse("already_holds_role");
  const done = await transfer(ctx, key, pubkey, [{ view: views.space, action: "transfer_admin" }]);
  return done.ok ? ok({ id: done.value[0]! }) : done;
}
