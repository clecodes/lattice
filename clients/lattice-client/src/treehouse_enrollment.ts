import { sha256 } from "@noble/hashes/sha2.js";
import {verifyEd25519} from "./signature";
import type { CarrierOpSigner } from "./codec";
import { canonicalBase64Bytes } from "./codec";
import { carrierDelegationsFromFrames, carrierOpsToSemanticOps } from "./carrier";
import type { CarrierDelegation, CarrierOpFrame } from "./carrier";
import type { Op } from "./op";
import { compareUtf8 } from "./op";
import { authorityRole } from "./schema";
import { authoritySecurity, materialize } from "./materialize";
import { delegationFrontierRefusal } from "./capability";
import { frontier } from "./sync";
import { authorTownshipDelegation } from "./township";
import {
  acceptTreehouseInvitation, authorTreehouseCommand, observeTreehouse, treehouseCommandDecoders, treehouseCommandRoles,
  treehouseInvitationAcceptanceBytes, treehouseSpaceSchema, treehouseThreadSchema,
} from "./treehouse";
import type { TreehouseProduct } from "./treehouse";

// Plan 181 slice 1b: pure invitation and join helpers over frames and artifacts. No storage, no network,
// no route handling (the shell validates routes) and no signing material in any artifact.

/** The lite shell configures the Space plus at most this many Threads (four routes in all). */
export const TREEHOUSE_LITE_THREAD_CAP = 3;
/** Upper bound on the pasted offer text, prefix included. */
export const TREEHOUSE_OFFER_MAX_CHARS = 16384;
/** Upper bound on the pasted join request and acceptance texts. */
export const TREEHOUSE_REQUEST_MAX_CHARS = 4096;

const MEMBER_OPS = ["post", "author_edit", "author_tombstone"] as const;
const PRODUCT_MARKER = "treehouse";
const MAX_OFFER_ROUTES = 16;
const MAX_OFFER_THREADS = 16;
const MAX_ROUTE_KEYS = 8;

export interface TreehouseJoinRequest { publicKey: string }
/** A route entry is an opaque record of text fields here. The shell owns its validation. */
export type TreehouseOfferRoute = Record<string, string>;
export interface TreehouseOfferThread { replica: string; archived: boolean }
export interface TreehouseOffer {
  space: string; invitationId: string; localRealm: string;
  routes: TreehouseOfferRoute[]; threads: TreehouseOfferThread[];
}
export interface TreehouseAcceptanceArtifact { replica: string; invitationId: string; recipient: string; acceptance: string }

export type TreehouseArtifactError =
  | "wrong_product" | "invalid_artifact_format" | "unsupported_artifact_version"
  | "invalid_artifact_payload" | "artifact_too_large" | "secret_field";

type ArtifactKind = "join_request" | "offer" | "acceptance";
const PREFIX: Record<ArtifactKind, string> = {
  join_request: "treehouse-join-request:v1:", offer: "treehouse-offer:v1:", acceptance: "treehouse-acceptance:v1:",
};
const MAX_CHARS: Record<ArtifactKind, number> = {
  join_request: TREEHOUSE_REQUEST_MAX_CHARS, offer: TREEHOUSE_OFFER_MAX_CHARS, acceptance: TREEHOUSE_REQUEST_MAX_CHARS,
};
const SECRET_KEY = /seed|secret|priv|passw|token|bearer|mnemonic|credential|signing|apikey|api_key/i;

// ---- Artifact codecs -------------------------------------------------------------------------------------

export function encodeTreehouseJoinRequest(request: TreehouseJoinRequest): string {
  return encodeArtifact("join_request", { publicKey: validPublicKey(request.publicKey) });
}

export function decodeTreehouseJoinRequest(text: string): TreehouseJoinRequest {
  const body = decodeArtifact("join_request", text, ["publicKey"]);
  return { publicKey: validPublicKey(body.publicKey) };
}

export function encodeTreehouseOffer(offer: TreehouseOffer): string {
  return encodeArtifact("offer", offerFields(offer));
}

export function decodeTreehouseOffer(text: string): TreehouseOffer {
  const body = decodeArtifact("offer", text, ["space", "invitationId", "localRealm", "routes", "threads"]);
  return offerFields(body as unknown as TreehouseOffer);
}

export function encodeTreehouseAcceptance(acceptance: TreehouseAcceptanceArtifact): string {
  return encodeArtifact("acceptance", acceptanceFields(acceptance));
}

