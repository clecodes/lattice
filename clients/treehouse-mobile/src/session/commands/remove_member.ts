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
import { heldReplicas, oneAtATime, prejudge, saveInOrder } from "./pipeline";
import type { CommandContext } from "./pipeline";

// removeMember (M2.5, row 638): the admin holder removes a member. Upstream has no single "remove" primitive, so
// this is lattice-client's grant revocation (authorTreehouseGrantRevocation) once per live delegation of the
// member, in held Threads first and the Space last, then the Space's remove_member command. Every refusal the app
// can decide is made before any signature. The order is what makes it retry-safe (03): a revocation the judge
// already counts is not live, so it is skipped, and remove_member is signed only while the member is still in the
// judged member set. Every candidate is pre-judged against the held frames plus the earlier candidates of its
// replica, and nothing is saved unless all of them would count. A revocation is honored only when this key issued
// the delegation or roots the replica (lattice-client authority.ts collectRevokes), so one this key cannot revoke
// is refused before signing. Every Thread the Space references must be held with frames (`thread_not_available`
// otherwise): a grant of the member's in a Thread this phone can't see would survive the removal. The plan is made
// again after signing on the frames held then, so a grant merged while custody signed is not left behind. Review
// round 3: it runs only after every other member or pipeline command on a held replica has saved (`oneAtATime`).

const SPACE: TreehouseProduct = "Treehouse.Space";
const THREAD: TreehouseProduct = "Treehouse.Thread";

/** The held views the member commands judge: the Space, every held Thread with frames, and the missing Threads. */
export interface HeldViews {
  space: ReplicaView | null;
  /** Held Threads with frames, in held order. */
  threads: ReplicaView[];
  /**
   * Threads the Space's honored create_thread list references that this phone does not hold with frames (not
   * adopted, or adopted and not yet pulled, which verify_held permits). A member command over the whole Group
   * refuses `thread_not_available` while any is missing (review round 1, row 638): it can't see their grants or
   * moderator there.
   */
  missing: string[];
}

/** The Thread replicas the Space references that are not among `threads` (held with frames). */
export function missingThreads(space: ReplicaView, threads: readonly ReplicaView[]): string[] {
  const listed = Array.isArray(space.state.threads) ? (space.state.threads as { replica?: unknown }[]) : [];
  const held = new Set(threads.filter((t) => t.frames.length > 0).map((t) => t.replica));
  return [...new Set(listed.map((t) => String(t.replica ?? "")))].filter((replica) => !held.has(replica));
}

