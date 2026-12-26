import {verifyEd25519} from "./signature";
// Bounded-family Treehouse Space/Thread creation, the root's empty-delegation continuation pin,
// and the catalog bootstrap binding. Reuses the existing authority arms only (decision D4):
// nothing here adds a TypeScript authority rule. A "pinned" continuation is only that.
import { sha256 } from "@noble/hashes/sha2.js";
import { authorCarrierDelegation, authorCarrierOp, canonicalBase64Bytes, canonicalBytesForCarrierTerm, isCarrierOpTooLarge, verifyCarrierOp } from "./codec";
import type { CarrierOpSigner } from "./codec";
import { base64ToBytes, carrierDelegationsFromFrames, carrierOpsToSemanticOps, decodeCarrierOpFrame } from "./carrier";
import type { CarrierOpFrame, CarrierTerm } from "./carrier";
import { canonicalOrder, index } from "./dag";
import { compareUtf8 } from "./op";
import type { Op } from "./op";
import { frontier } from "./sync";
import { materialize } from "./materialize";
import { bindTownshipReplica, authorTownshipGenesis } from "./township";
import { continuationFamily, continuationProfileBindingMatches, resolveContinuationPinsFromFrames, resolveContinuationProfileFromFrames } from "./authority";
import { continuationProfileId, continuationProfileToCarrierTerm, normalizeContinuationProfile } from "./continuation";
import type { ContinuationProfile } from "./continuation";
import { authorTreehouseCommand, rivalSpaceCreation, treehouseCatalogBootstrapsFromFrames, treehouseCommandDecoders, treehouseSpaceInitialization, treehouseSpaceSchema } from "./treehouse";
import type { TreehouseInitialization } from "./treehouse";
import { catalogBootstrapToCarrierTerm, normalizeCatalogBootstrap } from "./treehouse_catalog_codec";
import type { CatalogBootstrap } from "./treehouse_catalog_codec";
import { parseOutsideJson } from "./wire_json";

export type TreehouseSpaceFamily = "legacy" | "bounded" | "unsupported";

const AUTHORITY_SEGMENT = "#authority:bounded-continuation-v1";
const NONCE_REPLICA = /^replica:treehouse:space:([A-Za-z0-9_-]{43})$/;
const PAYLOAD_FORMAT = "lattice-catalog-bootstrap-payload-v1";

/** The root's capability set is final at birth; the pin adds none. */
export const treehouseBoundedGenesisOps: readonly string[] = [
  "create_space", "create_thread", "issue_invitation", "revoke_invitation", "admit_member", "remove_member",
  "catalog_bootstrap_v1", "attest_member_key_v1", "replace_catalog_v1",
];

const verifier = { verify: async (pub: string, bytes: Uint8Array, sig: Uint8Array) =>
  verifyEd25519(sig, bytes, base64ToBytes(pub)) };
// No Node Buffer: this module also runs in the webview.
const bytesToB64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};
const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const keyB64 = (key: string | Uint8Array): string => typeof key === "string" ? key : bytesToB64(key);

/** Legacy replicas keep their old grammar; only the exact bounded Space grammar is "bounded". */
export function treehouseSpaceFamily(replica: string): TreehouseSpaceFamily {
  const family = continuationFamily(replica);
  if (family === "legacy") return "legacy";
  return family === "space" ? "bounded" : "unsupported";
}

