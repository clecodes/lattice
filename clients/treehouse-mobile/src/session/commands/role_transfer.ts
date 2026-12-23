import { authorTreehouseRoleTransfer, base64ToBytes, frontier } from "@treetopdevs/lattice-client";
import type { CarrierDelegation, CarrierOpFrame, TreehouseProduct } from "@treetopdevs/lattice-client";
import { ok, refuse } from "../outcomes";
import type { Outcome, RoleTransferRefusal } from "../outcomes";
import { roleParent, roleTransferAbility } from "../projections/abilities";
import type { RoleTransferAction } from "../projections/abilities";
import { groupMemberKeys } from "../projections/group_summary";
import type { ReplicaView } from "../projections/replica_view";
import { heldReplicas, oneAtATime, prejudge, saveInOrder } from "./pipeline";
import type { CommandContext } from "./pipeline";
import { heldViews, SIGNING_ROUNDS } from "./remove_member";

export { roleParent };

// Role transfers (M2.5, row 638): changeModerator and transferAdmin. Each is lattice-client's
// authorTreehouseRoleTransfer, an authority op (not a command) that hands the role to the recipient with a new
// delegation keeping the parent's ops. The parent is roleParent: the delegation of this key's current acquisition of
// the role, in the judge's canonical order. The holder check is the judge's materialized holder field;
// everything the app can decide is decided before any signature, then each frame is pre-judged and the frames are
// saved in order. changeModerator moves the one Group moderator (03) in every held Thread first and the Space
// last, skipping a replica the recipient already holds, so a retry after a crash signs only what is missing. It
// refuses `thread_not_available` while a Thread the Space references is not held with frames. Every check runs
// again after signing (review round 2). Review round 3: a command runs only after every other member or pipeline
// command on a held replica has saved (`oneAtATime`), so two overlapping handovers can't both pre-judge against the
// same history; and the targets are planned again after the saves, so a Thread merged between them is moved too.

type Target = { view: ReplicaView; action: RoleTransferAction };

/** Each target's parent delegation, or the refusal; decided on held history, before anything is signed. */
function parentsOf(ctx: CommandContext, key: string, targets: readonly Target[]): Outcome<CarrierDelegation[], RoleTransferRefusal> {
  const parents: CarrierDelegation[] = [];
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
  return ok(parents);
}

/** What a set of targets would sign, as comparable text: each replica, action and parent. */
const targetKey = (targets: readonly Target[], parents: readonly CarrierDelegation[]) =>
  JSON.stringify(targets.map((t, i) => [t.view.replica, t.action, parents[i]!.id]));

/**
 * Signs and saves the targets `planOf` gives. Review round 2 (row 638): the recipient and replica checks are made
 * again on the frames held after signing, in the same synchronous stretch as the pre-judge, because the judge alone
 * would count a handover to a key removed meanwhile (an authority transfer does not need the recipient to be a
 * member) and would not notice a Thread added meanwhile. A refusal then stands with nothing saved; a changed target
 * set is signed again, up to SIGNING_ROUNDS, then `history_changed`. Review round 3: the saves await, so a Thread
 * can merge between them; the targets are planned once more on the frames held after the last save, and anything
 * left is signed and saved in another round. Success means no replica this phone holds is left with the role; once
 * part is saved, a refusal is `transfer_incomplete`.
 */
