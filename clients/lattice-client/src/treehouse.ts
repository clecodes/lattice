import {verifyEd25519} from "./signature";
import { authorCarrierDelegation, authorCarrierOp, verifyCarrierOp } from "./codec";
import type { CarrierOpSigner } from "./codec";
import { base64ToBytes, canonicalTerm, carrierDelegationsFromFrames, carrierOpsToSemanticOps, decodeCarrierOpFrame } from "./carrier";
import type { CarrierDelegation, CarrierOpFrame, CarrierTerm, CommandDecoder, CommandDecoderMap, DecodedTerm, Payload } from "./carrier";
import type { CommandEffect, Op } from "./op";
import { compareUtf8, normalizeDeps } from "./op";
import type { ReplicaSchema } from "./schema";
import { fieldEffects, gatedBy } from "./schema";
import type { CommandOpStatus, CommandOpStatusContext } from "./policy";
import { authorTownshipGenesis, authorTownshipRevocation, townshipCapTerm } from "./township";
import { materialize } from "./materialize";
import { canonicalOrder, depth, index } from "./dag";
import { frontier } from "./sync";
import { causalListEntries } from "./crdt/reducers";
import { continuationProfileBindingMatches } from "./authority";
import { catalogBootstrapFromDecodedTerm, catalogBootstrapToCarrierTerm, catalogReplacementClaimFromDecodedTerm, normalizeCatalogBootstrap,
  normalizeCatalogReplacementClaim, verifyCatalogReplacementPossession } from "./treehouse_catalog_codec";
import type { CatalogBootstrap } from "./treehouse_catalog_codec";
import { memberContinuityCertificateFromDecodedArguments, memberContinuityClaimFromDecodedTerm } from "./treehouse_member_continuity_codec";
import { memberContinuityCommandStatus } from "./treehouse_member_continuity";
import { threadTargets } from "./thread_context";

export type TreehouseProduct = "Treehouse.Space" | "Treehouse.Thread";

export type TreehouseCommand =
  | { command: "create_space"; name: string }
  | { command: "create_thread"; title: string; threadReplica?: string }
  | { command: "issue_invitation"; recipient: string; threads: string[] }
  | { command: "revoke_invitation"; invitationId: string }
  | { command: "admit_member"; invitationId: string; recipient: string; level: "member" | "moderator"; acceptance: string }
  | { command: "remove_member"; recipient: string }
  | { command: "catalog_bootstrap_v1"; record: CatalogBootstrap }
  | { command: "post"; text: string }
  | { command: "author_edit"; postId: string; targetId: string; text: string }
  | { command: "author_tombstone" | "moderator_tombstone"; postId: string; targetId: string }
  | { command: "archive_thread" };

export const treehouseSpaceSchema: ReplicaSchema = {
  name: "Treehouse.Space",
  fields: {
    name: { merge: "lww", default: "" }, members: { merge: "or_set" },
    threads: { merge: "or_set" }, invitations: { merge: "causal_list" },
    revoked_invitations: { merge: "or_set" }, membership_events: { merge: "causal_list" },
    admin_actions: { merge: "lww", gatedBy: "admin", default: null },
    moderator_actions: { merge: "lww", gatedBy: "moderator", default: null },
    admin: { authority: "admin" }, moderator: { authority: "moderator" },
  },
};

export const treehouseThreadSchema: ReplicaSchema = {
  name: "Treehouse.Thread",
  fields: {
    title: { merge: "lww", default: "" }, posts: { merge: "causal_list" },
    moderation: { merge: "lww", gatedBy: "moderator", default: null },
    archived: { merge: "lww", gatedBy: "moderator", default: false },
    moderator: { authority: "moderator" },
  },
};