/** Judged views of the held Space and every held Thread with frames (Threads in held order). */
export function heldViews(ctx: Pick<CommandContext, "store">, space: string): HeldViews {
  const viewOf = (replica: string, product: TreehouseProduct) => {
    const frames = ctx.store.profile(replica)?.frames ?? [];
    return frames.length > 0 ? viewReplica(replica, product, frames) : null;
  };
  const held = ctx.store.replicas();
  const spaceHeld = held.find((r) => r.replica === space && r.product === SPACE);
  const spaceView = spaceHeld ? viewOf(space, SPACE) : null;
  const threads = held.filter((r) => r.product === THREAD).flatMap((r) => viewOf(r.replica, THREAD) ?? []);
  return { space: spaceView, threads, missing: spaceView === null ? [] : missingThreads(spaceView, threads) };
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

/** The target checks removeMember makes on held history, before the caller's own Ability. */
export type RemovalTargetRefusal =
  | "self"
  | "not_a_member"
  | "is_root"
  | "holds_role"
  | "thread_not_available"
  | "grant_not_revocable"
  | "grant_has_dependents";

export interface RemovalPlan {
  /** Every live delegation of the member, Threads first and the Space last. */
  targets: { view: ReplicaView; delegation: CarrierDelegation }[];
  /** True while the member is in the judged member set (remove_member still to sign). */
  removing: boolean;
}

/**
 * The pure plan of a removal by `key` over judged views: the target checks, then what to sign. The command runs it
 * before signing and again after (a grant merged while custody signed changes it), and the Person screen runs it
 * through the Roster, so a Remove that would be refused is not offered.
 */
export function planRemoval(
  views: { space: ReplicaView; threads: readonly ReplicaView[]; missing: readonly string[] },
  key: string,
  pubkey: string,
): Outcome<RemovalPlan, RemovalTargetRefusal> {
  const spaceView = views.space;
  if (pubkey === key) return refuse("self");
  const member = groupMemberKeys(spaceView).includes(pubkey);
  const removedByMe = honoredCommands(spaceView, "remove_member").some((op) => op.commandArgs?.[0] === pubkey && authorOf(op) === key);
  if (!member && !removedByMe) return refuse("not_a_member");
  if (pubkey === spaceRoot(spaceView)) return refuse("is_root");
  // Row 805: nothing is written to an ended Thread, so its grants and moderator don't count here.
  const threads = views.threads.filter((t) => t.ended === null);
  if (spaceView.state.admin === pubkey || spaceView.state.moderator === pubkey || threads.some((t) => t.state.moderator === pubkey))
    return refuse("holds_role");
  if (views.missing.length > 0) return refuse("thread_not_available");
  const targets: RemovalPlan["targets"] = [];
  for (const view of [...threads, spaceView])
    for (const delegation of view.live.filter((d) => d.audience === pubkey)) targets.push({ view, delegation });
  for (const { view, delegation } of targets) {
    if (delegation.issuer !== key && rootOf(view) !== key) return refuse("grant_not_revocable");
    if (hasDependents(view, delegation, pubkey)) return refuse("grant_has_dependents");
  }
  const removing = Array.isArray(spaceView.state.members) && (spaceView.state.members as unknown[]).includes(pubkey);
  return ok({ targets, removing });
}

/** What a plan would sign, as comparable text: each target replica and delegation, then the removal and its grant. */
const planKey = (plan: RemovalPlan, capId: string | null) =>
  JSON.stringify([plan.targets.map((t) => [t.view.replica, t.delegation.id]), plan.removing, capId]);

/** How many signing rounds a member command makes while held history keeps changing, before it gives up. */
export const SIGNING_ROUNDS = 3;

async function signerOf(ctx: CommandContext, key: string): Promise<CarrierOpSigner | null> {
  if ((await ctx.custody.status()) !== "available") return null;
  return { publicKey: base64ToBytes(key), sign: (bytes) => ctx.custody.sign(bytes) };
}

export function removeMember(
  ctx: CommandContext,
  space: string,
  pubkey: string,
): Promise<Outcome<{ revocations: string[]; removal: string | null }, RemoveMemberRefusal>> {
  return oneAtATime(ctx, heldReplicas(ctx), () => removeOne(ctx, space, pubkey));
}

async function removeOne(
  ctx: CommandContext,
  space: string,
  pubkey: string,
): Promise<Outcome<{ revocations: string[]; removal: string | null }, RemoveMemberRefusal>> {
  const key = ctx.myKey();
  if (key === null) return refuse("identity_unavailable");
  const first = heldViews(ctx, space);
  if (first.space === null) return refuse("no_space");
  if (first.space.ended !== null) return refuse(first.space.ended);
  const checked = planRemoval({ ...first, space: first.space }, key, pubkey);
  if (!checked.ok) return checked;
  const ability = ctx.ability(space, "remove_member") ?? abilityOf(first.space, key, "remove_member");
  if (!ability.allowed) return refuse(ability.reason === "not_holder" ? "not_holder" : "no_capability");

  let views = { ...first, space: first.space };
  let plan = checked.value;
  const revocations: string[] = [];
  let removal: string | null = null;
  let saved = false;
  for (let round = 0; ; round++) {
    const spaceView = views.space;
    if (plan.targets.length === 0 && !plan.removing) return ok({ revocations, removal });
    const capability = memberCapability(spaceView.frames, key, space, { product: SPACE, command: "remove_member" });
    if (capability === null) return refuse(saved ? "removal_incomplete" : "no_capability");
    if (round >= SIGNING_ROUNDS) return refuse(saved ? "removal_incomplete" : "history_changed");
    const signed = await signPlan(ctx, key, space, pubkey, views, plan, capability.id);
    if (!signed.ok) return saved ? refuse("removal_incomplete") : signed;

    // Review round 1 (row 638): history merged while custody signed can add a grant of the member, or a grant of
    // another key descending from theirs. The plan is made again on the frames held now, in the same synchronous
    // stretch as the pre-judge; a refusal stands, and a changed plan is signed again (nothing saved meanwhile).
    const now = heldViews(ctx, space);
    if (now.space === null) return refuse("no_space");
    // Row 805: a Space ended while custody signed stops the whole removal, Thread revocations included.
    if (now.space.ended !== null) return refuse(saved ? "removal_incomplete" : now.space.ended);
    const replanned = planRemoval({ ...now, space: now.space }, key, pubkey);
    if (!replanned.ok) return saved ? refuse("removal_incomplete") : replanned;
    const nowCap = memberCapability(now.space.frames, key, space, { product: SPACE, command: "remove_member" });
    if (planKey(replanned.value, nowCap?.id ?? null) !== planKey(plan, capability.id)) {
      views = { ...now, space: now.space };
      plan = replanned.value;
      continue;
    }
    const candidates = signed.value;
    const verdict = prejudge(ctx, candidates);
    if (verdict !== null) return refuse(saved ? "removal_incomplete" : verdict);
    const failed = await saveInOrder(ctx, candidates.map((c) => c.frame));
    if (failed !== null) return refuse(saved ? "removal_incomplete" : failed);
    saved = true;
    ctx.nudge();
    const removed = plan.removing ? candidates[candidates.length - 1]!.frame.id : null;
    if (removed !== null) removal = removed;
    revocations.push(...candidates.filter((c) => c.frame.id !== removed).map((c) => c.frame.id));

    // Review round 2 (row 638): the saves await, so a grant of the member can merge between them. The plan is made
    // once more on the frames held after the last save (this key's own remove_member keeps the member plannable),
    // and anything it finds is signed and saved in another round, so success means no grant of theirs that this
    // phone holds is left live. A grant that arrives after the outcome is a later change, as any concurrent one.
    const after = heldViews(ctx, space);
    if (after.space === null) return refuse("removal_incomplete");
    const leftover = planRemoval({ ...after, space: after.space }, key, pubkey);
    if (!leftover.ok) return refuse("removal_incomplete");
    views = { ...after, space: after.space };
    plan = leftover.value;
  }
}

/** Signs a plan's revocations, Threads first and the Space last, then remove_member; nothing is saved. */
async function signPlan(
  ctx: CommandContext,
  key: string,
  space: string,
  member: string,
  views: { space: ReplicaView },
  plan: RemovalPlan,
  capId: string,
): Promise<Outcome<{ product: TreehouseProduct; frame: CarrierOpFrame }[], "identity_unavailable">> {
  const signer = await signerOf(ctx, key);
  if (signer === null) return refuse("identity_unavailable");
  const candidates: { product: TreehouseProduct; frame: CarrierOpFrame }[] = [];
  const depsOf = (view: ReplicaView) => {
    const earlier = candidates.filter((c) => c.frame.replica === view.replica).map((c) => c.frame.id);
    // Each new frame of a replica follows the one authored before it, so the held frontier plus the chain is causal.
    return earlier.length > 0 ? [earlier[earlier.length - 1]!] : frontier(view.ops);
  };
  try {
    for (const { view, delegation } of plan.targets) {
      const frame = await authorTreehouseGrantRevocation({ replica: view.replica, deps: depsOf(view), signer, delegationId: delegation.id });
      candidates.push({ product: view.product, frame });
    }
    if (plan.removing)
      candidates.push({
        product: SPACE,
        frame: await authorTreehouseCommand({
          product: SPACE,
          replica: space,
          deps: depsOf(views.space),
          signer,
          capId,
          command: { command: "remove_member", recipient: member },
        }),
      });
  } catch {
    return refuse("identity_unavailable");
  }
  return ok(candidates);
}
