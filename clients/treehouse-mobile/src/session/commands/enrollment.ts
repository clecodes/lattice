import {
  authorTreehouseAdmitAndGrant,
  authorTreehouseIssueInvitation,
  base64ToBytes,
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  decodeTreehouseAcceptance,
  encodeTreehouseAcceptance,
  liveTreehouseDelegations,
  memberCapability,
  observeTreehouse,
  reviewTreehouseInvitation,
  signTreehouseAcceptance,
  TREEHOUSE_LITE_THREAD_CAP,
  treehouseCommandDecoders,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, CarrierOpSigner, TreehouseOfferThread } from "@treetopdevs/lattice-client";
import { ceremonyRefusal, ok, refuse } from "../outcomes";
import type { CeremonyRefusal, Outcome } from "../outcomes";
import type { CommandContext } from "./pipeline";

// Enrollment commands (M2.2): the session's half of the invitation ceremony. Each one checks ability, authors
// with lattice-client's helpers (which run their own pre-judge), saves every frame with appendAuthored and
// then nudges the link, as the command pipeline does. The rules are the Tauri shell's
// (clients/treehouse-tauri-shell/src/treehouse_workflow.ts issueInvitation, admitAndGrant, acceptInvitation);
// nothing here re-implements a codec, a review or a grant choice. Every thrown reason maps into the closed
// CeremonyRefusal union. This file holds no LocalStore: ceremony steps are saved by the saga.

const MEMBER_OPS = ["post", "author_edit", "author_tombstone"] as const;

export interface IssuedInvitation {
  invitationId: string;
  threads: TreehouseOfferThread[];
  /** True when an honored, unrevoked invitation with a current scope was reused (nothing was signed). */
  reused: boolean;
}

export interface InvitationReview {
  invitationId: string;
  threads: string[];
  admitted: boolean;
  /** Admitted, and this key holds an honored post grant in every scoped Thread it holds frames for. */
  canPostEverywhere: boolean;
}

/** What the held frames say about one recipient's admission (admin side; found again on resume). */
export interface AdmissionFacts {
  invitationId: string;
  threads: string[];
  invitationOnRelay: boolean;
  admitId: string | null;
  grantIds: string[];
  /** The admit and one grant per scoped Thread are held and the relay has acknowledged all of them. */
  admissionOnRelay: boolean;
}

const SPACE = "Treehouse.Space";

function spaceOf(ctx: CommandContext): { replica: string; frames: readonly CarrierOpFrame[] } | null {
  const held = ctx.store.replicas().find((r) => r.product === SPACE);
  const frames = held ? ctx.store.profile(held.replica)?.frames : undefined;
  return held && frames && frames.length > 0 ? { replica: held.replica, frames } : null;
}

function threadFrames(ctx: CommandContext): Record<string, CarrierOpFrame[]> {
  return Object.fromEntries(
    ctx.store
      .replicas()
      .filter((r) => r.product === "Treehouse.Thread")
      .map((r) => [r.replica, [...(ctx.store.profile(r.replica)?.frames ?? [])]]),
  );
}

function archived(frames: readonly CarrierOpFrame[] | undefined): boolean {
  if (!frames || frames.length === 0) return false;
  const view = observeTreehouse("Treehouse.Thread", carrierOpsToSemanticOps([...frames], {}, treehouseCommandDecoders("Treehouse.Thread")));
  return (view.state as { archived?: boolean }).archived === true;
}

async function signerOf(ctx: CommandContext): Promise<CarrierOpSigner | null> {
  const key = ctx.myKey();
  if (key === null || (await ctx.custody.status()) !== "available") return null;
  return { publicKey: base64ToBytes(key), sign: (bytes) => ctx.custody.sign(bytes) };
}

/** The honored issue_invitation ops naming `recipient`, as reviews (honored, unrevoked, current scope first). */
function invitationsFor(space: { replica: string; frames: readonly CarrierOpFrame[] }, recipient: string) {
  return carrierOpsToSemanticOps([...space.frames], {}, treehouseCommandDecoders(SPACE))
    .filter((op) => op.kind === "command" && op.command === "issue_invitation" && op.commandArgs?.[0] === recipient)
    .map((op) => reviewTreehouseInvitation({ replica: space.replica, frames: space.frames, invitationId: op.id, recipient }));
}