export function treehouseCommandBody(product: TreehouseProduct, command: TreehouseCommand): CarrierTerm {
  let args: unknown[];
  switch (command.command) {
    case "catalog_bootstrap_v1": {
      const record = catalogBootstrapToCarrierTerm(command.record);
      if (product !== "Treehouse.Space" || record === null) throw new Error("invalid catalog bootstrap command");
      return ["tuple", [["atom", command.command], ["list", [record]]]];
    }
    case "create_space": args = [command.name]; break;
    case "create_thread": args = product === "Treehouse.Space" ? [command.threadReplica, command.title] : [command.title]; break;
    case "issue_invitation": args = [command.recipient, command.threads]; break;
    case "revoke_invitation": args = [command.invitationId]; break;
    case "admit_member": args = [command.invitationId, command.recipient, command.level, command.acceptance]; break;
    case "remove_member": args = [command.recipient]; break;
    case "post": args = [command.text]; break;
    case "author_edit": args = [command.postId, command.targetId, command.text]; break;
    case "author_tombstone": case "moderator_tombstone": args = [command.postId, command.targetId]; break;
    case "archive_thread": args = []; break;
  }
  // Authoring and decoding use exactly the same product command/argument table.
  if (!treehouseCommandDecoders(product).has(command.command)) throw new Error("unknown Treehouse command");
  return ["tuple", [["atom", command.command], ["list", args.map(term)]]];
}

export async function authorTreehouseCommand(input: {
  product: TreehouseProduct; replica: string; deps: string[]; signer: CarrierOpSigner;
  capId: string | null; command: TreehouseCommand;
}): Promise<CarrierOpFrame> {
  return authorCarrierOp({ replica: input.replica, deps: input.deps, signer: input.signer,
    kind: "command", cap: townshipCapTerm(input.capId), body: treehouseCommandBody(input.product, input.command) });
}

export type TreehouseInitialization = "uninitialized" | "incomplete" | "ready";

/** Product observation preserves signed post identity and counts original DAG nodes. */
export function observeTreehouse(product: TreehouseProduct, ops: Op[]) {
  const schema = product === "Treehouse.Space" ? treehouseSpaceSchema : treehouseThreadSchema;
  const projection = materialize(schema, ops);
  const byId = index(ops);
  const depthCache = new Map<string, number>();
  const live = [...byId.values()].filter((op) => !projection.quarantineReasons.has(op.id));
  const posts = product === "Treehouse.Thread" ? causalListEntries(live.flatMap((op) => fieldEffects(schema, op)).filter((op) => op.field === "posts"),
    (id) => depth(id, byId, depthCache)).map((entry) => {
      const original = byId.get(entry.opId)!;
      return { id: entry.id, author: original.authorPubkey ?? original.author, text: entry.value };
    }) : [];
  return { ...projection, operationCount: byId.size, posts };
}

export type TreehouseCatalogBootstrapsResult =
  | { ok: true; bootstraps: { id: string; record: CatalogBootstrap }[]; verifiedFrontier: string[] }
  | { ok: false; reason: "invalid_verified_history" };

/**
 * All honored bootstrap records in one authenticated complete Space snapshot.
 * Array order never selects an initial trust/fork winner. Authentic quarantined
 * frames remain in the verified frontier; callers own persistence and pinning.
 */
export async function treehouseCatalogBootstrapsFromFrames(input: {
  replica: string; frames: readonly unknown[];
}): Promise<TreehouseCatalogBootstrapsResult> {
  const invalid = { ok: false, reason: "invalid_verified_history" } as const;
  try {
    const snapshot = structuredClone(input);
    // Rows 336 and 769: a high uint64 quarantines only the op that holds it.
    const frames = snapshot.frames.map(decodeCarrierOpFrame);
    const ids = new Set(frames.map((frame) => frame.id));
    if (ids.size !== frames.length || frames.some((frame) => frame.replica !== snapshot.replica ||
      frame.deps.some((dep) => !ids.has(dep)))) return invalid;
    for (const frame of frames) {
      const checked = await verifyCarrierOp(frame, { verify: async (pub, bytes, sig) =>
        verifyEd25519(sig, bytes, base64ToBytes(pub)) });
      if (!checked.valid) return invalid;
    }
    const ops = carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Space"));
    const byId = index(ops), order = canonicalOrder(ops, byId);
    if (ops.length !== frames.length || order.length !== ops.length) return invalid;
    const projection = materialize(treehouseSpaceSchema, ops);
    const bootstraps: { id: string; record: CatalogBootstrap }[] = [];
    for (const id of order) {
      const op = byId.get(id)!;
      if (op.kind === "command" && op.command === "catalog_bootstrap_v1" && !projection.quarantineReasons.has(id)) {
        const record = normalizeCatalogBootstrap(op.commandArgs?.[0]);
        if (record === null) return invalid;
        bootstraps.push({ id, record });
      }
    }
    return { ok: true, bootstraps, verifiedFrontier: frontier(ops).sort(compareUtf8) };
  } catch { return invalid; }
}