export function decodeTreehouseAcceptance(text: string): TreehouseAcceptanceArtifact {
  const body = decodeArtifact("acceptance", text, ["replica", "invitationId", "recipient", "acceptance"]);
  return acceptanceFields(body as unknown as TreehouseAcceptanceArtifact);
}

function offerFields(offer: TreehouseOffer): TreehouseOffer {
  scanSecretKeys(offer);
  const record = plain(offer);
  const routes = record.routes, threads = record.threads;
  if (!Array.isArray(routes) || routes.length > MAX_OFFER_ROUTES || !Array.isArray(threads) || threads.length > MAX_OFFER_THREADS) throw artifactError("invalid_artifact_payload");
  const seen = new Set<string>();
  return {
    space: text(record.space), invitationId: text(record.invitationId), localRealm: text(record.localRealm),
    routes: routes.map((route) => {
      const entry = plain(route), keys = Object.keys(entry);
      if (keys.length === 0 || keys.length > MAX_ROUTE_KEYS) throw artifactError("invalid_artifact_payload");
      return Object.fromEntries(keys.map((key) => {
        if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(key)) throw artifactError("invalid_artifact_payload");
        return [key, text(entry[key])];
      }));
    }),
    threads: threads.map((thread) => {
      const entry = plain(thread);
      if (Object.keys(entry).length !== 2 || typeof entry.archived !== "boolean") throw artifactError("invalid_artifact_payload");
      const replica = text(entry.replica);
      if (seen.has(replica)) throw artifactError("invalid_artifact_payload");
      seen.add(replica);
      return { replica, archived: entry.archived };
    }),
  };
}

function acceptanceFields(acceptance: TreehouseAcceptanceArtifact): TreehouseAcceptanceArtifact {
  scanSecretKeys(acceptance);
  const record = plain(acceptance);
  if (canonicalBase64Bytes(record.recipient, 32) === null || canonicalBase64Bytes(record.acceptance, 64) === null) throw artifactError("invalid_artifact_payload");
  return { replica: text(record.replica), invitationId: text(record.invitationId),
    recipient: record.recipient as string, acceptance: record.acceptance as string };
}

function validPublicKey(value: unknown): string {
  if (canonicalBase64Bytes(value, 32) === null) throw artifactError("invalid_artifact_payload");
  return value as string;
}

function encodeArtifact(kind: ArtifactKind, fields: object): string {
  const payload = canonicalJson({ ...fields, kind, product: PRODUCT_MARKER, v: 1 });
  const out = `${PREFIX[kind]}${toBase64Url(new TextEncoder().encode(payload))}`;
  if (out.length > MAX_CHARS[kind]) throw artifactError("artifact_too_large");
  return out;
}

