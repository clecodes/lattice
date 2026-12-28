import { sha256 } from "@noble/hashes/sha2.js";
import { refuseUnpairedSurrogates } from "./wire_json";
import { verifyEd25519 } from "./signature";
import { canonicalHighUint64Text, parseCanonicalUint64 } from "./uint64";
import type { CarrierDelegation, CarrierOpFrame, CarrierTerm } from "./carrier";
import type { Verifier } from "./identity";
import { isWireVocabularyName } from "./wire_vocabulary";
import type {
  Op,
  WitnessedBeaconClaimEvidence,
  WitnessedRecoveryPolicyEvidence,
  WitnessedSuccessionClaimEvidence,
} from "./op";

// ── Tier B: byte-identical canonical encoding ────────────────────────────────
//
// The BEAM substrate now signs and hashes `Lattice.Canonical` bytes
// (`lattice-cbor-v1`), a deliberately narrow CBOR-shaped subset documented in
// ADR 0001. This file implements the cross-runtime byte/hash parity path for
// carrier wire ops: given the same body/cap terms the BEAM realm puts on the
// carrier, TypeScript can reproduce `Lattice.Op.canonical_encoding/1` and the
// base64url SHA-256 op id.
//
// Client-side semantic authoring still starts with a shell building the real
// Lattice body/cap term, but this module now owns the byte-identical
// hash/sign/frame step once those terms and a key-custody signer are available.

export interface CanonicalCodec {
  /** Deterministically encode an op's signed core to bytes. */
  encode(core: OpCore): Uint8Array;
  /** Hash the canonical bytes to the op id / hash (base64url SHA-256). */
  hash(bytes: Uint8Array): Promise<string>;
}

/** The fields that are canonically encoded and signed (mirror the Elixir tuple). */
export interface OpCore {
  replica: string;
  author: string;
  deps: string[];
  kind: Op["kind"];
  field: string;
  mutation: Op["mutation"];
  value: unknown;
  cap?: string;
}

export const canonicalSuite = "lattice-cbor-v1";

export interface CarrierOpVerification {
  hash: boolean;
  signature: boolean;
  valid: boolean;
}

