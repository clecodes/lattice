import {
  authorTreehouseCommand,
  base64ToBytes,
  carrierOpsToSemanticOps,
  frontier,
  materialize,
  memberCapability,
  treehouseCommandDecoders,
  treehouseSpaceSchema,
  treehouseThreadSchema,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, TreehouseCommand, TreehouseProduct } from "@treetopdevs/lattice-client";
import { ok, quarantineReason, refuse } from "../outcomes";
import type { EndedRefusal, Outcome, QuarantineReason } from "../outcomes";
import type { KeyCustody, ReplicaStore } from "../ports";
import type { Ability } from "../projections/abilities";
import { endedRefusal } from "../projections/replica_view";

// The one command pipeline (03): ability check, author, pre-judge, save, publish, nudge. Every step uses
// lattice-client: grant selection is `memberCapability`, deps are `frontier`, the pre-judge is
// `materialize` over the held log plus the candidate. Nothing is saved unless the judge would count it.

export interface CommandContext {
  custody: KeyCustody;
  store: ReplicaStore;
  /** This device's public key as read at open, or null. */
  myKey(): string | null;
  /** Ask the relay link to sync; never awaited by the caller, never throws. */
  nudge(): void;
  /**
   * Admit and grant in a bounded Thread whose root key this phone does not hold: true lets this key chain the new
   * member's grant from its own live delegation there when that covers the member ops (row 641, set only by the
   * demo's own-key composition). Default false: such a Thread refuses `thread_key_unavailable`, as before.
   */
  chainedThreadGrants?: boolean;
  /**
   * Row 638: the session's current Ability for `command` in `replica` (`models.abilities`), the same snapshot the
   * button used (03 step 1), or null when none is known. Only its holder arm gates signing: a key whose role moved
   * to someone else is refused `not_holder` before anything is signed.
   */
  ability(replica: string, command: string): Ability | null;
}

/** Row 638: `not_holder` when the session's Ability says this key no longer holds the role the command needs. */
export function holderRefusal(ctx: CommandContext, replica: string, command: string): "not_holder" | null {
  const ability = ctx.ability(replica, command);
  return ability !== null && !ability.allowed && ability.reason === "not_holder" ? "not_holder" : null;
}

export type PipelineRefusal = "identity_unavailable" | "no_capability" | "storage_failed" | EndedRefusal | QuarantineReason;

export interface PipelineStep<R extends string> {
  replica: string;
  product: TreehouseProduct;
  /** The command, or a function of the held frames (edit and tombstone targets come from the held lineage). */
  command: TreehouseCommand | ((frames: readonly CarrierOpFrame[]) => TreehouseCommand);
  /** App-level refusal decided on the held frames before anything is signed (e.g. archived). */
  refuseEarly?(frames: readonly CarrierOpFrame[]): R | null;
}

const schemaOf = (product: TreehouseProduct) => (product === "Treehouse.Space" ? treehouseSpaceSchema : treehouseThreadSchema);

// One command at a time per held replica (fourth review, Codex). The pre-judge reads the held frames and the
// save is a queued store write, so two overlapping commands on one thread (an edit and a delete of the same
// message) both read the frames from before either save, both passed, and the second was saved although the
// judge quarantines it. In turn, the second reads the first's saved frame: its deps name it and its pre-judge
// counts it. A pull merged between a pre-judge and its save is not covered by this; that frame is judged
// like any other held frame and shows as not counted.
const tails = new WeakMap<ReplicaStore, Map<string, Promise<void>>>();

/**
 * Runs `run` after every command queued on any of `replicas` in this store has settled, and queues it on all of
 * them. runCommand queues on its one replica; the member commands (row 638 review round 3) queue on every held
 * replica, since they plan over the Space and every held Thread and save to several of them.
 */
export function oneAtATime<T>(ctx: Pick<CommandContext, "store">, replicas: readonly string[], run: () => Promise<T>): Promise<T> {
  let byReplica = tails.get(ctx.store);
  if (!byReplica) tails.set(ctx.store, (byReplica = new Map()));
  const queue = byReplica;
  const keys = [...new Set(replicas)];
  const next = Promise.all(keys.map((replica) => queue.get(replica))).then(run);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  for (const replica of keys) queue.set(replica, tail);
  void tail.then(() => {
    for (const replica of keys) if (queue.get(replica) === tail) queue.delete(replica);
  });
  return next;
}

/** Every replica this store holds, for a command that plans over the whole Group. */
export const heldReplicas = (ctx: Pick<CommandContext, "store">): string[] => ctx.store.replicas().map((r) => r.replica);

