import {
  authorTreehouseAdmitAndGrant,
  authorTreehouseIssueInvitation,
  base64ToBytes,
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  decodeTreehouseAcceptance,
  encodeTreehouseAcceptance,
  liveTreehouseDelegations,
  materialize,
  memberCapability,
  observeTreehouse,
  reviewTreehouseInvitation,
  signTreehouseAcceptance,
  TREEHOUSE_LITE_THREAD_CAP,
  treehouseCommandDecoders,
  treehouseDelegationStates,
  treehouseSpaceSchema,
  treehouseThreadSchema,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, CarrierOpSigner, TreehouseOfferThread, TreehouseProduct } from "@treetopdevs/lattice-client";
import { ceremonyRefusal, ok, quarantineReason, refuse } from "../outcomes";
import type { CeremonyRefusal, Outcome } from "../outcomes";
import { endedRefusal } from "../projections/replica_view";
import { holderRefusal } from "./pipeline";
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
  /** The invitation's scoped Threads that have not ended (row 805): the ones an admission can still grant in. */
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

/**
 * The live full member grants `audience` holds in a Thread. For a readmission (`epoch`, from the invitation's
 * review) only the ones carrying it belong to that invitation: a grant held from before the removal never counts.
 */
function memberGrants(frames: readonly CarrierOpFrame[], replica: string, audience: string, epoch?: number) {
  return liveTreehouseDelegations("Treehouse.Thread", frames, replica).filter(
    (d) => d.audience === audience && MEMBER_OPS.every((op) => d.ops.includes(op)) && (epoch === undefined || d.expires_epoch === epoch),
  );
}