/** Pure root-only preparation of a bounded-family Space. Returned pending frames are not persisted. */
export async function prepareTreehouseBoundedSpaceCreation(input: {
  replica: string; name: string; signer: CarrierOpSigner; retained?: CarrierOpFrame[];
}): Promise<{ replica: string; profile: "bounded_root_only"; status: TreehouseInitialization; pending: CarrierOpFrame[] }> {
  const nonce = NONCE_REPLICA.exec(input.replica)?.[1];
  if (nonce === undefined || canonicalBase64Bytes(`${nonce.replaceAll("-", "+").replaceAll("_", "/")}=`, 32) === null) {
    throw new Error("invalid_replica");
  }
  const bound = await bindTownshipReplica(input.replica + AUTHORITY_SEGMENT, input.signer.publicKey);
  const genesis = await authorTownshipGenesis({ replica: bound, signer: input.signer,
    ops: [...treehouseBoundedGenesisOps], roles: ["admin", "moderator"], policies: {} });
  const delegation = carrierDelegationsFromFrames([genesis])[0]!;
  const created = await authorTreehouseCommand({ product: "Treehouse.Space", replica: genesis.replica, deps: [genesis.id],
    signer: input.signer, capId: delegation.id, command: { command: "create_space", name: input.name } });
  const retained = input.retained ?? [];
  for (const frame of retained) if (frame.replica !== genesis.replica) throw new Error("wrong_replica");
  // The judge verifies the complete retained history and names its continuation pins; only those are not a competing initialization.
  const judged = await resolveContinuationPinsFromFrames({ replica: genesis.replica, frames: retained });
  if (!judged.ok) throw new Error("invalid_retained_log");
  const pins = new Set(judged.pins.map((pin) => pin.opId));
  const ids = new Set(retained.map((frame) => frame.id));
  const ops = carrierOpsToSemanticOps(retained, {}, treehouseCommandDecoders("Treehouse.Space"));
  // Intentionally local and conservative, as `Treehouse.Space.different_initialization?/4`: a creation refusal, not an authority verdict.
  // A genesis is matched on the frame's structure, as BEAM matches `{:genesis, _, _}`, so a frame whose terms the semantic
  // decoder cannot read (row 212) still counts as a competing initialization.
  const structuralGenesis = (frame: CarrierOpFrame): boolean => {
    const body = frame.body;
    return frame.kind === "authority" && body[0] === "tuple" && body[1].length === 3 &&
      body[1][0]![0] === "atom" && body[1][0]![1] === "genesis";
  };
  if (retained.some((frame) => structuralGenesis(frame) && frame.id !== genesis.id && !pins.has(frame.id)) ||
    retained.some((frame) => rivalSpaceCreation(frame, genesis.id) && frame.id !== created.id)) {
    throw new Error("different_initialization");
  }
  return { replica: genesis.replica, profile: "bounded_root_only", status: treehouseSpaceInitialization(ops),
    pending: [genesis, created].filter((frame) => !ids.has(frame.id)) };
}

/** The `__beacon__` policy for a continuation profile: its witnesses and threshold, never a second list. */
function witnessedBeaconPolicyTerm(profile: ContinuationProfile): CarrierTerm {
  return ["map", [
    [["atom", "mode"], ["atom", "witnessed"]], [["atom", "version"], ["int", 1]],
    [["atom", "witnesses"], ["list", profile.witnesses.map((key): CarrierTerm => ["bin", key])]],
    [["atom", "threshold"], ["int", profile.threshold]], [["atom", "max_epoch_step"], ["int", 1]],
  ]];
}

/** Prepare a bounded Thread with an independent root and reviewed continuation/beacon pin.
 * The root signer and profile are supplied by the custody/setup owner; this helper creates no keys.
 * The caller persists these frames and the separately signed Space reference together.
 */