function sameSingleDep(deps: readonly string[], id: string): boolean {
  const normalized = normalizeDeps(deps);
  return normalized.length === 1 && normalized[0] === id;
}

/**
 * A rival creation for the creation helpers: the frame's structure matches the BEAM pattern
 * `%Op{kind: :command, body: {:create_space, [_]}}` on this genesis. It is matched on the frame,
 * not on the decoded command, so a term the semantic decoder reads differently (another arity, a
 * binary command name, an unreadable cap) is classified as the BEAM classifies it.
 */
export function rivalSpaceCreation(frame: CarrierOpFrame, genesisId: string): boolean {
  // Exact term shapes only: a tag with an extra element is not a term the BEAM decodes.
  const body = frame.body as readonly unknown[];
  if (frame.kind !== "command" || body.length !== 2 || body[0] !== "tuple" || !Array.isArray(body[1]) || body[1].length !== 2) return false;
  const [head, args] = body[1] as [readonly unknown[], readonly unknown[]];
  return Array.isArray(head) && head.length === 2 && head[0] === "atom" && head[1] === "create_space" &&
    Array.isArray(args) && args.length === 2 && args[0] === "list" && Array.isArray(args[1]) && args[1].length === 1 &&
    sameSingleDep(frame.deps, genesisId);
}

/** Observe retained semantic history; decoding must have used the Space product. */
export function treehouseSpaceInitialization(ops: Op[]): TreehouseInitialization {
  const projection = materialize(treehouseSpaceSchema, ops);
  const honored = ops.filter((op) => !projection.quarantineReasons.has(op.id));
  const roots = new Set(honored.filter((op) => op.kind === "authority" && op.authority?.type === "genesis").map((op) => op.id));
  if (honored.some((op) => op.kind === "command" && op.command === "create_space" && normalizeDeps(op.deps).length === 1 && roots.has(normalizeDeps(op.deps)[0]!))) return "ready";
  return roots.size === 0 ? "uninitialized" : "incomplete";
}

/** Pure root-only preparation. Returned pending frames have not been persisted. */
export async function prepareTreehouseSpaceCreation(input: {
  replica: string; name: string; signer: CarrierOpSigner; retained?: CarrierOpFrame[];
}): Promise<{ replica: string; profile: "legacy_root_only"; status: TreehouseInitialization; pending: CarrierOpFrame[] }> {
  const genesis = await authorTownshipGenesis({ replica: input.replica, signer: input.signer,
    ops: ["create_space", "create_thread", "issue_invitation", "revoke_invitation", "admit_member", "remove_member"],
    roles: ["admin", "moderator"], policies: {} });
  const delegation = carrierDelegationsFromFrames([genesis])[0]!;
  const name = await authorTreehouseCommand({ product: "Treehouse.Space", replica: genesis.replica, deps: [genesis.id], signer: input.signer,
    capId: delegation.id, command: { command: "create_space", name: input.name } });
  const retained = input.retained ?? [];
  for (const frame of retained) {
    if (frame.replica !== genesis.replica) throw new Error("wrong_replica");
    const verified = await verifyCarrierOp(frame, { verify: async (pub, bytes, sig) => verifyEd25519(sig, bytes, base64ToBytes(pub)) });
    if (!verified.valid) throw new Error("invalid_retained_frame");
  }
  const ids = new Set(retained.map((frame) => frame.id));
  if (retained.some((frame) => frame.deps.some((id) => !ids.has(id)))) throw new Error("incomplete_retained_history");
  const ops = carrierOpsToSemanticOps(retained, {}, treehouseCommandDecoders("Treehouse.Space"));
  if (ops.some((op) => op.kind === "authority" && op.authority?.type === "genesis" && op.id !== genesis.id) ||
    retained.some((frame) => rivalSpaceCreation(frame, genesis.id) && frame.id !== name.id)) throw new Error("different_initialization");
  return { replica: genesis.replica, profile: "legacy_root_only", status: treehouseSpaceInitialization(ops), pending: [genesis, name].filter((frame) => !ids.has(frame.id)) };
}

