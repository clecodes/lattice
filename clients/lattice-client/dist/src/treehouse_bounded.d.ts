import type { CarrierOpSigner } from "./codec";
import type { CarrierOpFrame } from "./carrier";
import type { ContinuationProfile } from "./continuation";
import type { TreehouseInitialization } from "./treehouse";
import type { CatalogBootstrap } from "./treehouse_catalog_codec";
export type TreehouseSpaceFamily = "legacy" | "bounded" | "unsupported";
/** The root's capability set is final at birth; the pin adds none. */
export declare const treehouseBoundedGenesisOps: readonly string[];
/** Legacy replicas keep their old grammar; only the exact bounded Space grammar is "bounded". */
export declare function treehouseSpaceFamily(replica: string): TreehouseSpaceFamily;
/** Pure root-only preparation of a bounded-family Space. Returned pending frames are not persisted. */
export declare function prepareTreehouseBoundedSpaceCreation(input: {
    replica: string;
    name: string;
    signer: CarrierOpSigner;
    retained?: CarrierOpFrame[];
}): Promise<{
    replica: string;
    profile: "bounded_root_only";
    status: TreehouseInitialization;
    pending: CarrierOpFrame[];
}>;
/** Prepare a bounded Thread with an independent root and reviewed continuation/beacon pin.
 * The root signer and profile are supplied by the custody/setup owner; this helper creates no keys.
 * The caller persists these frames and the separately signed Space reference together.
 */
export declare function prepareTreehouseBoundedThreadCreation(input: {
    replica: string;
    title: string;
    signer: CarrierOpSigner;
    spaceRoot: string | Uint8Array;
    nominee: string | Uint8Array;
    witnesses: (string | Uint8Array)[];
    threshold: number;
    maxLeaseEpochs: number;
}): Promise<{
    replica: string;
    pending: CarrierOpFrame[];
}>;
export type TreehouseContinuationPin = {
    configured: false;
} | {
    configured: true;
    profileGenesis: string;
    profileId: string;
    profile: ContinuationProfile;
    root: string;
};
/**
 * The selected pin of a complete, already-authenticated Space history. This does not verify
 * signatures; callers that need authentication use the verified authoring and review functions.
 */
export declare function treehouseContinuationPin(frames: CarrierOpFrame[]): TreehouseContinuationPin;
export interface TreehouseContinuationPinInput {
    frames: CarrierOpFrame[];
    signer: CarrierOpSigner;
    nominee: string | Uint8Array;
    witnesses: (string | Uint8Array)[];
    threshold: number;
    maxLeaseEpochs: number;
}
/** One root-signed pin: an empty, non-live delegation carrying the `__continuation__` profile. */
export declare function authorTreehouseContinuationPin(input: TreehouseContinuationPinInput): Promise<CarrierOpFrame>;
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
export declare function authorTreehouseContinuationAndBeaconPin(input: TreehouseContinuationPinInput): Promise<CarrierOpFrame>;
export type TreehouseCatalogBindingReview = {
    ok: true;
    record: CatalogBootstrap;
    sha256: string;
    lines: {
        field: string;
        value: string;
    }[];
} | {
    ok: false;
    reason: "malformed_payload" | "payload_digest_mismatch" | "wrong_space" | "not_root" | "not_bounded_space" | "binding_key_reuse" | "continuation_not_configured" | "binding_mismatch" | "catalog_bootstrap_exists";
};
/** Strict review of a ceremony `binding-payload.json` against the Space it will be signed into. */
export declare function reviewTreehouseCatalogBindingPayload(input: {
    payloadText: string;
    replica: string;
    frames: CarrierOpFrame[];
    rootPublicKey: string;
}): Promise<TreehouseCatalogBindingReview>;
/** The root's one-time catalog bootstrap command, depending on the sorted frontier (hence the pin). */
export declare function authorTreehouseCatalogBootstrap(input: {
    frames: CarrierOpFrame[];
    signer: CarrierOpSigner;
    record: CatalogBootstrap;
}): Promise<CarrierOpFrame>;