export async function prepareTreehouseBoundedThreadCreation(input: {
  replica: string; title: string; signer: CarrierOpSigner; spaceRoot: string | Uint8Array;
  nominee: string | Uint8Array; witnesses: (string | Uint8Array)[];
  threshold: number; maxLeaseEpochs: number;
}): Promise<{ replica: string; pending: CarrierOpFrame[] }> {
  const match = /^replica:treehouse:thread:([A-Za-z0-9_-]{43})$/.exec(input.replica);
  const nonce = match?.[1];
  if (match?.[0] !== input.replica || nonce === undefined || canonicalBase64Bytes(`${nonce.replaceAll("-", "+").replaceAll("_", "/")}=`, 32) === null) {
    throw new Error("invalid_replica");
  }
  const root = keyB64(input.signer.publicKey);
  if (canonicalBase64Bytes(keyB64(input.spaceRoot), 32) === null) throw new Error("invalid_space_root");
  if (root === keyB64(input.spaceRoot)) throw new Error("thread_root_reused");
  const profile = normalizeContinuationProfile({ mode: "bounded_continuation", version: 1, product: "treehouse",
    kind: "thread", role: "moderator", nominee: keyB64(input.nominee), witnesses: input.witnesses.map(keyB64),
    threshold: input.threshold, maxLeaseEpochs: input.maxLeaseEpochs });
  const term = profile === null ? null : continuationProfileToCarrierTerm(profile);
  if (profile === null || term === null) throw new Error("invalid_continuation_profile");
  if (profile.nominee === keyB64(input.spaceRoot)) throw new Error("nominee_is_space_root");
  if (profile.witnesses.includes(keyB64(input.spaceRoot))) throw new Error("witness_is_space_root");
  if (profile.nominee === root) throw new Error("nominee_is_root");
  if (profile.witnesses.includes(root)) throw new Error("witness_is_root");
  if (profile.witnesses.includes(profile.nominee)) throw new Error("witness_is_nominee");
  const genesis = await authorTownshipGenesis({
    replica: await bindTownshipReplica(input.replica + AUTHORITY_SEGMENT, input.signer.publicKey),
    signer: input.signer, ops: [...treehouseCommandDecoders("Treehouse.Thread").keys()],
    roles: ["moderator"], policies: {},
  });
  const created = await authorTreehouseCommand({
    product: "Treehouse.Thread", replica: genesis.replica, signer: input.signer,
    deps: [genesis.id], capId: carrierDelegationsFromFrames([genesis])[0]!.id,
    command: { command: "create_thread", title: input.title },
  });
  const empty = await authorCarrierDelegation({ replica: genesis.replica, audiencePubkey: input.signer.publicKey,
    parentId: null, ops: [], roles: [], live: false, signer: input.signer });
  const policies: CarrierTerm = ["map", [
    [["atom", "__continuation__"], term], [["atom", "__beacon__"], witnessedBeaconPolicyTerm(profile)],
  ]];
  const pin = await authorCarrierOp({ replica: genesis.replica, deps: [created.id], kind: "authority",
    signer: input.signer, cap: ["nil"],
    body: ["tuple", [["atom", "genesis"], ["delegation", empty], policies]],
  });
  return { replica: genesis.replica, pending: [genesis, created, pin] };
}

interface VerifiedHistory { frames: CarrierOpFrame[]; ops: Op[]; frontier: string[]; }

async function verifiedHistory(replica: string, input: readonly unknown[]): Promise<VerifiedHistory> {
  try {
    const frames = structuredClone([...input]).map(decodeCarrierOpFrame);
    const ids = new Set(frames.map((frame) => frame.id));
    if (ids.size !== frames.length || frames.some((frame) => frame.replica !== replica || frame.deps.some((dep) => !ids.has(dep)))) {
      throw new Error("invalid_verified_history");
    }
    for (const frame of frames) if (!(await verifyCarrierOp(frame, verifier)).valid) throw new Error("invalid_verified_history");
    const ops = carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Space"));
    const byId = index(ops);
    if (ops.length !== frames.length || canonicalOrder(ops, byId).length !== ops.length) throw new Error("invalid_verified_history");
    return { frames, ops, frontier: frontier(ops).sort(compareUtf8) };
  } catch { throw new Error("invalid_verified_history"); }
}

function replicaOf(frames: readonly unknown[]): string {
  const replica = (frames[0] as { replica?: unknown } | undefined)?.replica;
  if (typeof replica !== "string") throw new Error("invalid_verified_history");
  return replica;
}

async function signerIsRoot(replica: string, signer: CarrierOpSigner): Promise<boolean> {
  return replica === await bindTownshipReplica(replica.slice(0, replica.indexOf("#root:")), signer.publicKey);
}