/** One existing authority transfer, preserving the parent's command/lease bounds. */
export async function authorTreehouseRoleTransfer(input: {
  replica: string; deps: string[]; signer: CarrierOpSigner; parent: CarrierDelegation;
  recipient: string | Uint8Array; action: "transfer_admin" | "change_moderator";
}): Promise<{ frame: CarrierOpFrame; delegation: CarrierDelegation }> {
  const role = input.action === "transfer_admin" ? "admin" : "moderator";
  const delegation = await authorCarrierDelegation({ replica: input.replica, signer: input.signer, audiencePubkey: input.recipient,
    parentId: input.parent.id, ops: input.parent.ops, roles: [role],
    ...(input.parent.expires_epoch === undefined ? {} : { expiresEpoch: input.parent.expires_epoch }) });
  const frame = await authorCarrierOp({ replica: input.replica, deps: input.deps, signer: input.signer,
    kind: "authority", cap: ["nil"], body: ["tuple", [["atom", "transfer"], ["atom", role], ["delegation", delegation], ["int", 0]]] });
  return { frame, delegation };
}

/** Existing issuer-checked revocation, with no separate Treehouse grant primitive. */
export const authorTreehouseGrantRevocation = authorTownshipRevocation;

/** Existing witnessed role proof only; this does not create the R04/R14 bounded profile. */
export function authorTreehouseWitnessedSuccession(input: {
  replica: string; deps: string[]; signer: CarrierOpSigner; role: "admin" | "moderator";
  delegation: CarrierDelegation; certificate: CarrierTerm;
}): Promise<CarrierOpFrame> {
  return authorCarrierOp({ replica: input.replica, deps: input.deps, signer: input.signer, kind: "authority", cap: ["nil"],
    body: ["tuple", [["atom", "succeed"], ["atom", input.role], ["delegation", input.delegation], ["tuple", [["atom", "witnessed"], input.certificate]]]] });
}

// A code-unit scan, not a lookbehind RegExp: iOS 15 JavaScriptCore cannot parse lookbehind,
// and this module ships in the shared client bundle.
function wellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xdc00 && unit <= 0xdfff) return false;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    }
  }
  return true;
}

function term(value: unknown): CarrierTerm {
  if (typeof value === "string") {
    // TextEncoder would sign U+FFFD in place of a lone surrogate; BEAM refuses invalid UTF-8.
    if (!wellFormedUtf16(value)) throw new Error("Treehouse text must be well-formed UTF-16");
    return ["bin", bytesBase64(new TextEncoder().encode(value))];
  }
  if (Array.isArray(value)) return ["list", value.map(term)];
  throw new Error("Treehouse arguments must be text or a text list");
}

function value(term: DecodedTerm): unknown {
  if (term !== null && typeof term === "object" && term.type === "bin") {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(term.bytes);
  }
  if (term !== null && typeof term === "object" && term.type === "list") return term.values.map(value);
  throw new Error("malformed Treehouse argument");
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Treehouse argument must be text");
  return value;
}

function texts(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("Thread scope must be a text list");
  return value.map(text);
}

function reference(value: unknown): string {
  if (text(value) === "") throw new Error("Thread reference is empty");
  return value as string;
}

function recipient(value: unknown): string {
  if (canonicalBytes(value, 32) === null) throw new Error("recipient is not a canonical public key");
  return value as string;
}

function effect(field: string, mutation: CommandEffect["mutation"], value: unknown): CommandEffect {
  return { field, mutation, value };
}

function decoder(arity: number, command: string, effects: (args: unknown[]) => CommandEffect[]): CommandDecoder {
  return { arity, decode: (raw): Payload => {
    const args = raw.map(value);
    const complete = effects(args);
    const first = complete[0] ?? effect("__authority", "write", null);
    return { ...first, command, effects: complete, commandArgs: args };
  } };
}

// The fields each command's decoder writes. A decoder's effect fields never depend on its arguments, so a
// command's required roles follow from these and the schema's `gatedBy`; a test pins this table to the
// decoders' real effects.
const TREEHOUSE_COMMAND_FIELDS: Record<TreehouseProduct, Record<string, readonly string[]>> = {
  "Treehouse.Thread": {
    create_thread: ["title", "moderation"], post: ["posts"], author_edit: ["posts"], author_tombstone: ["posts"],
    moderator_tombstone: ["posts", "moderation"], archive_thread: ["archived"],
  },
  "Treehouse.Space": {
    catalog_bootstrap_v1: ["admin_actions"], attest_member_key_v1: ["admin_actions"], replace_catalog_v1: ["admin_actions"],
    create_space: ["name", "admin_actions"],
    create_thread: ["threads", "admin_actions"], issue_invitation: ["invitations", "admin_actions"],
    revoke_invitation: ["revoked_invitations", "admin_actions"], admit_member: ["members", "membership_events", "admin_actions"],
    remove_member: ["members", "membership_events", "admin_actions"],
  },
};