function decodeArtifact(kind: ArtifactKind, input: string, fields: string[]): Record<string, unknown> {
  if (typeof input !== "string") throw artifactError("invalid_artifact_format");
  const raw = input.trim();
  if (raw.length > MAX_CHARS[kind]) throw artifactError("artifact_too_large");
  const prefix = PREFIX[kind];
  if (!raw.startsWith(prefix)) {
    const family = /^([a-z][a-z-]*):v(\d+):/.exec(raw);
    if (family === null) throw artifactError("invalid_artifact_format");
    if (`${family[1]}:` !== prefix.slice(0, prefix.indexOf(":v") + 1)) throw artifactError("wrong_product");
    throw artifactError("unsupported_artifact_version");
  }
  const encoded = raw.slice(prefix.length);
  let parsed: unknown;
  try {
    if (!/^[A-Za-z0-9_-]*$/.test(encoded)) throw new Error("alphabet");
    const bytes = fromBase64Url(encoded);
    if (toBase64Url(bytes) !== encoded) throw new Error("non-canonical base64url");
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch { throw artifactError("invalid_artifact_payload"); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw artifactError("invalid_artifact_payload");
  const body = parsed as Record<string, unknown>;
  if (body.product !== PRODUCT_MARKER) throw artifactError("wrong_product");
  scanSecretKeys(body);
  const expected = [...fields, "kind", "product", "v"].sort();
  const keys = Object.keys(body).sort();
  if (keys.length !== expected.length || keys.some((key, i) => key !== expected[i]) || body.kind !== kind || body.v !== 1) throw artifactError("invalid_artifact_payload");
  if (raw !== `${prefix}${toBase64Url(new TextEncoder().encode(canonicalJson(body)))}`) throw artifactError("invalid_artifact_payload");
  const { kind: _kind, product: _product, v: _v, ...rest } = body;
  return rest;
}

function scanSecretKeys(value: unknown): void {
  if (Array.isArray(value)) { value.forEach(scanSecretKeys); return; }
  if (value === null || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) throw artifactError("secret_field");
    scanSecretKeys(item);
  }
}

function plain(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw artifactError("invalid_artifact_payload");
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw artifactError("invalid_artifact_payload");
  return value;
}

function artifactError(reason: TreehouseArtifactError): Error { return new Error(reason); }

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(encoded: string): Uint8Array {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

// ---- Frame helpers ---------------------------------------------------------------------------------------

const schemaOf = (product: TreehouseProduct) => product === "Treehouse.Space" ? treehouseSpaceSchema : treehouseThreadSchema;
const opsOf = (product: TreehouseProduct, frames: readonly CarrierOpFrame[]) => carrierOpsToSemanticOps([...frames], {}, treehouseCommandDecoders(product));
const verdicts = (product: TreehouseProduct, ops: Op[]) => materialize(schemaOf(product), ops).quarantineReasons;
const honoredOps = (ops: Op[], reasons: ReadonlyMap<string, string>) => ops.filter((op) => !reasons.has(op.id));
const pubkeyBase64 = (key: string | Uint8Array) => typeof key === "string" ? key : btoa(String.fromCharCode(...key));

/** Current Space membership, read from the materialized `members` set. */
function treehouseMembers(ops: Op[]): Set<string> {
  return new Set(materialize(treehouseSpaceSchema, ops).state.members as string[]);
}

/** Honored `create_thread` references, de-duplicated and sorted exactly like the BEAM invitation scope. */
function threadScope(ops: Op[], reasons: ReadonlyMap<string, string>): string[] {
  return [...new Set(honoredOps(ops, reasons).filter((op) => op.kind === "command" && op.command === "create_thread")
    .map((op) => op.commandArgs![0] as string))].sort(compareUtf8);
}

/**
 * The delegation naming `publicKey` as audience in `replica`'s frames, optionally one that carries `command`.
 * This generalizes the issuer-root lookup: a joiner's capability is an exact-audience grant, not the root.
 * `product` is required: only usable delegations qualify, so a quarantined, revoked or lapsed grant is never
 * offered. With `command`, the delegation must also grant that operation and every role the command needs, and
 * a grant a succession introduced is offered for a role-gated command only to the role's current holder, since
 * the judge refuses the command from anyone else. Without `command` no role is checked.
 */
export function memberCapability(
  frames: readonly CarrierOpFrame[], publicKey: string | Uint8Array, replica: string,
  options: { product: TreehouseProduct; command?: string },
): CarrierDelegation | null {
  return treehouseCapabilityLookup(options.product, frames, replica)(publicKey, options.command);
}

/** `memberCapability` over one authority pass, for a caller that asks about several keys or commands. */
export function treehouseCapabilityLookup(
  product: TreehouseProduct, frames: readonly CarrierOpFrame[], replica: string,
): (publicKey: string | Uint8Array, command?: string) => CarrierDelegation | null {
  const delegations = honoredDelegations(product, frames, replica);
  const schema = schemaOf(product);
  let held: Record<string, unknown> | undefined;
  return (publicKey, command) => {
    const audience = pubkeyBase64(publicKey);
    const roles = command === undefined ? [] : treehouseCommandRoles(product, command);
    const holds = (role: string) => {
      held ??= materialize(schema, opsOf(product, frames)).state;
      return Object.keys(schema.fields).some((field) => authorityRole(schema, field) === role && held![field] === audience);
    };
    return delegations.find(({ delegation, refusal, continued }) => refusal === null &&
      delegation.audience === audience && (command === undefined ||
        (delegation.ops.includes(command) && roles.every((role) => delegation.roles.includes(role)))) &&
      (!continued || roles.every(holds)))
      ?.delegation ?? null;
  };
}

/** Delegations an op authored at the current frontier of `replica` can cite: honored, unrevoked and unexpired. */
export function liveTreehouseDelegations(
  product: TreehouseProduct, frames: readonly CarrierOpFrame[], replica: string,
): CarrierDelegation[] {
  return honoredDelegations(product, frames, replica).filter(({ refusal }) => refusal === null).map(({ delegation }) => delegation);
}

/**
 * Every delegation the judge honors in `replica` (introduced by an honored frame, and validated or the grant of
 * an honored succession), each once, with the reason an op authored now could not cite it, or null when no
 * revoke or lapsed lease stops it; who holds a role is not considered. A delegation absent from this list was never honored (invalid, or introduced only by a quarantined frame). `liveTreehouseDelegations`
 * is the null-refusal subset.
 */
export function treehouseDelegationStates(
  product: TreehouseProduct, frames: readonly CarrierOpFrame[], replica: string,
): { delegation: CarrierDelegation; refusal: "revoked_capability" | "lease_expired" | null }[] {
  const seen = new Set<string>();
  return honoredDelegations(product, frames, replica).filter(({ delegation }) => {
    if (seen.has(delegation.id)) return false;
    seen.add(delegation.id);
    return true;
  }).map(({ delegation, refusal }) => ({ delegation, refusal }));
}

/**
 * Delegations the reducer's own authority projection honors, each introduced by an honored frame of
 * `replica`: the validated ones, and a succession candidate (a continuation grant or its child) once an honored
 * succession introduces its root, which is the judge's own rule taken at the frontier. Each carries the reason
 * an op authored now could not cite it (`revoked_capability` or `lease_expired`), or null, and whether it is a
 * succession grant (`continued`). A delegation-shaped term nested elsewhere in a frame body is not authority
 * evidence and never appears. A revoke or a lapsed lease leaves the delegation's own frame honored and
 * quarantines only later citing ops, so the quarantine map alone cannot exclude it.
 */
function honoredDelegations(
  product: TreehouseProduct, frames: readonly CarrierOpFrame[], replica: string,
): { delegation: CarrierDelegation; refusal: "revoked_capability" | "lease_expired" | null; continued: boolean }[] {
  const ops = opsOf(product, frames);
  const reasons = verdicts(product, ops);
  const security = authoritySecurity(schemaOf(product), ops, replica);
  return frames.filter((frame) => frame.replica === replica && !reasons.has(frame.id))
    .flatMap((frame) => carrierDelegationsFromFrames([frame]).filter((delegation) => {
      const record = security.delegations.get(delegation.id);
      if (delegation.replica !== replica || record?.delegation == null || !record.introductionOpIds.includes(frame.id)) return false;
      const validation = record.validation;
      return validation.valid || (validation.reason === "succession_candidate" && validation.successionRootId !== undefined &&
        (security.honoredSuccessionIntroductions.get(validation.successionRootId) ?? []).length > 0);
    }))
    .map((delegation) => ({ delegation, refusal: delegationFrontierRefusal(delegation.id, security),
      continued: security.delegations.get(delegation.id)!.validation.valid === false }));
}

// ---- Review ----------------------------------------------------------------------------------------------

export type TreehouseInvitationReview =
  | { ok: true; invitationId: string; recipient: string; threads: string[]; admitted: boolean;
      /** Set only for a readmission (see `readmission`): only a Thread grant with this `expires_epoch` belongs to it. */
      readmissionEpoch?: number;
      /** Admitted, but it has not seen every removal of the recipient: it may no longer author. */
      removalUnseen?: true }
  | { ok: false; reason: string };

/**
 * Review one invitation against retained Space frames. The scope returned is the signed scope, every honored
 * Thread (archived included). Pure: it signs and stores nothing.
 */
export function reviewTreehouseInvitation(input: {
  replica: string; frames: readonly CarrierOpFrame[]; invitationId: string; recipient: string; offerThreads?: readonly string[];
}): TreehouseInvitationReview {
  const refuse = (reason: string): TreehouseInvitationReview => ({ ok: false, reason });
  if (input.frames.some((frame) => frame.replica !== input.replica)) return refuse("wrong_replica");
  const ops = opsOf("Treehouse.Space", input.frames);
  const reasons = verdicts("Treehouse.Space", ops);
  const invitation = ops.find((op) => op.id === input.invitationId && op.kind === "command" && op.command === "issue_invitation");
  if (invitation === undefined) return refuse("invitation_not_found");
  if (reasons.has(invitation.id)) return refuse("invitation_not_honored");
  const [recipient, signed] = invitation.commandArgs as [string, string[]];
  if (recipient !== input.recipient) return refuse("wrong_recipient");
  const honored = honoredOps(ops, reasons);
  if (honored.some((op) => op.kind === "command" && op.command === "revoke_invitation" && op.commandArgs?.[0] === invitation.id)) return refuse("revoked");
  if (JSON.stringify(signed) !== JSON.stringify(threadScope(ops, reasons))) return refuse("stale_scope");
  if (input.offerThreads !== undefined && JSON.stringify([...input.offerThreads].sort(compareUtf8)) !== JSON.stringify(signed)) return refuse("offer_scope_mismatch");
  const admitted = honored.some((op) => op.kind === "command" && op.command === "admit_member" &&
    op.commandArgs?.[0] === invitation.id && op.commandArgs[1] === recipient);
  // Admission is read from current membership: a later honored removal is not undone by replaying this
  // invitation. Re-enrolling a removed member needs a fresh invitation.
  if (admitted && !treehouseMembers(ops).has(recipient)) return refuse("member_removed");
  // Nor by an unused one that has not seen it, whatever grants the recipient still holds: only one issued after
  // every removal admits them again.
  const standing = readmission(ops, honored, invitation, recipient);
  if (!admitted && standing.removalUnseen) return refuse("member_removed");
  return { ok: true, invitationId: invitation.id, recipient, threads: [...signed], admitted, ...standing };
}

/** Joiner side: review, then sign the recipient-bound acceptance. Nothing is persisted or sent. */
export async function signTreehouseAcceptance(input: {
  replica: string; frames: readonly CarrierOpFrame[]; invitationId: string; signer: CarrierOpSigner;
}): Promise<TreehouseAcceptanceArtifact> {
  const recipient = pubkeyBase64(input.signer.publicKey);
  const review = reviewTreehouseInvitation({ replica: input.replica, frames: input.frames, invitationId: input.invitationId, recipient });
  if (!review.ok) throw new Error(review.reason);
  const invitation = opsOf("Treehouse.Space", input.frames).find((op) => op.id === input.invitationId)!;
  return { replica: input.replica, invitationId: input.invitationId, recipient,
    acceptance: await acceptTreehouseInvitation(input.replica, invitation, input.signer) };
}

// ---- Founder authoring -----------------------------------------------------------------------------------

function requireFrames(frames: readonly CarrierOpFrame[] | undefined, replica: string): readonly CarrierOpFrame[] {
  if (frames === undefined || frames.length === 0 || frames.some((frame) => frame.replica !== replica)) throw new Error("thread_not_available");
  return frames;
}

function assertHonored(product: TreehouseProduct, frames: readonly CarrierOpFrame[], authored: CarrierOpFrame): void {
  const reason = verdicts(product, opsOf(product, [...frames, authored])).get(authored.id);
  if (reason !== undefined) throw new Error(reason);
}

/**
 * Founder side: one `issue_invitation` over the full honored Thread scope, archived Threads included.
 * Refuses `thread_scope_exceeds_routes` above the lite cap or when a Thread in scope has no supplied route.
 */
export async function authorTreehouseIssueInvitation(input: {
  signer: CarrierOpSigner; replica: string; frames: readonly CarrierOpFrame[];
  threadFrames: Readonly<Record<string, readonly CarrierOpFrame[]>>; routes: readonly { replica: string }[]; recipient: string;
}): Promise<{ frame: CarrierOpFrame; threads: TreehouseOfferThread[] }> {
  return authorScopedInvitation(input, input.routes.map((route) => route.replica), "thread_scope_exceeds_routes");
}

/** Offline founder issuance: held, verified profiles supply scope availability; no endpoints or routes are invented. */
export async function authorTreehouseOfflineInvitation(input: {
  signer: CarrierOpSigner; replica: string; frames: readonly CarrierOpFrame[];
  threadFrames: Readonly<Record<string, readonly CarrierOpFrame[]>>; heldReplicas: readonly string[]; recipient: string;
}): Promise<{ frame: CarrierOpFrame; threads: TreehouseOfferThread[] }> {
  return authorScopedInvitation(input, input.heldReplicas, "thread_scope_not_held");
}

async function authorScopedInvitation(input: {
  signer: CarrierOpSigner; replica: string; frames: readonly CarrierOpFrame[];
  threadFrames: Readonly<Record<string, readonly CarrierOpFrame[]>>; recipient: string;
}, available: readonly string[], unavailable: string): Promise<{ frame: CarrierOpFrame; threads: TreehouseOfferThread[] }> {
  if (canonicalBase64Bytes(input.recipient, 32) === null) throw new Error("invalid_recipient");
  if (input.frames.some((frame) => frame.replica !== input.replica)) throw new Error("wrong_replica");
  const ops = opsOf("Treehouse.Space", input.frames);
  const scope = threadScope(ops, verdicts("Treehouse.Space", ops));
  const held = new Set(available);
  if (scope.length > TREEHOUSE_LITE_THREAD_CAP || scope.some((replica) => !held.has(replica))) throw new Error(unavailable);
  const threads = scope.map((replica) => {
    const view = observeTreehouse("Treehouse.Thread", opsOf("Treehouse.Thread", requireFrames(input.threadFrames[replica], replica)));
    return { replica, archived: (view.state as { archived?: boolean }).archived === true };
  });
  const capability = memberCapability(input.frames, input.signer.publicKey, input.replica, { command: "issue_invitation", product: "Treehouse.Space" });
  if (capability === null) throw new Error("no_capability");
  const frame = await authorTreehouseCommand({ product: "Treehouse.Space", replica: input.replica, deps: frontier(ops), signer: input.signer,
    capId: capability.id, command: { command: "issue_invitation", recipient: input.recipient, threads: scope } });
  assertHonored("Treehouse.Space", input.frames, frame);
  return { frame, threads };
}

/**
 * How `invitation` stands to the removals of `recipient`. A removal counts only when it had an admission to remove
 * (one in its causal past). An invitation that saw one is a readmission, whatever arrives later.
 */
function readmission(ops: Op[], honored: Op[], invitation: Op, recipient: string): { readmissionEpoch?: number; removalUnseen?: true } {
  const byId = new Map(ops.map((op) => [op.id, op]));
  const pastOf = (op: Op) => {
    const past = new Set<string>(), pending = [...op.deps];
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (past.has(id)) continue;
      past.add(id);
      pending.push(...(byId.get(id)?.deps ?? []));
    }
    return past;
  };
  const naming = (command: string, at: number) =>
    honored.filter((op) => op.kind === "command" && op.command === command && op.commandArgs?.[at] === recipient);
  const admits = naming("admit_member", 1);
  const removals = naming("remove_member", 0).filter((removal) => {
    const past = pastOf(removal);
    return admits.some((admit) => past.has(admit.id));
  });
  const past = pastOf(invitation);
  const seen = removals.filter((removal) => past.has(removal.id)).length;
  return { ...(seen > 0 ? { readmissionEpoch: readmissionEpoch(invitation.id) } : {}),
    ...(seen < removals.length ? { removalUnseen: true as const } : {}) };
}

/**
 * The `expires_epoch` of every grant of a readmission: far past any beacon a product authors, and derived from the
 * invitation id, so the grant's id differs from the revoked one while a retry, here or on another admin's phone,
 * reproduces it and a later revoke of it holds against replaying the invitation.
 */
const readmissionEpoch = (invitationId: string): number =>
  Number.MAX_SAFE_INTEGER - sha256(new TextEncoder().encode(invitationId)).subarray(0, 6).reduce((n, byte) => n * 256 + byte, 0);

export interface TreehouseThreadGrant { replica: string; frame: CarrierOpFrame; delegation: CarrierDelegation }

/**
 * Founder side: the `admit_member` op plus one exact-audience Thread grant per Thread in the invitation scope,
 * each parented on the founder's own Thread delegation. Everything is authored or nothing is: all reviews and
 * lookups run before the first signature. Parts already present in the frames are skipped, so a retry after a
 * partial landing authors only what is missing (`admit` is null when the admission is already honored).
 * A readmission (the review carries `readmissionEpoch`) counts only a member grant with that epoch; older ones are ignored.
 * A Thread `isEnded` names gets no grant and needs none; it is asked again just before each grant is signed.
 */
export async function authorTreehouseAdmitAndGrant(input: {
  signer: CarrierOpSigner; replica: string; frames: readonly CarrierOpFrame[];
  threadFrames: Readonly<Record<string, readonly CarrierOpFrame[]>>; acceptance: TreehouseAcceptanceArtifact;
  /** Per-Thread authorized signers (for example child roots); defaults to the participant signer. */
  threadSigners?: Readonly<Record<string, CarrierOpSigner>>;
  /** True for a Thread its root has ended, on the frames held now (row 805). */
  isEnded?: (replica: string) => boolean;
}): Promise<{ admit: CarrierOpFrame | null; grants: TreehouseThreadGrant[] }> {
  const { acceptance } = input;
  if (acceptance.replica !== input.replica) throw new Error("wrong_replica");
  const review = reviewTreehouseInvitation({ replica: input.replica, frames: input.frames, invitationId: acceptance.invitationId, recipient: acceptance.recipient });
  if (!review.ok) throw new Error(review.reason);
  const ops = opsOf("Treehouse.Space", input.frames);
  const invitation = ops.find((op) => op.id === acceptance.invitationId)!;
  const signature = canonicalBase64Bytes(acceptance.acceptance, 64), key = canonicalBase64Bytes(acceptance.recipient, 32);
  let signed = false;
  try { signed = signature !== null && key !== null && verifyEd25519(signature, treehouseInvitationAcceptanceBytes(input.replica, invitation), key); } catch { signed = false; }
  if (!signed) throw new Error("invalid_acceptance");
  // Granting now would undo a removal the invitation never saw.
  if (review.removalUnseen) throw new Error("grant_revoked");

  const epoch = review.readmissionEpoch;
  const plans = review.threads.map((replica) => {
    if (input.isEnded?.(replica) === true) return null;
    const frames = requireFrames(input.threadFrames[replica], replica);
    const delegations = honoredDelegations("Treehouse.Thread", frames, replica);
    const full = (delegation: CarrierDelegation) => MEMBER_OPS.every((name) => delegation.ops.includes(name));
    const member = delegations.filter(({ delegation }) => delegation.audience === acceptance.recipient && full(delegation) &&
      (epoch === undefined || delegation.expires_epoch === epoch));
    const usable = member.some(({ refusal }) => refusal === null);
    // Re-authoring the same grant yields the same delegation id, which the revoke or lapsed lease still
    // applies to, so an unusable member grant is refused rather than replaced by one dead on arrival.
    // Two parents can give one readmission two grants; a revoke of either refuses it.
    if ((!usable || epoch !== undefined) && member.some(({ refusal }) => refusal === "revoked_capability")) throw new Error("grant_revoked");
    if (usable) return null;
    if (member.length > 0) throw new Error("grant_expired");
    // A beacon already above the readmission epoch would lapse the new grant at once.
    if (epoch !== undefined && authoritySecurity(treehouseThreadSchema, opsOf("Treehouse.Thread", frames), replica).validBeacons
      .some((beacon) => BigInt(beacon.epoch) > BigInt(epoch))) throw new Error("grant_expired");
    const signer = input.threadSigners?.[replica] ?? input.signer;
    // The judge refuses the member grant under a leased parent: it has no lease, or one past any lease a parent holds.
    const parent = delegations.find(({ delegation, refusal }) => refusal === null && delegation.expires_epoch === undefined &&
      delegation.audience === pubkeyBase64(signer.publicKey) && full(delegation))?.delegation;
    if (parent === undefined) throw new Error("no_capability");
    return { replica, frames, parent, signer };
  });
  const admitCap = review.admitted ? null : memberCapability(input.frames, input.signer.publicKey, input.replica, { command: "admit_member", product: "Treehouse.Space" });
  if (!review.admitted && admitCap === null) throw new Error("no_capability");

  let admit: CarrierOpFrame | null = null;
  if (admitCap !== null) {
    admit = await authorTreehouseCommand({ product: "Treehouse.Space", replica: input.replica, deps: frontier(ops), signer: input.signer, capId: admitCap.id,
      command: { command: "admit_member", invitationId: acceptance.invitationId, recipient: acceptance.recipient, level: "member", acceptance: acceptance.acceptance } });
    assertHonored("Treehouse.Space", input.frames, admit);
  }
  const grants: TreehouseThreadGrant[] = [];
  for (const plan of plans) {
    if (plan === null || input.isEnded?.(plan.replica) === true) continue;
    const frame = await authorTownshipDelegation({ replica: plan.replica, deps: frontier(opsOf("Treehouse.Thread", plan.frames)),
      audiencePubkey: acceptance.recipient, parentId: plan.parent.id, ops: [...MEMBER_OPS], roles: [], live: false, signer: plan.signer,
      ...(epoch === undefined ? {} : { expiresEpoch: epoch }) });
    assertHonored("Treehouse.Thread", plan.frames, frame);
    grants.push({ replica: plan.replica, frame, delegation: carrierDelegationsFromFrames([frame])[0]! });
  }
  return { admit, grants };
}