export type TreehouseContinuationPin =
  | { configured: false }
  | { configured: true; profileGenesis: string; profileId: string; profile: ContinuationProfile; root: string };

/**
 * The selected pin of a complete, already-authenticated Space history. This does not verify
 * signatures; callers that need authentication use the verified authoring and review functions.
 */
export function treehouseContinuationPin(frames: CarrierOpFrame[]): TreehouseContinuationPin {
  const none = { configured: false } as const;
  try {
    const replica = replicaOf(frames);
    if (treehouseSpaceFamily(replica) !== "bounded") return none;
    const decoded = structuredClone(frames).map(decodeCarrierOpFrame);
    const ops = carrierOpsToSemanticOps(decoded, {}, treehouseCommandDecoders("Treehouse.Space"));
    const byId = index(ops), order = canonicalOrder(ops, byId);
    if (order.length !== ops.length) return none;
    for (const id of [...order].reverse()) {
      const op = byId.get(id)!;
      const profile = op.kind === "authority" && op.authority?.type === "genesis" ? normalizeContinuationProfile(op.authority.continuationProfile) : null;
      if (profile === null || op.authorPubkey === undefined) continue;
      const profileId = continuationProfileId(profile);
      if (profileId !== null && continuationProfileBindingMatches(replica, ops, op.authorPubkey, id, profileId)) {
        return { configured: true, profileGenesis: id, profileId, profile, root: op.authorPubkey };
      }
    }
    return none;
  } catch { return none; }
}

export interface TreehouseContinuationPinInput {
  frames: CarrierOpFrame[]; signer: CarrierOpSigner; nominee: string | Uint8Array;
  witnesses: (string | Uint8Array)[]; threshold: number; maxLeaseEpochs: number;
}

/** One root-signed pin: an empty, non-live delegation carrying the `__continuation__` profile. */
export async function authorTreehouseContinuationPin(input: TreehouseContinuationPinInput): Promise<CarrierOpFrame> {
  return authorSpacePin(input, false);
}

/**
 * One root-signed pin carrying the `__continuation__` profile and a `__beacon__` policy with the same
 * witnesses and threshold. A witnessed beacon then advances one epoch at a time; the root can still
 * advance further with its own beacon, and without `__beacon__` only the root can advance at all. Only
 * the root can author either policy. This names a nominee and witnesses; it hands nothing over.
 *
 * Refused when `frames` already names either policy, even a malformed one. That covers only the history
 * supplied: two pins signed from the same unpinned history are both valid, and the judges pick one by
 * canonical order after a merge. The caller must persist the first pin before authoring anything else.
 */
export async function authorTreehouseContinuationAndBeaconPin(input: TreehouseContinuationPinInput): Promise<CarrierOpFrame> {
  return authorSpacePin(input, true);
}

/** Whether a root-signed genesis names `policy`, read from the signed term and not from
 * the decoded op, so nothing the decoder leaves out is missed. Validity is not checked. */
function rootPinsPolicy(frames: readonly CarrierOpFrame[], root: string, policy: string): boolean {
  return frames.some(({ kind, author, body }) => {
    if (kind !== "authority" || author !== root || body[0] !== "tuple") return false;
    const [tag, , policies] = body[1];
    return tag?.[0] === "atom" && tag[1] === "genesis" && policies?.[0] === "map" &&
      policies[1].some(([key]) => key[0] === "atom" && key[1] === policy);
  });
}