/** Row 805: a held Thread its root has ended takes no grant. */
function threadEnded(replica: string, frames: readonly CarrierOpFrame[]): boolean {
  return endedRefusal(replica, "Treehouse.Thread", frames) !== null;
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

/** The Space's ops and the judge's verdicts over them, so callers only ever pick honored ops. */
function judgedSpace(frames: readonly CarrierOpFrame[]) {
  const ops = carrierOpsToSemanticOps([...frames], {}, treehouseCommandDecoders(SPACE));
  const { quarantineReasons } = observeTreehouse(SPACE, ops);
  return ops.filter((op) => !quarantineReasons.has(op.id));
}

/** The usable (honored, unrevoked, current-scope) invitation reviews for `recipient`, in held order. */
function invitationsFor(space: { replica: string; frames: readonly CarrierOpFrame[] }, recipient: string) {
  return judgedSpace(space.frames)
    .filter((op) => op.kind === "command" && op.command === "issue_invitation" && op.commandArgs?.[0] === recipient)
    .map((op) => reviewTreehouseInvitation({ replica: space.replica, frames: space.frames, invitationId: op.id, recipient }))
    .flatMap((review) => (review.ok ? [review] : []));
}

type UsableInvitation = ReturnType<typeof invitationsFor>[number];

/**
 * The one invitation both the issue (reuse) and the admission facts name for a recipient: the admitted one,
 * else the latest in held order. A caller that saved an invitation id passes it, so a second invitation that
 * syncs in later (another admin device) never changes which one a saved ceremony is waiting on.
 */
function chooseInvitation(reviews: readonly UsableInvitation[], saved?: string): UsableInvitation | undefined {
  if (saved !== undefined) return reviews.find((r) => r.invitationId === saved);
  return reviews.find((r) => r.admitted) ?? reviews[reviews.length - 1];
}

/** A held frame is on the relay once acknowledged, or when it was pulled (never in this phone's outbox). */
function onRelay(ctx: CommandContext, replica: string, id: string): boolean {
  const profile = ctx.store.profile(replica);
  return profile !== undefined && (profile.acked.includes(id) || !profile.outbox.includes(id));
}

const schemaOf = (product: TreehouseProduct) => (product === SPACE ? treehouseSpaceSchema : treehouseThreadSchema);

/**
 * An admission's step 3, on the frames held now: a grant's own frame stays honored under a later removal, revoke or
 * beacon, so `judgeNow` sees none of them. Refuses when the invitation no longer passes its review, the recipient was
 * removed since it, or a grant about to be saved is revoked or lapsed. A held grant this admission relies on counts too:
 * a dead one refuses a first admission unless another is live, and a readmission always, as authoring would.
 */
function admissionNow(
  ctx: CommandContext,
  review: UsableInvitation,
  grants: readonly { replica: string; frame: CarrierOpFrame; delegation: { id: string } }[],
): CeremonyRefusal | null {
  const { invitationId, recipient, readmissionEpoch } = review;
  const space = spaceOf(ctx)!;
  const now = reviewTreehouseInvitation({ replica: space.replica, frames: space.frames, invitationId, recipient });
  if (!now.ok) return ceremonyRefusal(now.reason);
  // A removal the invitation had not seen: it no longer admits them.
  if (now.removalUnseen) return "member_removed";
  for (const replica of review.threads) {
    const held = ctx.store.profile(replica)?.frames ?? [];
    if (threadEnded(replica, held)) continue;
    const fresh = grants.filter((g) => g.replica === replica);
    const own = new Set(fresh.map((g) => g.delegation.id));
    const states = treehouseDelegationStates("Treehouse.Thread", [...held, ...fresh.map((g) => g.frame)], replica).filter(
      ({ delegation: d }) =>
        d.audience === recipient &&
        MEMBER_OPS.every((op) => d.ops.includes(op)) &&
        (readmissionEpoch === undefined || d.expires_epoch === readmissionEpoch),
    );
    const covered = readmissionEpoch === undefined && states.some((s) => s.refusal === null);
    const refusal = states.find((s) => s.refusal !== null && (own.has(s.delegation.id) || !covered))?.refusal;
    if (refusal) return refusal === "lease_expired" ? "grant_expired" : "grant_revoked";
  }
  return null;
}

/**
 * The pipeline's step 3 for enrollment frames: judge each candidate against the frames held now, not the ones
 * read before custody signed, so a frame merged while signing (an admin transfer, a revoke) counts. Every
 * candidate is judged before any is saved.
 */
function judgeNow(ctx: CommandContext, candidates: readonly { product: TreehouseProduct; frame: CarrierOpFrame }[]): CeremonyRefusal | null {
  // Row 805: every step judged here is a Group action, even one whose only frames are Thread grants.
  const space = spaceOf(ctx);
  const groupEnded = space === null ? null : endedRefusal(space.replica, SPACE, space.frames);
  if (groupEnded !== null) return groupEnded;
  for (const { product, frame } of candidates) {
    const held = ctx.store.profile(frame.replica)?.frames ?? [];
    const ended = endedRefusal(frame.replica, product, held);
    if (ended !== null) return ended;
    const ops = carrierOpsToSemanticOps([...held, ...candidates.filter((c) => c.frame.replica === frame.replica).map((c) => c.frame)], {}, treehouseCommandDecoders(product));
    const verdict = materialize(schemaOf(product), ops).quarantineReasons.get(frame.id);
    if (verdict !== undefined) return ceremonyRefusal(quarantineReason(verdict));
  }
  return null;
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
 * second one. `routed` lists the replicas this phone has routes for; every scoped Thread needs one. Refuses
 * `already_admitted` when the one it would reuse is spent (row 670).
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
  // Row 805: before the reuse below, so an ended Group hands no invitation out.
  const ended = endedRefusal(space.replica, SPACE, space.frames);
  if (ended !== null) return refuse(ended);
  if (!routed.includes(space.replica)) return refuse("routes_not_configured");
  // Row 638: a former admin is refused before the reuse below, so it is never told an invitation was reused.
  if (holderRefusal(ctx, space.replica, "issue_invitation") !== null) return refuse("not_holder");
  if (memberCapability(space.frames, ctx.myKey()!, space.replica, { product: SPACE, command: "issue_invitation" }) === null)
    return refuse("no_capability");
  const threads = threadFrames(ctx);
  const existing = chooseInvitation(invitationsFor(space, recipient));
  // A spent invitation (the held Space counts an honored admit of it, and they are still a member) is never
  // handed out as a new one (row 670); a removed member's no longer passes its review, so a fresh one is issued.
  if (existing?.admitted) return refuse("already_admitted");
  if (existing) {
    if (existing.threads.length > TREEHOUSE_LITE_THREAD_CAP || existing.threads.some((replica) => !routed.includes(replica)))
      return refuse("thread_scope_exceeds_routes");
    // As authoring would: a scoped Thread whose frames are not held cannot say whether it is archived.
    if (existing.threads.some((replica) => (threads[replica]?.length ?? 0) === 0)) return refuse("thread_not_available");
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
  const judged = judgeNow(ctx, [{ product: SPACE, frame: authored.frame }]);
  if (judged) return refuse(judged);
  const failed = await save(ctx, [authored.frame]);
  if (failed) return refuse(failed);
  ctx.nudge();
  return ok({ invitationId: authored.frame.id, threads: authored.threads, reused: false });
}

/**
 * Admin: admit the acceptance's recipient and grant one exact-audience post grant per scoped Thread. Retry-safe:
 * lattice-client skips the parts already held, so a resumed admit authors only what is missing. A bounded
 * Thread's (`#authority:`) root key is never on this phone (O-11), so lattice-client chains the recipient's grant
 * there from this key's own live, unleased delegation covering the member ops (rows 641 and 758). A key that holds
 * none, for a recipient that still needs a grant, is refused `thread_key_unavailable` before anything is signed.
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
  const ended = endedRefusal(space.replica, SPACE, space.frames);
  if (ended !== null) return refuse(ended);
  if (holderRefusal(ctx, space.replica, "admit_member") !== null) return refuse("not_holder");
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
  const me = ctx.myKey()!;
  // Row 805: an ended Thread takes no grant, so whether this key could give one there does not matter.
  const isEnded = (replica: string) => threadEnded(replica, ctx.store.profile(replica)?.frames ?? []);
  for (const replica of review.threads.filter((r) => r.includes("#authority:") && !isEnded(r))) {
    const held = threads[replica] ?? [];
    if (held.length === 0) return refuse("thread_not_available");
    if (memberGrants(held, replica, acceptance.recipient, review.readmissionEpoch).length > 0) continue;
    // A leased grant cannot be the parent of the unleased member grant (lattice-client skips it too, row 757).
    if (memberGrants(held, replica, me).some((d) => d.expires_epoch === undefined)) continue;
    return refuse("thread_key_unavailable");
  }
  let authored: Awaited<ReturnType<typeof authorTreehouseAdmitAndGrant>>;
  try {
    authored = await authorTreehouseAdmitAndGrant({ signer, replica: space.replica, frames: space.frames, threadFrames: threads, acceptance, isEnded });
  } catch (error) {
    return refuse(ceremonyRefusal(error));
  }
  // Row 805: a grant for a Thread that ended while that grant was being signed is discarded here: never stored,
  // never sent. The check and the save run on the frames held now.
  const grants = authored.grants.filter((g) => !isEnded(g.replica));
  const frames = [...(authored.admit ? [authored.admit] : []), ...grants.map((g) => g.frame)];
  if (frames.length === 0) return ok({ admit: null, grants: [] });
  const judged = judgeNow(ctx, [
    ...(authored.admit ? [{ product: SPACE as TreehouseProduct, frame: authored.admit }] : []),
    ...grants.map((g) => ({ product: "Treehouse.Thread" as TreehouseProduct, frame: g.frame })),
  ]) ?? admissionNow(ctx, review, grants);
  if (judged) return refuse(judged);
  const failed = await save(ctx, frames);
  if (failed) return refuse(failed);
  ctx.nudge();
  return ok({ admit: authored.admit?.id ?? null, grants: grants.map((g) => g.frame.id) });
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
      // Row 805: an ended Thread takes no post from anyone, so joining does not wait for one there.
      if (threadEnded(replica, frames)) return true;
      // A readmitted key may still hold an older post grant: it waits for this invitation's own.
      return review.readmissionEpoch !== undefined
        ? memberGrants(frames, replica, key, review.readmissionEpoch).length > 0
        : memberCapability(frames, key, replica, { product: "Treehouse.Thread", command: "post" }) !== null;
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
  // Row 805: asked again after each wait on custody; the caller shows and stores what this returns.
  const endedNow = () => {
    const held = spaceOf(ctx)!;
    return endedRefusal(held.replica, SPACE, held.frames);
  };
  const before = endedNow();
  if (before !== null) return refuse(before);
  const signer = await signerOf(ctx);
  if (signer === null) return refuse("identity_unavailable");
  const space = spaceOf(ctx)!;
  const ready = endedNow();
  if (ready !== null) return refuse(ready);
  try {
    const acceptance = await signTreehouseAcceptance({ replica: space.replica, frames: space.frames, invitationId, signer });
    const after = endedNow();
    return after === null ? ok(encodeTreehouseAcceptance(acceptance)) : refuse(after);
  } catch (error) {
    return refuse(ceremonyRefusal(error));
  }
}

/**
 * Admin: why the invitation a saved ceremony names can no longer admit `recipient` in the held Space (revoked,
 * stale_scope, ...), or null while it can, or while no Space is held to say.
 */
export function invitationProblem(ctx: CommandContext, recipient: string, invitationId: string): CeremonyRefusal | null {
  const space = spaceOf(ctx);
  if (space === null) return null;
  const review = reviewTreehouseInvitation({ replica: space.replica, frames: space.frames, invitationId, recipient });
  return review.ok ? null : ceremonyRefusal(review.reason);
}

/**
 * Admin: the held facts about `recipient`'s invitation and admission, or null when no usable invitation is held.
 * `invitationId` is the one a saved ceremony names; without it the same choice as issueInvitation's reuse.
 * Only honored ops count: an admit_member the judge quarantines (a stranger's) is never the admission.
 */
export function admissionFacts(ctx: CommandContext, recipient: string, invitationId?: string): AdmissionFacts | null {
  const space = spaceOf(ctx);
  if (space === null) return null;
  const chosen = chooseInvitation(invitationsFor(space, recipient), invitationId);
  if (!chosen) return null;
  const admit = judgedSpace(space.frames).find(
    (op) => op.kind === "command" && op.command === "admit_member" && op.commandArgs?.[0] === chosen.invitationId && op.commandArgs[1] === recipient,
  );
  const grants: { replica: string; id: string }[] = [];
  const scoped = chosen.threads.filter((replica) => !threadEnded(replica, ctx.store.profile(replica)?.frames ?? []));
  for (const replica of scoped) {
    const frames = ctx.store.profile(replica)?.frames ?? [];
    const grant = memberGrants(frames, replica, recipient, chosen.readmissionEpoch)[0];
    const frame = grant ? frames.find((f) => carrierDelegationsFromFrames([f]).some((d) => d.id === grant.id)) : undefined;
    if (frame) grants.push({ replica, id: frame.id });
  }
  return {
    invitationId: chosen.invitationId,
    threads: scoped,
    invitationOnRelay: onRelay(ctx, space.replica, chosen.invitationId),
    admitId: admit?.id ?? null,
    grantIds: grants.map((g) => g.id),
    admissionOnRelay:
      admit !== undefined &&
      onRelay(ctx, space.replica, admit.id) &&
      grants.length === scoped.length &&
      grants.every((g) => onRelay(ctx, g.replica, g.id)),
  };
}