async function save(ctx: CommandContext, frames: readonly CarrierOpFrame[]): Promise<CeremonyRefusal | null> {
  try {
    for (const frame of frames) await ctx.store.appendAuthored(frame.replica, frame);
    return null;
  } catch {
    return "storage_failed";
  }
}

/**
 * Admin: an invitation for `recipient` over the full honored Thread scope. An honored, unrevoked invitation
 * for the same recipient whose scope is current is reused (Tauri :1074), so a resumed ceremony never mints a
 * second one. `routed` lists the replicas this phone has routes for; every scoped Thread needs one.
 */
export async function issueInvitation(
  ctx: CommandContext,
  recipient: string,
  routed: readonly string[],
): Promise<Outcome<IssuedInvitation, CeremonyRefusal>> {
  const signer = await signerOf(ctx);
  if (signer === null) return refuse("identity_unavailable");
  const space = spaceOf(ctx);
  if (space === null) return refuse("no_capability");
  if (!routed.includes(space.replica)) return refuse("routes_not_configured");
  if (memberCapability(space.frames, ctx.myKey()!, space.replica, { product: SPACE, command: "issue_invitation" }) === null)
    return refuse("no_capability");
  const threads = threadFrames(ctx);
  const existing = invitationsFor(space, recipient).find((review) => review.ok);
  if (existing && existing.ok) {
    if (existing.threads.length > TREEHOUSE_LITE_THREAD_CAP || existing.threads.some((replica) => !routed.includes(replica)))
      return refuse("thread_scope_exceeds_routes");
    return ok({
      invitationId: existing.invitationId,
      threads: existing.threads.map((replica) => ({ replica, archived: archived(threads[replica]) })),
      reused: true,
    });
  }
  let authored: Awaited<ReturnType<typeof authorTreehouseIssueInvitation>>;
  try {
    authored = await authorTreehouseIssueInvitation({
      signer,
      replica: space.replica,
      frames: space.frames,
      threadFrames: threads,
      routes: routed.map((replica) => ({ replica })),
      recipient,
    });
  } catch (error) {
    return refuse(ceremonyRefusal(error));
  }
  const failed = await save(ctx, [authored.frame]);
  if (failed) return refuse(failed);
  ctx.nudge();
  return ok({ invitationId: authored.frame.id, threads: authored.threads, reused: false });
}

/**
 * Admin: admit the acceptance's recipient and grant one exact-audience post grant per scoped Thread. Retry-safe:
 * lattice-client skips the parts already held, so a resumed admit authors only what is missing. A bounded
 * Thread (`#authority:`) needs its own root key, which mobile custody does not hold (O-11): unless the
 * recipient's grant there is already complete, it refuses `thread_key_unavailable` (Tauri :1236).
 */
export async function admitAndGrant(
  ctx: CommandContext,
  acceptanceText: string,
): Promise<Outcome<{ admit: string | null; grants: string[] }, CeremonyRefusal>> {
  let acceptance;
  try {
    acceptance = decodeTreehouseAcceptance(acceptanceText);
  } catch (error) {
    return refuse(ceremonyRefusal(error));
  }
  const signer = await signerOf(ctx);
  if (signer === null) return refuse("identity_unavailable");
  const space = spaceOf(ctx);
  if (space === null) return refuse("no_capability");
  if (memberCapability(space.frames, ctx.myKey()!, space.replica, { product: SPACE, command: "admit_member" }) === null)
    return refuse("no_capability");
  const review = reviewTreehouseInvitation({
    replica: space.replica,
    frames: space.frames,
    invitationId: acceptance.invitationId,
    recipient: acceptance.recipient,
  });
  if (!review.ok) return refuse(ceremonyRefusal(review.reason));
  const threads = threadFrames(ctx);
  for (const replica of review.threads.filter((r) => r.includes("#authority:"))) {
    const complete = liveTreehouseDelegations("Treehouse.Thread", threads[replica] ?? [], replica).some(
      (d) => d.audience === acceptance.recipient && MEMBER_OPS.every((op) => d.ops.includes(op)),
    );
    if (!complete) return refuse("thread_key_unavailable");
  }
  let authored: Awaited<ReturnType<typeof authorTreehouseAdmitAndGrant>>;
  try {
    authored = await authorTreehouseAdmitAndGrant({ signer, replica: space.replica, frames: space.frames, threadFrames: threads, acceptance });
  } catch (error) {
    return refuse(ceremonyRefusal(error));
  }
  const frames = [...(authored.admit ? [authored.admit] : []), ...authored.grants.map((g) => g.frame)];
  if (frames.length === 0) return ok({ admit: null, grants: [] });
  const failed = await save(ctx, frames);
  if (failed) return refuse(failed);
  ctx.nudge();
  return ok({ admit: authored.admit?.id ?? null, grants: authored.grants.map((g) => g.frame.id) });
}