async function authorSpacePin(input: TreehouseContinuationPinInput, withBeacon: boolean): Promise<CarrierOpFrame> {
  const replica = replicaOf(input.frames);
  if (treehouseSpaceFamily(replica) !== "bounded") throw new Error("not_bounded_space");
  const history = await verifiedHistory(replica, input.frames);
  if (treehouseSpaceInitialization(history.ops) !== "ready") throw new Error("space_not_ready");
  if (!(await signerIsRoot(replica, input.signer))) throw new Error("not_root");
  if (treehouseContinuationPin(history.frames).configured) throw new Error("continuation_already_pinned");
  const root = bytesToB64(input.signer.publicKey);
  if (withBeacon) {
    // The judge follows the latest root-signed policy, so a second pin would replace the first.
    if (rootPinsPolicy(history.frames, root, "__continuation__")) throw new Error("continuation_already_pinned");
    if (rootPinsPolicy(history.frames, root, "__beacon__")) throw new Error("beacon_policy_already_pinned");
  }
  const profile = normalizeContinuationProfile({ mode: "bounded_continuation", version: 1, product: "treehouse",
    kind: "space", role: "admin", nominee: keyB64(input.nominee), witnesses: input.witnesses.map(keyB64),
    threshold: input.threshold, maxLeaseEpochs: input.maxLeaseEpochs });
  const term = profile === null ? null : continuationProfileToCarrierTerm(profile);
  if (profile === null || term === null) throw new Error("invalid_continuation_profile");
  if (profile.nominee === root) throw new Error("nominee_is_root");
  if (profile.witnesses.includes(root)) throw new Error("witness_is_root");
  if (profile.witnesses.includes(profile.nominee)) throw new Error("witness_is_nominee");
  const policies: [CarrierTerm, CarrierTerm][] = [[["atom", "__continuation__"], term]];
  if (withBeacon) policies.push([["atom", "__beacon__"], witnessedBeaconPolicyTerm(profile)]);
  const delegation = await authorCarrierDelegation({ replica, audiencePubkey: input.signer.publicKey, parentId: null,
    ops: [], roles: [], live: false, signer: input.signer });
  return authorCarrierOp({ replica, deps: history.frontier, kind: "authority", signer: input.signer, cap: ["nil"],
    body: ["tuple", [["atom", "genesis"], ["delegation", delegation], ["map", policies]]] });
}

const FIELDS = ["version", "product", "space", "space_root", "profile_genesis", "profile_id", "replacement_rule",
  "catalog_key", "service_id", "service_key", "origin", "nonce"] as const;
const CAMEL: Record<(typeof FIELDS)[number], keyof CatalogBootstrap> = {
  version: "version", product: "product", space: "space", space_root: "spaceRoot", profile_genesis: "profileGenesis",
  profile_id: "profileId", replacement_rule: "replacementRule", catalog_key: "catalogKey", service_id: "serviceId",
  service_key: "serviceKey", origin: "origin", nonce: "nonce",
};
const BASE64_FIELDS = new Set(["space_root", "catalog_key", "service_key"]);

export type TreehouseCatalogBindingReview =
  | { ok: true; record: CatalogBootstrap; sha256: string; lines: { field: string; value: string }[] }
  | { ok: false; reason: "malformed_payload" | "payload_digest_mismatch" | "wrong_space" | "not_root" |
    "not_bounded_space" | "binding_key_reuse" | "continuation_not_configured" | "binding_mismatch" | "catalog_bootstrap_exists" };
type ReviewRefusal = Extract<TreehouseCatalogBindingReview, { ok: false }>["reason"];

function decodePayload(text: string): { record: CatalogBootstrap; canonical: string; sha: string } | null {
  try {
    const payload = parseOutsideJson(text) as Record<string, unknown>;
    if (payload === null || typeof payload !== "object" || Array.isArray(payload) || payload.format !== PAYLOAD_FORMAT ||
      Object.keys(payload).sort().join() !== ["canonical_base64", "format", "record", "record_encoding", "sha256"].join() ||
      typeof payload.canonical_base64 !== "string" || typeof payload.sha256 !== "string") return null;
    const json = payload.record as Record<string, unknown>;
    if (json === null || typeof json !== "object" || Array.isArray(json) ||
      Object.keys(json).sort().join() !== [...FIELDS].sort().join()) return null;
    const out: Record<string, unknown> = {};
    for (const field of FIELDS) {
      const value = json[field];
      if (BASE64_FIELDS.has(field)) { if (canonicalBase64Bytes(value, 32) === null) return null; }
      else if (field === "product") { if (value !== "treehouse") return null; }
      else if (field === "replacement_rule") { if (value !== "bounded_space_admin_v1") return null; }
      else if (field === "version") { if (value !== 1) return null; }
      else if (typeof value !== "string") return null;
      out[CAMEL[field]] = value;
    }
    const record = normalizeCatalogBootstrap(out);
    return record === null ? null : { record, canonical: payload.canonical_base64, sha: payload.sha256 };
  } catch { return null; }
}

