import type { CarrierDelegation, CarrierOpFrame, CarrierTerm } from "./carrier";
import type { Verifier } from "./identity";
import type { Op, WitnessedBeaconClaimEvidence, WitnessedRecoveryPolicyEvidence, WitnessedSuccessionClaimEvidence } from "./op";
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
export declare const canonicalSuite = "lattice-cbor-v1";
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
export declare function canonicalBytesForCarrierOp(frame: CarrierOpFrame, depthBudget?: number): Uint8Array;
/** Hash canonical signed bytes to the Lattice op id format. */
export declare function canonicalHash(bytes: Uint8Array): Promise<string>;
export declare function verifyCarrierOpHash(frame: CarrierOpFrame): Promise<boolean>;
export declare function verifyCarrierOp(frame: CarrierOpFrame, verifier: Verifier): Promise<CarrierOpVerification>;
/**
 * Plan 190: refuse any atom name or delegation op/role name outside the closed wire
 * vocabulary. Walks the raw carrier term grammar, so it never needs a decoded term and
 * ignores malformed shapes (the decoders own those), except that an atom term's arity and
 * name type are checked here: the BEAM refuses the whole batch for a malformed atom term.
 */
export declare function assertWireVocabularyTerm(term: unknown, depth?: number): void;
/** Whether `authorCarrierOp` refused because the signed frame would be over the relay's limit. */
export declare function isCarrierOpTooLarge(error: unknown): boolean;
export declare function authorCarrierOp(input: AuthorCarrierOpInput): Promise<CarrierOpFrame>;
/**
 * BEAM `Delegation.valid_sig?/1`: the id is the hash of the content and the issuer signed it. The
 * audience may have any length, as it may there; authoring still requires a key.
 */
export declare function carrierDelegationSelfConsistent(delegation: CarrierDelegation): boolean;
export declare function canonicalBytesForCarrierDelegation(delegation: CarrierDelegationCore): Uint8Array;
/** Canonical policy-id preimage shared with `Lattice.Authority.SuccessionCertificate`. */
export declare function canonicalBytesForWitnessedRecoveryPolicy(policy: WitnessedRecoveryPolicyEvidence): Uint8Array;
/** Construct the exact five-field authoring claim before witnesses sign it.
 * Received claims remain exact evidence and are never normalized by verification.
 */
export declare function createWitnessedBeaconClaim(replica: string, epoch: number, author: string, deps: readonly string[]): WitnessedBeaconClaimEvidence;
/** Canonical preimage for the exact author and frontier authorized by beacon witnesses. */
export declare function canonicalBytesForWitnessedBeaconClaim(claim: WitnessedBeaconClaimEvidence): Uint8Array;
/** Canonical witness-signature payload shared with the BEAM certificate verifier. */
export declare function canonicalBytesForWitnessedSuccessionClaim(claim: WitnessedSuccessionClaimEvidence): Uint8Array;
/** Canonical storage-locator preimage for one public succession witness artifact. */
export declare function canonicalBytesForWitnessedSuccessionArtifactId(claim: WitnessedSuccessionClaimEvidence, witness: string): Uint8Array;
export declare function authorCarrierDelegation(input: AuthorCarrierDelegationInput): Promise<CarrierDelegation>;
/** Encode the existing closed carrier term grammar without an op envelope. */
export declare function canonicalBytesForCarrierTerm(term: CarrierTerm): Uint8Array;
/**
 * Row 237: the carrier JSON term `Lattice.Carrier.Wire` would emit for the same value, derived
 * by decoding this module's own signing bytes. Map pair, mapset element, and delegation
 * op/role order plus the int representation therefore cannot drift from the encoder.
 */
export declare function canonicalCarrierTerm(term: CarrierTerm): CarrierTerm;
/**
 * Strictly decode one `lattice-cbor-v1` carrier term: shortest heads, no indefinite lengths,
 * only the four Lattice tags, strictly ascending map keys and mapset elements, and no trailing
 * bytes. Grammar only; the wire vocabulary stays with `assertWireVocabularyTerm`.
 */
export declare function carrierTermFromCanonicalBytes(input: Uint8Array): CarrierTerm;
export declare const maxTermDepth = 64;
/** Decode canonical standard Base64, refusing malformed text or an unexpected byte length. */
export declare function canonicalBase64Bytes(value: unknown, length?: number): Uint8Array | null;
/**
 * Placeholder for semantic op authoring. Carrier-frame canonical byte/hash
 * parity exists above, but this interface cannot honestly encode a reducer-level
 * `OpCore` until it also carries the real Lattice body/cap term and signer flow.
 */
export declare const UnavailableCodec: CanonicalCodec;