/** The fields `command` writes, or null for a command the product does not have. */
export function treehouseCommandFields(product: TreehouseProduct, command: string): readonly string[] | null {
  return Object.hasOwn(TREEHOUSE_COMMAND_FIELDS[product], command) ? TREEHOUSE_COMMAND_FIELDS[product][command]! : null;
}

/** The authority roles a capability must carry to author `command`, from the schema's `gatedBy`. */
export function treehouseCommandRoles(product: TreehouseProduct, command: string): string[] {
  const schema = product === "Treehouse.Space" ? treehouseSpaceSchema : treehouseThreadSchema;
  const fields = treehouseCommandFields(product, command);
  if (fields === null) throw new Error("unknown_command");
  return [...new Set(fields.map((field) => gatedBy(schema, field)).filter((role): role is string => role !== null))];
}

/** Explicit injection keeps Treehouse command names independent of Township. */
export function treehouseCommandDecoders(product: TreehouseProduct): CommandDecoderMap {
  if (product === "Treehouse.Thread") return Object.assign(new Map<string, CommandDecoder>([
    ["create_thread", decoder(1, "create_thread", ([title]) => [effect("title", "write", text(title)), effect("moderation", "write", "create_thread")])],
    ["post", decoder(1, "post", ([body]) => [effect("posts", "append", text(body))])],
    ["author_edit", decoder(3, "author_edit", ([post, target, body]) => { text(target); return [effect("posts", "edit", { target: text(post), value: text(body) })]; })],
    ["author_tombstone", decoder(2, "author_tombstone", ([post, target]) => { text(target); return [effect("posts", "delete", text(post))]; })],
    ["moderator_tombstone", decoder(2, "moderator_tombstone", ([post, target]) => { text(target); return [effect("posts", "delete", text(post)), effect("moderation", "write", post)]; })],
    ["archive_thread", decoder(0, "archive_thread", () => [effect("archived", "write", true)])],
  ]), { product });
  if (product !== "Treehouse.Space") throw new Error("unknown Treehouse product");
  const admin = (command: string) => effect("admin_actions", "write", command);
  return Object.assign(new Map<string, CommandDecoder>([
    ["catalog_bootstrap_v1", { arity: 1, decode: (raw): Payload => {
      const marker = admin("catalog_bootstrap_v1");
      return { ...marker, command: "catalog_bootstrap_v1", effects: [marker], commandArgs: [catalogBootstrapFromDecodedTerm(raw[0]!)] };
    } }],
    ["attest_member_key_v1", { arity: 3, decode: (raw): Payload => {
      const certificate = memberContinuityCertificateFromDecodedArguments(raw);
      const marker = admin("attest_member_key_v1");
      return { ...marker, command: "attest_member_key_v1", effects: [marker],
        commandArgs: certificate === null ? [memberContinuityClaimFromDecodedTerm(raw[0]), null, null] :
          [certificate.claim, certificate.possession, certificate.vouches] };
    } }],
    // Never throws: a malformed claim or possession is `application_invalid_catalog`, not `malformed_command`.
    // Row 336: every argument of every command in this map may carry an opaque_high_integer term;
    // value() and each codec reader refuse it like any other wrongly typed value.
    ["replace_catalog_v1", { arity: 3, decode: (raw): Payload => {
      const marker = admin("replace_catalog_v1");
      const possession = (term: DecodedTerm | undefined) =>
        term !== null && typeof term === "object" && term.type === "bin" && term.bytes instanceof Uint8Array ? bytesBase64(term.bytes) : null;
      return { ...marker, command: "replace_catalog_v1", effects: [marker],
        commandArgs: [catalogReplacementClaimFromDecodedTerm(raw[0]), possession(raw[1]), possession(raw[2])] };
    } }],
    ["create_space", decoder(1, "create_space", ([name]) => [effect("name", "write", text(name)), admin("create_space")])],
    ["create_thread", decoder(2, "create_thread", ([replica, title]) => [effect("threads", "add", { replica: reference(replica), title: text(title) }), admin("create_thread")])],
    ["issue_invitation", decoder(2, "issue_invitation", ([recipient, threads]) => [effect("invitations", "append", { recipient: text(recipient), threads: texts(threads) }), admin("issue_invitation")])],
    ["revoke_invitation", decoder(1, "revoke_invitation", ([id]) => [effect("revoked_invitations", "add", text(id)), admin("revoke_invitation")])],
    ["admit_member", decoder(4, "admit_member", ([invitation, recipient, level, acceptance]) => {
      [invitation, recipient, level, acceptance].forEach(text);
      return [effect("members", "add", recipient), effect("membership_events", "append", { action: "admit", invitation, level, recipient }), admin("admit_member")];
    })],
    ["remove_member", decoder(1, "remove_member", ([member]) => [effect("members", "remove", recipient(member)), effect("membership_events", "append", { action: "remove", recipient: member }), admin("remove_member")])],
  ]), { product });
}

