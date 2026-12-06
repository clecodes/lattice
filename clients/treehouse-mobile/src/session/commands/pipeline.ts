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
import type { Outcome, QuarantineReason } from "../outcomes";
import type { KeyCustody, ReplicaStore } from "../ports";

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
}

export type PipelineRefusal = "identity_unavailable" | "no_capability" | "storage_failed" | QuarantineReason;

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

export function runCommand<R extends string>(
  ctx: CommandContext,
  step: PipelineStep<R>,
): Promise<Outcome<{ id: string }, R | PipelineRefusal>> {
  let byReplica = tails.get(ctx.store);
  if (!byReplica) tails.set(ctx.store, (byReplica = new Map()));
  const queue = byReplica;
  const run = (queue.get(step.replica) ?? Promise.resolve()).then(() => runOne(ctx, step));
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queue.set(step.replica, tail);
  void tail.then(() => {
    if (queue.get(step.replica) === tail) queue.delete(step.replica);
  });
  return run;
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
  const early = step.refuseEarly?.(frames) ?? null;
  if (early !== null) return refuse(early);
  const command = typeof step.command === "function" ? step.command(frames) : step.command;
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