const encodeRecord = (record: CatalogBootstrap): { canonical: string; sha: string } | null => {
  const term = catalogBootstrapToCarrierTerm(record);
  if (term === null) return null;
  const bytes = canonicalBytesForCarrierTerm(term);
  return { canonical: bytesToB64(bytes), sha: hex(sha256(bytes)) };
};

/** Strict review of a ceremony `binding-payload.json` against the Space it will be signed into. */
export async function reviewTreehouseCatalogBindingPayload(input: {
  payloadText: string; replica: string; frames: CarrierOpFrame[]; rootPublicKey: string;
}): Promise<TreehouseCatalogBindingReview> {
  const refuse = (reason: ReviewRefusal) => ({ ok: false, reason }) as const;
  const decoded = decodePayload(input.payloadText);
  if (decoded === null) return refuse("malformed_payload");
  const encoded = encodeRecord(decoded.record);
  if (encoded === null) return refuse("malformed_payload");
  if (encoded.canonical !== decoded.canonical || encoded.sha !== decoded.sha) return refuse("payload_digest_mismatch");
  const { record } = decoded;
  if (record.space !== input.replica) return refuse("wrong_space");
  if (record.spaceRoot !== input.rootPublicKey) return refuse("not_root");
  if (treehouseSpaceFamily(input.replica) !== "bounded") return refuse("not_bounded_space");
  if (record.catalogKey === record.spaceRoot || record.serviceKey === record.spaceRoot) return refuse("binding_key_reuse");
  const resolved = await resolveContinuationProfileFromFrames({ replica: input.replica, frames: input.frames });
  if (!resolved.ok) return refuse("continuation_not_configured");
  if (resolved.root !== record.spaceRoot) return refuse("not_root");
  let ops: Op[];
  try { ops = (await verifiedHistory(input.replica, input.frames)).ops; } catch { return refuse("continuation_not_configured"); }
  if (resolved.profileGenesis !== record.profileGenesis || resolved.profileId !== record.profileId ||
    !continuationProfileBindingMatches(input.replica, ops, record.spaceRoot, record.profileGenesis, record.profileId)) {
    return refuse("binding_mismatch");
  }
  const existing = await treehouseCatalogBootstrapsFromFrames({ replica: input.replica, frames: input.frames });
  if (!existing.ok || existing.bootstraps.length > 0) return refuse(existing.ok ? "catalog_bootstrap_exists" : "continuation_not_configured");
  const lines: { field: string; value: string }[] = FIELDS.map((field) => ({ field, value: String(record[CAMEL[field]]) }));
  lines.push({ field: "canonical sha256", value: encoded.sha });
  return { ok: true, record, sha256: encoded.sha, lines };
}