/** Joiner: review the invitation in the held Space frames (no signature). */
export function reviewInvitation(
  ctx: CommandContext,
  invitationId: string,
  offerThreads?: readonly string[],
): Outcome<InvitationReview, CeremonyRefusal> {
  const key = ctx.myKey();
  if (key === null) return refuse("identity_unavailable");
  const space = spaceOf(ctx);
  if (space === null) return refuse("invitation_not_found");
  const review = reviewTreehouseInvitation({
    replica: space.replica,
    frames: space.frames,
    invitationId,
    recipient: key,
    ...(offerThreads ? { offerThreads } : {}),
  });
  if (!review.ok) return refuse(ceremonyRefusal(review.reason));
  const canPostEverywhere =
    review.admitted &&
    review.threads.every((replica) => {
      const frames = ctx.store.profile(replica)?.frames ?? [];
      return memberCapability(frames, key, replica, { product: "Treehouse.Thread", command: "post" }) !== null;
    });
  return ok({ invitationId: review.invitationId, threads: review.threads, admitted: review.admitted, canPostEverywhere });
}

/** Joiner: review against the held Space, then sign the recipient-bound acceptance. Returns its text. */
export async function signAcceptance(
  ctx: CommandContext,
  invitationId: string,
  offerThreads: readonly string[],
): Promise<Outcome<string, CeremonyRefusal>> {
  const reviewed = reviewInvitation(ctx, invitationId, offerThreads);
  if (!reviewed.ok) return reviewed;
  const signer = await signerOf(ctx);
  if (signer === null) return refuse("identity_unavailable");
  const space = spaceOf(ctx)!;
  try {
    const acceptance = await signTreehouseAcceptance({ replica: space.replica, frames: space.frames, invitationId, signer });
    return ok(encodeTreehouseAcceptance(acceptance));
  } catch (error) {
    return refuse(ceremonyRefusal(error));
  }
}

/** Admin: the held facts about `recipient`'s invitation and admission, or null when no usable invitation is held. */
export function admissionFacts(ctx: CommandContext, recipient: string): AdmissionFacts | null {
  const space = spaceOf(ctx);
  if (space === null) return null;
  const reviews = invitationsFor(space, recipient).filter((r) => r.ok);
  // Prefer the admitted invitation, then the latest one in held order.
  const chosen = reviews.find((r) => r.ok && r.admitted) ?? reviews[reviews.length - 1];
  if (!chosen || !chosen.ok) return null;
  const spaceProfile = ctx.store.profile(space.replica)!;
  const acked = (replica: string, id: string) => ctx.store.profile(replica)?.acked.includes(id) === true;
  const admit = carrierOpsToSemanticOps([...space.frames], {}, treehouseCommandDecoders(SPACE)).find(
    (op) => op.kind === "command" && op.command === "admit_member" && op.commandArgs?.[0] === chosen.invitationId && op.commandArgs[1] === recipient,
  );
  const grants: { replica: string; id: string }[] = [];
  for (const replica of chosen.threads) {
    const frames = ctx.store.profile(replica)?.frames ?? [];
    const grant = liveTreehouseDelegations("Treehouse.Thread", frames, replica).find(
      (d) => d.audience === recipient && MEMBER_OPS.every((op) => d.ops.includes(op)),
    );
    const frame = grant ? frames.find((f) => carrierDelegationsFromFrames([f]).some((d) => d.id === grant.id)) : undefined;
    if (frame) grants.push({ replica, id: frame.id });
  }
  return {
    invitationId: chosen.invitationId,
    threads: chosen.threads,
    invitationOnRelay: spaceProfile.acked.includes(chosen.invitationId),
    admitId: admit?.id ?? null,
    grantIds: grants.map((g) => g.id),
    admissionOnRelay:
      admit !== undefined &&
      acked(space.replica, admit.id) &&
      grants.length === chosen.threads.length &&
      grants.every((g) => acked(g.replica, g.id)),
  };
}