async function transfer(
  ctx: CommandContext,
  key: string,
  pubkey: string,
  planOf: () => Outcome<Target[], RoleTransferRefusal>,
): Promise<Outcome<string[], RoleTransferRefusal>> {
  let plan = planOf();
  if (!plan.ok) return plan;
  const saved: string[] = [];
  const unless = <R extends RoleTransferRefusal>(reason: R) => refuse(saved.length > 0 ? "transfer_incomplete" : reason);
  for (let round = 0; ; round++) {
    if (round >= SIGNING_ROUNDS) return unless("history_changed");
    const targets = plan.value;
    // Every replica is checked before the first signature.
    const parents = parentsOf(ctx, key, targets);
    if (!parents.ok) return unless(parents.reason);
    if ((await ctx.custody.status()) !== "available") return unless("identity_unavailable");
    const signer = { publicKey: base64ToBytes(key), sign: (bytes: Uint8Array) => ctx.custody.sign(bytes) };
    const candidates: { product: TreehouseProduct; frame: CarrierOpFrame }[] = [];
    try {
      for (const [i, { view, action }] of targets.entries()) {
        const { frame } = await authorTreehouseRoleTransfer({
          replica: view.replica,
          deps: frontier(view.ops),
          signer,
          parent: parents.value[i]!,
          recipient: pubkey,
          action,
        });
        candidates.push({ product: view.product, frame });
      }
    } catch {
      return unless("identity_unavailable");
    }
    const again = planOf();
    if (!again.ok) return unless(again.reason);
    const againParents = parentsOf(ctx, key, again.value);
    if (!againParents.ok) return unless(againParents.reason);
    if (targetKey(again.value, againParents.value) !== targetKey(targets, parents.value)) {
      plan = again;
      continue;
    }
    const verdict = prejudge(ctx, candidates);
    if (verdict !== null) return unless(verdict);
    const failed = await saveInOrder(ctx, candidates.map((c) => c.frame));
    if (failed !== null) return unless(failed);
    saved.push(...candidates.map((c) => c.frame.id));
    ctx.nudge();
    const after = planOf();
    if (!after.ok) return after.reason === "already_holds_role" ? ok(saved) : refuse("transfer_incomplete");
    plan = after;
  }
}

/** The checks both transfers make on the recipient, before anything is signed and again before saving. */
function recipientRefusal(ctx: CommandContext, space: ReplicaView, pubkey: string): RoleTransferRefusal | null {
  if (pubkey === ctx.myKey()) return "self";
  if (!groupMemberKeys(space).includes(pubkey)) return "not_a_member";
  return null;
}

/** changeModerator's targets on held history now: every held Thread first and the Space last, skipping one the recipient holds. */
function moderatorTargets(ctx: CommandContext, space: string, pubkey: string): Outcome<Target[], RoleTransferRefusal> {
  const views = heldViews(ctx, space);
  if (views.space === null) return refuse("no_space");
  // Row 805: a Group action, so an ended Space refuses it even when only Thread transfers are left.
  if (views.space.ended !== null) return refuse(views.space.ended);
  const early = recipientRefusal(ctx, views.space, pubkey);
  if (early !== null) return refuse(early);
  // Review round 1: a Thread the Space references but this phone does not hold with frames would keep the old
  // moderator, so the one Group moderator (03) can't be moved until it arrives.
  if (views.missing.length > 0) return refuse("thread_not_available");
  const targets = [...views.threads, views.space]
    // Row 805: an ended Thread takes no handover and keeps the moderator it had.
    .filter((view) => view.ended === null && view.state.moderator !== pubkey)
    .map((view): Target => ({ view, action: "change_moderator" }));
  return targets.length === 0 ? refuse("already_holds_role") : ok(targets);
}

/** transferAdmin's one target on held history now: the Space. */
function adminTargets(ctx: CommandContext, space: string, pubkey: string): Outcome<Target[], RoleTransferRefusal> {
  const views = heldViews(ctx, space);
  if (views.space === null) return refuse("no_space");
  if (views.space.ended !== null) return refuse(views.space.ended);
  const early = recipientRefusal(ctx, views.space, pubkey);
  if (early !== null) return refuse(early);
  if (views.space.state.admin === pubkey) return refuse("already_holds_role");
  return ok([{ view: views.space, action: "transfer_admin" }]);
}

export async function changeModerator(ctx: CommandContext, space: string, pubkey: string): Promise<Outcome<{ transfers: string[] }, RoleTransferRefusal>> {
  const key = ctx.myKey();
  if (key === null) return refuse("identity_unavailable");
  const done = await oneAtATime(ctx, heldReplicas(ctx), () => transfer(ctx, key, pubkey, () => moderatorTargets(ctx, space, pubkey)));
  return done.ok ? ok({ transfers: done.value }) : done;
}

export async function transferAdmin(ctx: CommandContext, space: string, pubkey: string): Promise<Outcome<{ id: string }, RoleTransferRefusal>> {
  const key = ctx.myKey();
  if (key === null) return refuse("identity_unavailable");
  const done = await oneAtATime(ctx, heldReplicas(ctx), () => transfer(ctx, key, pubkey, () => adminTargets(ctx, space, pubkey)));
  return done.ok ? ok({ id: done.value[0]! }) : done;
}