export interface CarrierOpSigner {
  publicKey: Uint8Array;
  sign(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

export interface CarrierDelegationCore {
  replica: string;
  issuer: string;
  audience: string;
  parent_id: string | null;
  ops: readonly string[];
  roles: readonly string[];
  live: boolean;
  /** Plan 149 lease — present only on leased (v3) delegations. */
  expires_epoch?: number;
}

export interface AuthorCarrierDelegationInput {
  replica: string;
  audiencePubkey: string | Uint8Array;
  parentId?: string | null;
  ops?: readonly string[];
  roles?: readonly string[];
  live?: boolean;
  expiresEpoch?: number;
  signer: CarrierOpSigner;
}

export interface AuthorCarrierOpInput {
  replica: string;
  deps: string[];
  kind: CarrierOpFrame["kind"];
  body: CarrierTerm;
  cap: CarrierTerm;
  signer: CarrierOpSigner;
}

const textEncoder = new TextEncoder();
const uint64Max = 18_446_744_073_709_551_615n;
const atomTag = 60_000;
const tupleTag = 60_001;
const mapsetTag = 60_002;
const delegationTermTag = 60_003;
const opTag = "lattice-op-v2";
const delegationPayloadTag = "lattice-delegation-v2";
const delegationV3PayloadTag = "lattice-delegation-v3";
const witnessedRecoveryPolicyDomain = "lattice-recovery-policy-v1";
const witnessedSuccessionClaimDomain = "lattice-succession-witness-v1";
const witnessedSuccessionArtifactDomain = "lattice-succession-witness-artifact-v1";

/**
 * Encode the signed/hashable core of a BEAM carrier op frame using the same
 * narrow CBOR-shaped subset as `Lattice.Canonical.op_payload/1`.
 *
 * The body and the cap each get their own `maxTermDepth` container budget, as in
 * `Lattice.Carrier.Wire.decode_op/1`; a deeper term throws `malformed carrier term depth`.
 * `depthBudget` widens that budget only where a caller authenticates frames beyond wire
 * admission on purpose: catalog raw observation (depth 65, `treehouse_catalog_raw_bounds.ts`)
 * and test fixtures that sign over-deep frames. Wire paths must not pass it.
 */
export function canonicalBytesForCarrierOp(
  frame: CarrierOpFrame,
  depthBudget: number = maxTermDepth,
): Uint8Array {
  return encodeArray([
    encodeBinaryString(opTag),
    encodeBinaryString(frame.replica),
    encodeBytes(requireCanonicalBase64Bytes(frame.author, 32)),
    encodeArray(uniqueSorted(frame.deps).map(encodeBinaryString)),
    encodeAtom(frame.kind),
    encodeCarrierTerm(frame.body, depthBudget),
    encodeCarrierTerm(frame.cap, depthBudget),
  ]);
}

/** Hash canonical signed bytes to the Lattice op id format. */
export async function canonicalHash(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("crypto.subtle unavailable");

  const digestInput = new Uint8Array(bytes);
  const digest = new Uint8Array(await subtle.digest("SHA-256", digestInput));
  return bytesToBase64Url(digest);
}

export async function verifyCarrierOpHash(frame: CarrierOpFrame): Promise<boolean> {
  return (await canonicalHash(canonicalBytesForCarrierOp(frame))) === frame.id;
}

export async function verifyCarrierOp(
  frame: CarrierOpFrame,
  verifier: Verifier,
): Promise<CarrierOpVerification> {
  const canonicalBytes = canonicalBytesForCarrierOp(frame);
  const hash = (await canonicalHash(canonicalBytes)) === frame.id;
  const signature = await verifier.verify(
    frame.author,
    canonicalBytes,
    requireCanonicalBase64Bytes(frame.sig, 64),
  );

  return { hash, signature, valid: hash && signature };
}

/**
 * Plan 190: refuse any atom name or delegation op/role name outside the closed wire
 * vocabulary. Walks the raw carrier term grammar, so it never needs a decoded term and
 * ignores malformed shapes (the decoders own those), except that an atom term's arity and
 * name type are checked here: the BEAM refuses the whole batch for a malformed atom term.
 */
export function assertWireVocabularyTerm(term: unknown, depth: number = maxTermDepth): void {
  if (!Array.isArray(term)) return;
  const [tag, value] = term as [unknown, unknown];
  switch (tag) {
    case "atom":
      if (term.length !== 2) throw new Error("malformed carrier op");
      assertWireVocabularyName(value);
      return;
    case "list":
    case "tuple":
    case "mapset":
      // Entering a container spends one level, as `Lattice.Carrier.Wire` does; refuse on descent.
      if (depth <= 0) throw new Error("malformed carrier op");
      if (Array.isArray(value)) value.forEach((child) => assertWireVocabularyTerm(child, depth - 1));
      return;
    case "map":
      if (depth <= 0) throw new Error("malformed carrier op");
      if (Array.isArray(value)) {
        for (const pair of value) {
          if (Array.isArray(pair)) pair.forEach((child) => assertWireVocabularyTerm(child, depth - 1));
        }
      }
      return;
    case "delegation":
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        for (const key of ["ops", "roles"]) {
          const names: unknown = Reflect.get(value, key);
          if (Array.isArray(names)) names.forEach(assertWireVocabularyName);
        }
      }
      return;
  }
}

function assertWireVocabularyName(name: unknown): void {
  if (typeof name !== "string") throw new Error("malformed carrier op");
  if (!isWireVocabularyName(name)) {
    throw new Error(`atom name outside the wire vocabulary: ${name}`);
  }
}

/**
 * Row 769 (D-1004): a carrier admits no new operation with an integer above 2^53-1 in a command's
 * argument list or in a cap, BEAM `Wire.portable_integers?/3`. Ticks keep the uint64 range.
 */
function assertPortableIntegers(input: Omit<AuthorCarrierOpInput, "signer">): void {
  const args = input.kind === "command" && input.body[0] === "tuple" && input.body[1].length === 2 ? input.body[1][1]! : null;
  if (hasHighInteger(input.cap) || (args?.[0] === "list" && hasHighInteger(args))) {
    throw new Error("unportable integer in a command argument or cap");
  }
}

function hasHighInteger(term: CarrierTerm): boolean {
  switch (term[0]) {
    case "int":
      return canonicalHighUint64Text(term[1]);
    case "list":
    case "tuple":
    case "mapset":
      return term[1].some(hasHighInteger);
    case "map":
      return term[1].some((pair) => pair.some(hasHighInteger));
    default:
      return false;
  }
}

/** Row 807: authoring follows the frame readers' rule for text escapes. */
function refuseUnpairedText(signed: readonly unknown[]): void {
  refuseUnpairedSurrogates(JSON.stringify(signed));
}

/** Row 787: the largest JSON frame a relay admits for a new op, BEAM `Wire.max_admitted_op_bytes/0`. */
const maxAdmittedOpBytes = 63_450;
const opTooLarge = "op_too_large";

/**
 * The one rule for what the size limit never refuses, so that it cannot stop anyone taking access away: the same
 * shapes and fixed forms as `Lattice.Op` on the BEAM, not the tags alone. A relay may still refuse such an op. The two fixed-size inbox
 * receipts are on it because an unrecorded one would have the same message handled again; a response that carries a
 * result is not. Commands list the form of each declared argument, authority forms the terms after the tag.
 */
type ExemptArgument = "any" | "claim" | "id" | "key" | "signature";

/** Each command with the form of each of its arguments, as `Lattice.Op` lists them. */
const sizeExemptCommands: Readonly<Record<string, readonly ExemptArgument[]>> = {
  archive_thread: [], author_tombstone: ["id", "id"], close_matter: [], custody_transfer: ["key", "id", "signature"],
  delete_message: ["any"], delist_tool: ["any"], drop_neighbor: ["any"], leave: ["any"], lock: [],
  moderator_tombstone: ["id", "id"], remove_member: ["any"],
  replace_catalog_v1: ["claim", "signature", "signature"], revoke_invitation: ["id"],
};

function isArgumentTerm(term: CarrierTerm, form: ExemptArgument): boolean {
  switch (form) {
    case "any": return true;
    case "claim": return term[0] === "map";
    case "id": return isIdTerm(term);
    case "key": return term[0] === "bin" && canonicalBase64Bytes(term[1], 32) !== null;
    case "signature": return term[0] === "bin" && canonicalBase64Bytes(term[1], 64) !== null;
  }
}

function sizeExempt({ replica, deps, kind, body, cap }: CarrierOpFrame): boolean {
  // No judge reads any other form of cap on these, and nothing unsigned may ride past the limit with them.
  return typeof replica === "string" && deps.every((dep) => typeof dep === "string") &&
    isExactTerm(cap) && (cap[0] === "nil" || isIdTerm(cap)) && isExactTerm(body) && exemptShape(replica, kind, body);
}

/** The longest inbox ref `Lattice.Registry` answers, BEAM `Lattice.Op.is_inbox_ref/1`. */
const maxRefBytes = 256;

/** A term holding only what its canonical bytes carry: no trailing element, unknown property or repeated name. */
function isExactTerm(term: CarrierTerm): boolean {
  try {
    return orderless(term) === orderless(canonicalCarrierTerm(term));
  } catch {
    return false;
  }
}

/** Order is the caller's: map pairs, mapset elements and delegation names have none on the BEAM. */
function orderless(value: unknown): string {
  if (Array.isArray(value)) {
    // The BEAM reads a decimal string and a number as the same integer.
    if (value.length === 2 && value[0] === "int") return `int:${String(value[1])}`;
    return `[${value.map(orderless).sort().join()}]`;
  }
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  return `{${Object.entries(value).map(([key, entry]) => `${JSON.stringify(key)}:${orderless(entry)}`).sort().join()}}`;
}

function exemptShape(replica: string, kind: CarrierOpFrame["kind"], body: CarrierTerm): boolean {
  // The judge honours a root's tombstone-kind op whatever its body says.
  if (kind === "tombstone") return true;
  if (body[0] !== "tuple" || body[1][0]?.[0] !== "atom") return false;
  const [[, name], ...rest] = body[1] as [["atom", string], ...CarrierTerm[]];
  switch (kind) {
    case "authority": {
      if (name === "revoke") return rest.length === 1 && isIdTerm(rest[0]!);
      // The judge refuses a transfer whose tick is not one, and a succession proof of any other form.
      if (name === "transfer" || name === "succeed") {
        const [role, delegation, last] = rest;
        return rest.length === 3 && isRoleTerm(role!) && isDelegationTerm(delegation!, replica) &&
          (name === "transfer" ? isTickTerm(last!) : isProofTerm(last!));
      }
      return name === "beacon" && (rest.length === 1 || rest.length === 2) && isTickTerm(rest[0]!) &&
        (rest.length === 1 || isCertificateTerm(rest[1]!));
    }
    case "inbox":
      if (rest.length !== 1) return false;
      if (name === "response") return rest[0]![0] === "bin" && (canonicalBase64Bytes(rest[0]![1])?.length ?? Infinity) <= maxRefBytes;
      return name === "delivered" && isIdTerm(rest[0]!);
    case "command": {
      if (rest.length !== 1 || rest[0]![0] !== "list" || !Object.hasOwn(sizeExemptCommands, name)) return false;
      const forms = sizeExemptCommands[name]!;
      const args = rest[0]![1];
      return args.length === forms.length && args.every((arg, i) => isArgumentTerm(arg, forms[i]!));
    }
  }
}

/** The form every op id and delegation id has: 32 bytes in unpadded base64url. */
const idForm = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

function isIdTerm(term: CarrierTerm): boolean {
  if (term[0] !== "bin") return false;
  const value = canonicalBase64Bytes(term[1], 43);
  return value !== null && idForm.test(String.fromCharCode(...value));
}

/** `nil` and the booleans are atoms on the BEAM, and no role. */
function isRoleTerm(term: CarrierTerm): boolean {
  return term[0] === "atom" && term[1] !== "nil" && term[1] !== "true" && term[1] !== "false";
}

function isTickTerm(term: CarrierTerm): boolean {
  return term[0] === "int";
}

/** The shape and signature `Delegation.valid_sig?/1` accepts, for this replica. */
function isDelegationTerm(term: CarrierTerm, replica: string): boolean {
  if (term[0] !== "delegation") return false;
  const delegation = term[1];
  return delegation.replica === replica && idForm.test(delegation.id) &&
    (delegation.parent_id === null || idForm.test(delegation.parent_id)) &&
    Array.isArray(delegation.ops) && Array.isArray(delegation.roles) && typeof delegation.live === "boolean" &&
    carrierDelegationSelfConsistent(delegation);
}

function isProofTerm(term: CarrierTerm): boolean {
  if (term[0] !== "tuple") return isTickTerm(term);
  const [tag, certificate] = term[1];
  return term[1].length === 2 && tag![0] === "atom" && (tag![1] === "witnessed" || tag![1] === "continuation_v1") &&
    isCertificateTerm(certificate!);
}

/**
 * The form all three certificate judges require, down to their signature entries in witness order. What the claim
 * holds is theirs to judge.
 */
function isCertificateTerm(term: CarrierTerm): boolean {
  const fields = recordFields(term, "claim", "signatures");
  if (fields === null || fields[0]![0] !== "map" || fields[1]![0] !== "list") return false;
  let previous: Uint8Array | null = null;
  return fields[1]![1].every((entry) => {
    const parts = recordFields(entry, "witness", "signature");
    if (parts === null || !isArgumentTerm(parts[0]!, "key") || !isArgumentTerm(parts[1]!, "signature")) return false;
    const witness = requireCanonicalBase64Bytes(parts[0]![1], 32);
    const ordered = previous === null || compareBytes(previous, witness) < 0;
    previous = witness;
    return ordered;
  });
}

/** The values of a map term with exactly these two atom keys, in the order named. */
function recordFields(term: CarrierTerm, first: string, second: string): [CarrierTerm, CarrierTerm] | null {
  if (term[0] !== "map" || term[1].length !== 2) return null;
  const fields = new Map(term[1].map(([key, value]) => [key[0] === "atom" ? key[1] : "", value]));
  const a = fields.get(first), b = fields.get(second);
  return a === undefined || b === undefined ? null : [a, b];
}

/** Whether `authorCarrierOp` refused because the signed frame would be over the relay's limit. */
export function isCarrierOpTooLarge(error: unknown): boolean {
  return error instanceof Error && error.message === opTooLarge;
}

export async function authorCarrierOp(input: AuthorCarrierOpInput): Promise<CarrierOpFrame> {
  // One private copy, taken before anything is read twice: the caller can change its objects while the op is hashed
  // and signed, and what is measured, signed and returned has to be the same op. The JSON round trip is the wire's own.
  const { signer } = input;
  const op = JSON.parse(JSON.stringify({
    replica: input.replica, deps: input.deps, kind: input.kind, body: input.body, cap: input.cap,
  })) as Omit<AuthorCarrierOpInput, "signer">;
  // Refuse before anything is hashed or signed: every peer would refuse an off-list name.
  assertWireVocabularyTerm(op.body);
  assertWireVocabularyTerm(op.cap);
  assertPortableIntegers(op);
  const unsignedFrame: CarrierOpFrame = {
    v: 1,
    id: "",
    replica: op.replica,
    author: bytesToBase64(signer.publicKey),
    deps: uniqueSorted(op.deps),
    kind: op.kind,
    body: op.body,
    cap: op.cap,
    sig: "",
  };
  const canonicalBytes = canonicalBytesForCarrierOp(unsignedFrame);
  refuseUnpairedText([op.replica, op.deps, op.body, op.cap]);
  // Measured with a 43-character id and a 64-byte zero signature, so the signer is never asked for an op no relay
  // would take.
  const measured = { ...unsignedFrame, id: "0".repeat(43), sig: bytesToBase64(new Uint8Array(64)) };
  if (new TextEncoder().encode(JSON.stringify(measured)).length > maxAdmittedOpBytes && !sizeExempt(unsignedFrame)) {
    throw new Error(opTooLarge);
  }
  const id = await canonicalHash(canonicalBytes);
  const signature = await signer.sign(canonicalBytes);

  return {
    ...unsignedFrame,
    id,
    sig: bytesToBase64(signature),
  };
}

/**
 * BEAM `Delegation.valid_sig?/1`: the id is the hash of the content and the issuer signed it. The
 * audience may have any length, as it may there; authoring still requires a key.
 */
export function carrierDelegationSelfConsistent(delegation: CarrierDelegation): boolean {
  try {
    const canonicalBytes = delegationPayload(delegation, requireCanonicalBase64Bytes(delegation.audience));
    const signature = canonicalBase64Bytes(delegation.sig, 64);
    const issuer = canonicalBase64Bytes(delegation.issuer, 32);

    return (
      signature !== null &&
      issuer !== null &&
      bytesToBase64Url(sha256(canonicalBytes)) === delegation.id &&
      verifyEd25519(signature, canonicalBytes, issuer)
    );
  } catch {
    return false;
  }
}

export function canonicalBytesForCarrierDelegation(delegation: CarrierDelegationCore): Uint8Array {
  return delegationPayload(delegation, requireCanonicalBase64Bytes(delegation.audience, 32));
}

function delegationPayload(delegation: CarrierDelegationCore, audience: Uint8Array): Uint8Array {
  const expiresEpoch = delegation.expires_epoch;
  const leased = expiresEpoch !== undefined && expiresEpoch !== null;
  const shared = [
    encodeBinaryString(delegation.replica),
    encodeBytes(requireCanonicalBase64Bytes(delegation.issuer, 32)),
    encodeBytes(audience),
    delegation.parent_id === null ? bytes(0xf6) : encodeBinaryString(delegation.parent_id),
    encodeArray(uniqueSorted(delegation.ops).map(encodeAtom)),
    encodeArray(uniqueSorted(delegation.roles).map(encodeAtom)),
    bytes(delegation.live ? 0xf5 : 0xf4),
  ];

  // Plan 149: unleased delegations keep the v2 bytes verbatim; a lease selects
  // the v3 tag with the epoch as the final element — mirroring
  // Lattice.Canonical.delegation_bytes/8.
  if (!leased) {
    return encodeArray([encodeBinaryString(delegationPayloadTag), ...shared]);
  }
  return encodeArray([
    encodeBinaryString(delegationV3PayloadTag),
    ...shared,
    encodeUint(expiresEpoch),
  ]);
}

/** Canonical policy-id preimage shared with `Lattice.Authority.SuccessionCertificate`. */
export function canonicalBytesForWitnessedRecoveryPolicy(
  policy: WitnessedRecoveryPolicyEvidence,
): Uint8Array {
  const witnesses = policy.witnesses.map(canonicalEvidenceBytes).sort(compareBytes);

  return encodeArray([
    encodeBinaryString(witnessedRecoveryPolicyDomain),
    encodeCanonicalMap([
      ["mode", encodeAtom("witnessed")],
      ["version", encodeUint(policy.version)],
      ["witnesses", encodeArray(witnesses.map(encodeBytes))],
      ["threshold", encodeUint(policy.threshold)],
    ]),
  ]);
}

/** Construct the exact five-field authoring claim before witnesses sign it.
 * Received claims remain exact evidence and are never normalized by verification.
 */
export function createWitnessedBeaconClaim(
  replica: string,
  epoch: number,
  author: string,
  deps: readonly string[],
): WitnessedBeaconClaimEvidence {
  return { version: 1, replica, epoch, author, deps: uniqueSorted(deps) };
}

/** Canonical preimage for the exact author and frontier authorized by beacon witnesses. */
export function canonicalBytesForWitnessedBeaconClaim(
  claim: WitnessedBeaconClaimEvidence,
): Uint8Array {
  return encodeArray([
    encodeBinaryString("lattice-beacon-witness-v1"),
    encodeCanonicalMap([
      ["version", encodeUint(claim.version)],
      ["replica", encodeBinaryString(claim.replica)],
      ["epoch", encodeUint(claim.epoch)],
      ["author", encodeBytes(canonicalEvidenceBytes(claim.author))],
      ["deps", encodeArray(claim.deps.map(encodeBinaryString))],
    ]),
  ]);
}

/** Canonical witness-signature payload shared with the BEAM certificate verifier. */
export function canonicalBytesForWitnessedSuccessionClaim(
  claim: WitnessedSuccessionClaimEvidence,
): Uint8Array {
  return encodeArray([
    encodeBinaryString(witnessedSuccessionClaimDomain),
    encodeCanonicalMap([
      ["version", encodeUint(claim.version)],
      ["replica", encodeBinaryString(claim.replica)],
      ["role", encodeAtom(claim.role)],
      ["holder", encodeBytes(canonicalEvidenceBytes(claim.holder))],
      ["holder_epoch", encodeBinaryString(claim.holderEpoch)],
      ["successor", encodeBytes(canonicalEvidenceBytes(claim.successor))],
      ["policy_id", encodeBinaryString(claim.policyId)],
    ]),
  ]);
}

/** Canonical storage-locator preimage for one public succession witness artifact. */
export function canonicalBytesForWitnessedSuccessionArtifactId(
  claim: WitnessedSuccessionClaimEvidence,
  witness: string,
): Uint8Array {
  return encodeArray([
    encodeBinaryString(witnessedSuccessionArtifactDomain),
    encodeBytes(canonicalBytesForWitnessedSuccessionClaim(claim)),
    encodeBytes(canonicalEvidenceBytes(witness)),
  ]);
}

export async function authorCarrierDelegation(
  input: AuthorCarrierDelegationInput,
): Promise<CarrierDelegation> {
  const unsignedDelegation: CarrierDelegationCore = {
    replica: input.replica,
    issuer: bytesToBase64(input.signer.publicKey),
    audience: pubkeyBase64(input.audiencePubkey),
    parent_id: input.parentId ?? null,
    ops: uniqueSorted(input.ops ?? []),
    roles: uniqueSorted(input.roles ?? []),
    live: input.live ?? false,
  };
  if (input.expiresEpoch !== undefined) unsignedDelegation.expires_epoch = input.expiresEpoch;
  const canonicalBytes = canonicalBytesForCarrierDelegation(unsignedDelegation);
  refuseUnpairedText([input.replica, input.parentId, input.ops, input.roles]);
  const id = await canonicalHash(canonicalBytes);
  const signature = await input.signer.sign(canonicalBytes);

  return {
    ...unsignedDelegation,
    ops: [...unsignedDelegation.ops],
    roles: [...unsignedDelegation.roles],
    id,
    sig: bytesToBase64(signature),
  };
}

/** Encode the existing closed carrier term grammar without an op envelope. */
export function canonicalBytesForCarrierTerm(term: CarrierTerm): Uint8Array {
  return encodeCarrierTerm(term);
}

/**
 * Row 237: the carrier JSON term `Lattice.Carrier.Wire` would emit for the same value, derived
 * by decoding this module's own signing bytes. Map pair, mapset element, and delegation
 * op/role order plus the int representation therefore cannot drift from the encoder.
 */
export function canonicalCarrierTerm(term: CarrierTerm): CarrierTerm {
  return carrierTermFromCanonicalBytes(canonicalBytesForCarrierTerm(term));
}

/**
 * Strictly decode one `lattice-cbor-v1` carrier term: shortest heads, no indefinite lengths,
 * only the four Lattice tags, strictly ascending map keys and mapset elements, and no trailing
 * bytes. Grammar only; the wire vocabulary stays with `assertWireVocabularyTerm`.
 */
export function carrierTermFromCanonicalBytes(input: Uint8Array): CarrierTerm {
  const reader = { input, offset: 0 };
  const term = decodeCarrierTerm(reader, maxTermDepth);
  if (reader.offset !== input.length) throw new Error("trailing bytes after canonical term");
  return term;
}

interface CanonicalReader {
  input: Uint8Array;
  offset: number;
}

// Mirrors `Lattice.Carrier.Wire`'s @max_decode_depth container budget.
export const maxTermDepth = 64;
const maxJsonSafeInteger = BigInt(Number.MAX_SAFE_INTEGER);
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeCarrierTerm(reader: CanonicalReader, depth: number): CarrierTerm {
  const start = reader.offset;
  const initial = readByte(reader);

  switch (initial) {
    case 0xf4:
      return ["bool", false];
    case 0xf5:
      return ["bool", true];
    case 0xf6:
      return ["nil"];
  }

  reader.offset = start;
  const [majorType, argument] = readHead(reader);

  switch (majorType) {
    case 0:
      return ["int", carrierInt(argument)];
    case 2:
      return ["bin", bytesToBase64(readSlice(reader, argument))];
    case 4:
      return ["list", decodeTermArray(reader, argument, containerDepth(depth))];
    case 5:
      return ["map", decodeTermMap(reader, argument, containerDepth(depth))];
    case 6:
      return decodeTagged(reader, argument, depth);
    default:
      throw new Error(`unsupported canonical major type: ${majorType}`);
  }
}

function decodeTagged(reader: CanonicalReader, tag: bigint, depth: number): CarrierTerm {
  switch (tag) {
    case BigInt(atomTag):
      return ["atom", readUtf8Bytes(reader)];
    case BigInt(tupleTag):
      return ["tuple", decodeTermArray(reader, readArrayHead(reader), containerDepth(depth))];
    case BigInt(mapsetTag): {
      const length = readArrayHead(reader);
      // Charged before the elements, as Wire charges a mapset (even an empty one) one level.
      const elementDepth = containerDepth(depth);
      const elements: CarrierTerm[] = [];
      let previous: Uint8Array | null = null;
      for (let i = 0n; i < length; i++) {
        const start = reader.offset;
        elements.push(decodeCarrierTerm(reader, elementDepth));
        const encoded = reader.input.subarray(start, reader.offset);
        if (previous !== null && compareBytes(previous, encoded) >= 0) {
          throw new Error("non-canonical mapset order");
        }
        previous = encoded;
      }
      return ["mapset", elements];
    }
    case BigInt(delegationTermTag):
      return ["delegation", decodeDelegationTerm(reader)];
    default:
      throw new Error(`unsupported canonical tag: ${tag}`);
  }
}

function decodeDelegationTerm(reader: CanonicalReader): CarrierDelegation {
  const length = readArrayHead(reader);
  if (length !== 9n && length !== 10n) throw new Error("malformed canonical delegation");

  const id = readUtf8Bytes(reader);
  const replica = readUtf8Bytes(reader);
  const issuer = bytesToBase64(readFixedBytes(reader, 32));
  const audience = bytesToBase64(readFixedBytes(reader, 32));
  const parentId = readOptionalUtf8Bytes(reader);
  const ops = readAtomNames(reader);
  const roles = readAtomNames(reader);
  const live = readBoolean(reader);
  const sig = bytesToBase64(readFixedBytes(reader, 64));
  const delegation: CarrierDelegation = {
    id,
    replica,
    issuer,
    audience,
    parent_id: parentId,
    ops,
    roles,
    live,
    sig,
  };

  // A lease epoch above 2^53-1 is refused here although Wire admits it up to 2^64-1: the term
  // carries it as a JSON number, which cannot hold it exactly. Deliberate fail-closed bound.
  if (length === 10n) {
    const [majorType, epoch] = readHead(reader);
    if (majorType !== 0 || epoch > maxJsonSafeInteger) {
      throw new Error("unsupported canonical delegation lease");
    }
    delegation.expires_epoch = Number(epoch);
  }

  return delegation;
}

function decodeTermArray(reader: CanonicalReader, length: bigint, depth: number): CarrierTerm[] {
  const elements: CarrierTerm[] = [];
  for (let i = 0n; i < length; i++) elements.push(decodeCarrierTerm(reader, depth));
  return elements;
}

function decodeTermMap(
  reader: CanonicalReader,
  length: bigint,
  depth: number,
): [CarrierTerm, CarrierTerm][] {
  const pairs: [CarrierTerm, CarrierTerm][] = [];
  let previousKey: Uint8Array | null = null;
  for (let i = 0n; i < length; i++) {
    const start = reader.offset;
    const key = decodeCarrierTerm(reader, depth);
    const encodedKey = reader.input.subarray(start, reader.offset);
    if (previousKey !== null && compareBytes(previousKey, encodedKey) >= 0) {
      throw new Error("non-canonical map key order");
    }
    previousKey = encodedKey;
    pairs.push([key, decodeCarrierTerm(reader, depth)]);
  }
  return pairs;
}

/** Delegation op/role names: strictly ascending in the encoder's `uniqueSorted` order. */
function readAtomNames(reader: CanonicalReader): string[] {
  const length = readArrayHead(reader);
  const names: string[] = [];
  for (let i = 0n; i < length; i++) {
    const [majorType, tag] = readHead(reader);
    if (majorType !== 6 || tag !== BigInt(atomTag)) throw new Error("malformed canonical atom");
    const name = readUtf8Bytes(reader);
    const previous = names[names.length - 1];
    if (previous !== undefined && !(previous < name)) {
      throw new Error("non-canonical delegation name order");
    }
    names.push(name);
  }
  return names;
}

function readOptionalUtf8Bytes(reader: CanonicalReader): string | null {
  if (peekByte(reader) !== 0xf6) return readUtf8Bytes(reader);
  reader.offset++;
  return null;
}

function readBoolean(reader: CanonicalReader): boolean {
  const value = readByte(reader);
  if (value === 0xf5) return true;
  if (value === 0xf4) return false;
  throw new Error("malformed canonical boolean");
}

function readArrayHead(reader: CanonicalReader): bigint {
  const [majorType, length] = readHead(reader);
  if (majorType !== 4) throw new Error("expected canonical array");
  return length;
}

function readFixedBytes(reader: CanonicalReader, length: number): Uint8Array {
  const [majorType, size] = readHead(reader);
  if (majorType !== 2 || size !== BigInt(length)) throw new Error("malformed canonical bytes");
  return readSlice(reader, size);
}

function readUtf8Bytes(reader: CanonicalReader): string {
  const [majorType, size] = readHead(reader);
  if (majorType !== 2) throw new Error("expected canonical byte string");
  return strictUtf8.decode(readSlice(reader, size));
}

/** One shortest-form CBOR head; additional info 28-31 (incl. indefinite) is refused. */
function readHead(reader: CanonicalReader): [number, bigint] {
  const initial = readByte(reader);
  const majorType = initial >> 5;
  const info = initial & 0x1f;
  if (info < 24) return [majorType, BigInt(info)];

  const width = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0;
  if (width === 0) throw new Error("unsupported canonical head");
  let value = 0n;
  for (let i = 0; i < width; i++) value = (value << 8n) | BigInt(readByte(reader));
  const floor = info === 24 ? 24n : 1n << BigInt(8 * (width / 2));
  if (value < floor) throw new Error("non-shortest canonical head");
  return [majorType, value];
}

function carrierInt(value: bigint): number | string {
  return value <= maxJsonSafeInteger ? Number(value) : value.toString();
}

function containerDepth(depth: number): number {
  if (depth <= 0) throw new Error("canonical term too deep");
  return depth - 1;
}

function readSlice(reader: CanonicalReader, length: bigint): Uint8Array {
  if (length > BigInt(reader.input.length - reader.offset)) {
    throw new Error("truncated canonical term");
  }
  const start = reader.offset;
  reader.offset += Number(length);
  return reader.input.subarray(start, reader.offset);
}

function peekByte(reader: CanonicalReader): number {
  const value = reader.input[reader.offset];
  if (value === undefined) throw new Error("truncated canonical term");
  return value;
}

function readByte(reader: CanonicalReader): number {
  const value = peekByte(reader);
  reader.offset++;
  return value;
}

// Row 286: the encoder spends the same container budget as the decoders (`maxTermDepth`, BEAM
// `@max_decode_depth`) and refuses on descent, so a hand-built, never-decoded frame fails with a
// typed error instead of a stack RangeError. No admitted term changes its canonical bytes.
function encodeCarrierTerm(term: CarrierTerm, depth: number = maxTermDepth): Uint8Array {
  const [tag] = term;

  switch (tag) {
    case "nil":
      return bytes(0xf6);
    case "bool":
      return bytes(term[1] ? 0xf5 : 0xf4);
    case "int":
      return encodeUint(term[1]);
    case "bin":
      return encodeBytes(requireCanonicalBase64Bytes(term[1]));
    case "atom":
      return encodeAtom(term[1]);
    case "list":
      return encodeArray(encodeChildren(term[1], depth));
    case "tuple":
      return encodeTagged(tupleTag, encodeArray(encodeChildren(term[1], depth)));
    case "map":
      return encodeMap(term[1], depth);
    case "mapset": {
      const elements = encodeChildren(term[1], depth).sort(compareBytes);
      for (let i = 1; i < elements.length; i++) {
        if (compareBytes(elements[i - 1]!, elements[i]!) === 0) {
          throw new Error("duplicate canonical mapset element");
        }
      }
      return encodeTagged(mapsetTag, encodeArray(elements));
    }
    case "delegation":
      return encodeDelegation(term[1]);
  }
}

function enterContainer(depth: number): number {
  if (depth <= 0) throw new Error("malformed carrier term depth");
  return depth - 1;
}

function encodeChildren(children: CarrierTerm[], depth: number): Uint8Array[] {
  const childDepth = enterContainer(depth);
  return children.map((child) => encodeCarrierTerm(child, childDepth));
}

function encodeDelegation(delegation: CarrierDelegation): Uint8Array {
  const fields = [
    encodeBinaryString(delegation.id),
    encodeBinaryString(delegation.replica),
    encodeBytes(requireCanonicalBase64Bytes(delegation.issuer, 32)),
    encodeBytes(requireCanonicalBase64Bytes(delegation.audience, 32)),
    delegation.parent_id === null ? bytes(0xf6) : encodeBinaryString(delegation.parent_id),
    encodeArray(uniqueSorted(delegation.ops).map(encodeAtom)),
    encodeArray(uniqueSorted(delegation.roles).map(encodeAtom)),
    bytes(delegation.live ? 0xf5 : 0xf4),
    encodeBytes(requireCanonicalBase64Bytes(delegation.sig, 64)),
  ];

  if (delegation.expires_epoch !== undefined && delegation.expires_epoch !== null) {
    fields.push(encodeUint(delegation.expires_epoch));
  }

  return encodeTagged(delegationTermTag, encodeArray(fields));
}

function encodeMap(pairs: [CarrierTerm, CarrierTerm][], depth: number): Uint8Array {
  const childDepth = enterContainer(depth);
  const encoded = pairs
    .map(([key, value]) => [encodeCarrierTerm(key, childDepth), encodeCarrierTerm(value, childDepth)] as const)
    .sort(([left], [right]) => compareBytes(left, right));

  for (let i = 1; i < encoded.length; i++) {
    if (compareBytes(encoded[i - 1]![0], encoded[i]![0]) === 0) {
      throw new Error("duplicate canonical map key");
    }
  }

  return concat(major(5, BigInt(encoded.length)), ...encoded.flatMap(([key, value]) => [key, value]));
}

function encodeCanonicalMap(pairs: [string, Uint8Array][]): Uint8Array {
  const encoded = pairs
    .map(([key, value]) => [encodeAtom(key), value] as const)
    .sort(([left], [right]) => compareBytes(left, right));

  return concat(major(5, BigInt(encoded.length)), ...encoded.flatMap(([key, value]) => [key, value]));
}

function encodeTagged(tag: number, encodedValue: Uint8Array): Uint8Array {
  return concat(major(6, BigInt(tag)), encodedValue);
}

function encodeArray(elements: Uint8Array[]): Uint8Array {
  return concat(major(4, BigInt(elements.length)), ...elements);
}

function encodeAtom(value: string): Uint8Array {
  return encodeTagged(atomTag, encodeBinaryString(value));
}

function encodeBinaryString(value: string): Uint8Array {
  return encodeBytes(textEncoder.encode(value));
}

function encodeBytes(value: Uint8Array): Uint8Array {
  return concat(major(2, BigInt(value.length)), value);
}

function encodeUint(value: number | string): Uint8Array {
  const parsed = parseUint(value);
  return major(0, parsed);
}

function parseUint(value: number | string): bigint {
  return parseCanonicalUint64(value);
}

function major(majorType: number, n: bigint): Uint8Array {
  if (n < 0n || n > uint64Max) throw new Error(`unsupported canonical integer: ${n}`);
  if (n < 24n) return bytes((majorType << 5) | Number(n));
  if (n < 256n) return bytes((majorType << 5) | 24, Number(n));
  if (n < 65_536n) return bytes((majorType << 5) | 25, Number(n >> 8n), Number(n & 0xffn));
  if (n < 4_294_967_296n) {
    return bytes(
      (majorType << 5) | 26,
      Number((n >> 24n) & 0xffn),
      Number((n >> 16n) & 0xffn),
      Number((n >> 8n) & 0xffn),
      Number(n & 0xffn),
    );
  }

  return bytes(
    (majorType << 5) | 27,
    Number((n >> 56n) & 0xffn),
    Number((n >> 48n) & 0xffn),
    Number((n >> 40n) & 0xffn),
    Number((n >> 32n) & 0xffn),
    Number((n >> 24n) & 0xffn),
    Number((n >> 16n) & 0xffn),
    Number((n >> 8n) & 0xffn),
    Number(n & 0xffn),
  );
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = left[i]! - right[i]!;
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function concat(...chunks: Uint8Array[]): Uint8Array {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;

  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }

  return out;
}

function base64ToBytes(value: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(value, "base64"));