/** The root's one-time catalog bootstrap command, depending on the sorted frontier (hence the pin). */
export async function authorTreehouseCatalogBootstrap(input: {
  frames: CarrierOpFrame[]; signer: CarrierOpSigner; record: CatalogBootstrap;
}): Promise<CarrierOpFrame> {
  const replica = replicaOf(input.frames);
  if (treehouseSpaceFamily(replica) !== "bounded") throw new Error("not_bounded_space");
  if (!(await signerIsRoot(replica, input.signer))) throw new Error("not_root");
  const resolved = await resolveContinuationProfileFromFrames({ replica, frames: input.frames });
  if (!resolved.ok) throw new Error(resolved.reason === "invalid_verified_history" ? "invalid_verified_history" : "continuation_not_configured");
  const record = normalizeCatalogBootstrap(input.record);
  if (record === null) throw new Error("invalid_catalog_bootstrap");
  if (record.space !== replica || record.spaceRoot !== bytesToB64(input.signer.publicKey) ||
    record.profileGenesis !== resolved.profileGenesis || record.profileId !== resolved.profileId) throw new Error("binding_mismatch");
  if (record.catalogKey === record.spaceRoot || record.serviceKey === record.spaceRoot) throw new Error("binding_key_reuse");
  const history = await verifiedHistory(replica, input.frames);
  const existing = await treehouseCatalogBootstrapsFromFrames({ replica, frames: input.frames });
  if (!existing.ok) throw new Error("invalid_verified_history");
  if (existing.bootstraps.length > 0) throw new Error("catalog_bootstrap_exists");
  const root = bytesToB64(input.signer.publicKey);
  // Root-authored genesis delegations, in canonical order and deduplicated, as `Treehouse.Space.root_capabilities/2`.
  // Advisory only: a delegation without the bootstrap op or the admin role is one the judge refuses anyway
  // (operation_not_granted, role_not_granted), so skipping it changes no result and spares a signature per decoy;
  // the trial op below is the only verdict.
  const byId = index(history.ops), caps: string[] = [];
  for (const id of canonicalOrder(history.ops, byId)) {
    const op = byId.get(id)!;
    if (op.kind !== "authority" || op.authority?.type !== "genesis" || op.authorPubkey !== root) continue;
    const { delegation } = op.authority;
    if (!delegation.ops.includes("catalog_bootstrap_v1") || !delegation.roles.includes("admin")) continue;
    if (!caps.includes(delegation.id)) caps.push(delegation.id);
  }
  // Lifecycle contract §2 (row 318): the signature slot is fixed at 64 bytes, so authoring a zero-signed placeholder
  // measures the signed frame byte-exactly before any signature is made (row 787: the relay's limit). A retained genesis
  // may carry a malformed capability id of any length, so each candidate cap is measured; one that does not fit is
  // skipped, and only when none fits is the bootstrap refused.
  const fitting: string[] = [];
  for (const capId of caps) {
    try {
      await authorTreehouseCommand({ product: "Treehouse.Space", replica, deps: history.frontier,
        signer: { publicKey: input.signer.publicKey, sign: () => new Uint8Array(64) }, capId,
        command: { command: "catalog_bootstrap_v1", record } });
      fitting.push(capId);
    } catch (error) {
      if (!isCarrierOpTooLarge(error)) throw error;
    }
  }
  if (caps.length > 0 && fitting.length === 0) throw new Error("catalog_command_too_large");
  // Return the first authored op the judge honors; one that would quarantine (revoked, expired, not granted) never leaves.
  for (const capId of fitting) {
    const frame = await authorTreehouseCommand({ product: "Treehouse.Space", replica, deps: history.frontier, signer: input.signer,
      capId, command: { command: "catalog_bootstrap_v1", record } });
    // The placeholder measured a 64-byte signature; a caller signer may return anything, so the signed frame itself must
    // verify and fit before it can leave (lifecycle contract §2). The semantic judge below ignores signatures.
    let signatureValid = false;
    try {
      signatureValid = (await verifyCarrierOp(frame, { verify: async (author, bytes, signature) =>
        verifyEd25519(signature, bytes, base64ToBytes(author)) })).valid;
    } catch { signatureValid = false; }
    if (!signatureValid) throw new Error("invalid_signer_signature");
    if (new TextEncoder().encode(JSON.stringify({ type: "push", ops: [frame] })).length > 64_000) throw new Error("catalog_command_too_large");
    const ops = carrierOpsToSemanticOps([...history.frames, frame], {}, treehouseCommandDecoders("Treehouse.Space"));
    if (!materialize(treehouseSpaceSchema, ops).quarantineReasons.has(frame.id)) return frame;
  }
  throw new Error("bootstrap_not_honored");
}