export function runCommand<R extends string>(
  ctx: CommandContext,
  step: PipelineStep<R>,
): Promise<Outcome<{ id: string }, R | PipelineRefusal>> {
  return oneAtATime(ctx, [step.replica], () => runOne(ctx, step));
}

async function runOne<R extends string>(
  ctx: CommandContext,
  step: PipelineStep<R>,
): Promise<Outcome<{ id: string }, R | PipelineRefusal>> {
  // 1. Ability: a usable key, a held replica, an honored grant for this command.
  const key = ctx.myKey();
  if (key === null || (await ctx.custody.status()) !== "available") return refuse("identity_unavailable");
  const held = ctx.store.replicas().find((r) => r.replica === step.replica);
  const profile = ctx.store.profile(step.replica);
  if (!held || held.product !== step.product || !profile) return refuse("no_capability");
  const frames = profile.frames;
  // Row 805: refused before custody signs; asked again below of the frames held just before the save.
  const ended = endedRefusal(step.replica, step.product, frames);
  if (ended !== null) return refuse(ended);
  const early = step.refuseEarly?.(frames) ?? null;
  if (early !== null) return refuse(early);
  const command = typeof step.command === "function" ? step.command(frames) : step.command;
  // Only the holder arm of the Ability gates here (row 638); the archive rule stays the pre-judge's (03), so
  // Plan 178's denial order (target, author and tombstone checks before the archive) stands.
  const holder = holderRefusal(ctx, step.replica, command.command);
  if (holder !== null) return refuse(holder);
  const capability = memberCapability(frames, key, step.replica, { product: step.product, command: command.command });
  if (!capability) return refuse("no_capability");

  // 2. Author: deps are the held frontier, the signature comes from custody.
  const decoders = treehouseCommandDecoders(step.product);
  const ops = carrierOpsToSemanticOps([...frames], {}, decoders);
  let frame: CarrierOpFrame;
  try {
    frame = await authorTreehouseCommand({
      product: step.product,
      replica: step.replica,
      deps: frontier(ops),
      signer: { publicKey: base64ToBytes(key), sign: (bytes) => ctx.custody.sign(bytes) },
      capId: capability.id,
      command,
    });
  } catch {
    return refuse("identity_unavailable");
  }

  // 3. Pre-judge: refuse what the judge would quarantine, before it is saved. It judges the frames held now,
  // not the ones read before signing (closing review, Codex): a revoke merged while custody signed counts.
  const heldNow = ctx.store.profile(step.replica)?.frames ?? frames;
  const endedNow = endedRefusal(step.replica, step.product, heldNow);
  if (endedNow !== null) return refuse(endedNow);
  const candidate = carrierOpsToSemanticOps([...heldNow, frame], {}, decoders);
  const verdict = materialize(schemaOf(step.product), candidate).quarantineReasons.get(frame.id);
  if (verdict !== undefined) return refuse(quarantineReason(verdict));

  // 4. Save frame and outbox in one write. 5. Publish happens through the store's change event.
  try {
    await ctx.store.appendAuthored(step.replica, frame);
  } catch {
    return refuse("storage_failed");
  }

  // 6. Nudge the link; the outcome never waits for the relay.
  ctx.nudge();
  return ok({ id: frame.id });
}

/**
 * Row 638, for the multi-frame commands: the judge's verdict on each candidate against the frames held now plus the
 * earlier candidates of the same replica (as enrollment's judgeNow). The first quarantined candidate's reason, or null.
 */
export function prejudge(
  ctx: Pick<CommandContext, "store">,
  candidates: readonly { product: TreehouseProduct; frame: CarrierOpFrame }[],
): QuarantineReason | EndedRefusal | null {
  for (let i = 0; i < candidates.length; i++) {
    const { product, frame } = candidates[i]!;
    const held = ctx.store.profile(frame.replica)?.frames ?? [];
    const ended = endedRefusal(frame.replica, product, held);
    if (ended !== null) return ended;
    const earlier = candidates.slice(0, i + 1).filter((c) => c.frame.replica === frame.replica).map((c) => c.frame);
    const ops = carrierOpsToSemanticOps([...held, ...earlier], {}, treehouseCommandDecoders(product));
    const verdict = materialize(schemaOf(product), ops).quarantineReasons.get(frame.id);
    if (verdict !== undefined) return quarantineReason(verdict);
  }
  return null;
}

/** Row 638: save frames in the given order, each frame and its outbox entry in one write. */
export async function saveInOrder(ctx: Pick<CommandContext, "store">, frames: readonly CarrierOpFrame[]): Promise<"storage_failed" | null> {
  try {
    for (const frame of frames) await ctx.store.appendAuthored(frame.replica, frame);
    return null;
  } catch {
    return "storage_failed";
  }
}