  const atobFn = (globalThis as unknown as { atob?: (encoded: string) => string }).atob;
  if (!atobFn) throw new Error("base64 decoding unavailable");
  return Uint8Array.from(atobFn(value), (char) => char.charCodeAt(0));
}

/** Decode canonical standard Base64, refusing malformed text or an unexpected byte length. */
export function canonicalBase64Bytes(value: unknown, length?: number): Uint8Array | null {
  if (typeof value !== "string") return null;

  try {
    const decoded = base64ToBytes(value);
    if (bytesToBase64(decoded) !== value) return null;
    return length === undefined || decoded.length === length ? decoded : null;
  } catch {
    return null;
  }
}

function requireCanonicalBase64Bytes(value: unknown, length?: number): Uint8Array {
  const decoded = canonicalBase64Bytes(value, length);
  if (decoded === null) throw new Error("non-canonical base64");
  return decoded;
}

function canonicalEvidenceBytes(value: string): Uint8Array {
  const decoded = canonicalBase64Bytes(value, 32);
  if (decoded === null) throw new Error("non-canonical base64 evidence");
  return decoded;
}

function bytesToBase64Url(value: Uint8Array): string {
  return bytesToBase64(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function bytesToBase64(value: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(value).toString("base64");

  const btoaFn = (globalThis as unknown as { btoa?: (decoded: string) => string }).btoa;
  if (!btoaFn) throw new Error("base64 encoding unavailable");
  // Binary terms can exceed the browser's function-argument limit during round-trip validation.
  let binary = "";
  for (let offset = 0; offset < value.length; offset += 8192) {
    binary += String.fromCharCode(...value.subarray(offset, offset + 8192));
  }
  return btoaFn(binary);
}

function pubkeyBase64(value: string | Uint8Array): string {
  return typeof value === "string" ? value : bytesToBase64(value);
}

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

/**
 * Placeholder for semantic op authoring. Carrier-frame canonical byte/hash
 * parity exists above, but this interface cannot honestly encode a reducer-level
 * `OpCore` until it also carries the real Lattice body/cap term and signer flow.
 */
export const UnavailableCodec: CanonicalCodec = {
  encode(): Uint8Array {
    throw new Error(
      "semantic op authoring unavailable: build the real Lattice body/cap term and signer flow before using OpCore.",
    );
  },
  async hash(): Promise<string> {
    throw new Error("semantic op hashing unavailable for OpCore; use canonicalHash over canonical bytes.");
  },
};