export function treehouseInvitationAcceptanceBytes(replica: string, invitation: Op): Uint8Array {
  if (invitation.command !== "issue_invitation" || invitation.commandArgs?.length !== 2) throw new Error("not an invitation");
  return canonicalTerm(["treehouse-invitation-acceptance-v1", replica, invitation.id, ...invitation.commandArgs]);
}

export async function acceptTreehouseInvitation(replica: string, invitation: Op, signer: CarrierOpSigner): Promise<string> {
  return bytesBase64(await signer.sign(treehouseInvitationAcceptanceBytes(replica, invitation)));
}

const honored = (context: CommandOpStatusContext, op: Op) => context.verdicts.get(op.id) === "honored";
const refused = (reason: string): CommandOpStatus => ({ ok: false, reason });
const allowed: CommandOpStatus = { ok: true };

export function treehouseCommandOpStatus(schema: ReplicaSchema, op: Op, visible: ReadonlySet<string>, context: CommandOpStatusContext): CommandOpStatus {
  if (op.kind !== "command") return allowed;
  return schema.name === "Treehouse.Thread" ? threadStatus(op, visible, context) : spaceStatus(op, visible, context);
}

// A rule here that reads another op must add it to thread_context.ts: the judge's context holds only
// the ops listed there.
function archiveStatus(context: CommandOpStatusContext): CommandOpStatus {
  return [...context.visibleOps.values()].some((op) => op.kind === "command" && op.command === "archive_thread" && honored(context, op))
    ? refused("application_archived_thread") : allowed;
}

function threadStatus(op: Op, visible: ReadonlySet<string>, context: CommandOpStatusContext): CommandOpStatus {
  if (op.command === "post") return archiveStatus(context);
  if (!["author_edit", "author_tombstone", "moderator_tombstone"].includes(op.command ?? "")) return allowed;
  const [post, target] = op.commandArgs as [string, string];
  const targets = context.lineageVisible === undefined
    ? threadTargets(post, target, (id) => context.visibleOps.get(id)) : new Set([post, target]);
  if (context.lineageVisible === false || [...targets].some((id) => !visible.has(id))) return refused("application_target_not_visible");
  if ([...targets].some((id) => context.verdicts.get(id) !== "honored")) return refused("application_target_quarantined");
  const original = context.visibleOps.get(post)!;
  if (original.replica !== op.replica || original.kind !== "command" || original.command !== "post" ||
      [...targets].some((id) => { const prior = context.visibleOps.get(id)!; return id !== post && (prior.replica !== op.replica || prior.kind !== "command" || prior.command !== "author_edit" || prior.commandArgs?.[0] !== post); })) return refused("application_wrong_target");
  if (op.command !== "moderator_tombstone" && (original.authorPubkey ?? original.author) !== (op.authorPubkey ?? op.author)) return refused("application_wrong_author");
  if ([...context.visibleOps.values()].some((prior) => prior.kind === "command" && ["author_tombstone", "moderator_tombstone"].includes(prior.command ?? "") && prior.commandArgs?.[0] === post && honored(context, prior))) return refused("application_already_tombstoned");
  return op.command === "moderator_tombstone" ? allowed : archiveStatus(context);
}

function canonicalBytes(value: unknown, size: number): Uint8Array | null {
  try {
    if (typeof value !== "string") return null;
    const bytes = base64ToBytes(value);
    return bytes.length === size && bytesBase64(bytes) === value ? bytes : null;
  } catch { return null; }
}

function bytesBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  const encode = (globalThis as unknown as { btoa?: (input: string) => string }).btoa;
  if (encode === undefined) throw new Error("base64 encoding unavailable");
  return encode(String.fromCharCode(...bytes));
}

// As for `threadStatus`: a rule here that reads another op must add it to space_context.ts.
function spaceStatus(op: Op, visible: ReadonlySet<string>, context: CommandOpStatusContext): CommandOpStatus {
  if (op.command === "attest_member_key_v1") return memberContinuityCommandStatus(op, visible, context);
  if (op.command === "catalog_bootstrap_v1") {
    const record = normalizeCatalogBootstrap(op.commandArgs?.[0]);
    return record !== null && record.space === op.replica && record.spaceRoot === op.authorPubkey &&
      continuationProfileBindingMatches(record.space, [...context.visibleOps.values()], record.spaceRoot, record.profileGenesis, record.profileId)
      ? allowed : refused("application_invalid_catalog");
  }
  if (op.command === "replace_catalog_v1") return replacementStatus(op, visible, context);
  const threadScope = [...new Set([...context.visibleOps.values()].filter((prior) => prior.kind === "command" && prior.command === "create_thread" && honored(context, prior)).map((prior) => prior.commandArgs![0] as string))].sort(compareUtf8);
  const sameScope = (scope: unknown) => JSON.stringify(scope) === JSON.stringify(threadScope);
  if (op.command === "issue_invitation") {
    return canonicalBytes(op.commandArgs?.[0], 32) !== null && sameScope(op.commandArgs?.[1]) ? allowed : refused("application_invalid_invitation");
  }
  if (op.command !== "admit_member" && op.command !== "revoke_invitation") return allowed;
  const [id, recipient, level, signature] = op.commandArgs as [string, string, string, string];
  if (!visible.has(id)) return refused("application_target_not_visible");
  if (context.verdicts.get(id) !== "honored") return refused("application_target_quarantined");
  const invite = context.visibleOps.get(id)!;
  if (invite.replica !== op.replica || invite.kind !== "command" || invite.command !== "issue_invitation") return refused("application_wrong_target");
  if (op.command === "revoke_invitation") return allowed;
  if (invite.commandArgs?.[0] !== recipient || !["member", "moderator"].includes(level) || !sameScope(invite.commandArgs[1]) ||
      [...context.visibleOps.values()].some((prior) => prior.kind === "command" && prior.command === "revoke_invitation" && prior.commandArgs?.[0] === id && honored(context, prior))) return refused("application_invalid_invitation");
  const pub = canonicalBytes(recipient, 32); const sig = canonicalBytes(signature, 64);
  try {
    return pub !== null && sig !== null && verifyEd25519(sig, treehouseInvitationAcceptanceBytes(op.replica!, invite), pub) ? allowed : refused("application_invalid_invitation");
  } catch { return refused("application_invalid_invitation"); }
}

// Stage A only (plan 316 §3), mirroring BEAM `Treehouse.Space.command_op_status/3`. Profile,
// lease, epoch and the binding graph are the resolver's stage B; this never calls the resolver.
function replacementStatus(op: Op, visible: ReadonlySet<string>, context: CommandOpStatusContext): CommandOpStatus {
  const [rawClaim, catalogPossession, servicePossession] = op.commandArgs ?? [];
  const claim = normalizeCatalogReplacementClaim(rawClaim);
  if (claim === null || claim.space !== op.replica) return refused("application_invalid_catalog");
  const bootstrap = context.visibleOps.get(claim.bootstrap);
  if (!visible.has(claim.bootstrap) || context.verdicts.get(claim.bootstrap) !== "honored" || bootstrap === undefined ||
      bootstrap.replica !== op.replica || bootstrap.kind !== "command" || bootstrap.command !== "catalog_bootstrap_v1") return refused("application_invalid_catalog");
  const deps = [...new Set(op.deps)].sort(compareUtf8);
  if (claim.author !== (op.authorPubkey ?? op.author) || claim.cap !== op.cap ||
      claim.deps.length !== deps.length || claim.deps.some((dep, index) => dep !== deps[index])) return refused("application_invalid_catalog");
  if (!visible.has(claim.holderEpoch)) return refused("application_invalid_catalog");
  return verifyCatalogReplacementPossession(claim, catalogPossession, servicePossession) ? allowed : refused("application_invalid_catalog");
}
