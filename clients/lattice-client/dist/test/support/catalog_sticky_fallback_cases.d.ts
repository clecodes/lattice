import type { InstalledTreehouseCatalogTrustV1, TreehouseCatalogEvidencePage } from "../../src/treehouse_catalog_trust";
export type StickyFallbackCase = {
    name: string;
    installed: InstalledTreehouseCatalogTrustV1;
    incoming: TreehouseCatalogEvidencePage;
    expectedKind: string;
    expectedReason: string | null;
    role: "step" | "reopen" | "original" | "control";
    /** Step only: the replica whose history the step page completes. */
    completingReplica?: string;
    /** Control only: the two fork siblings, one of which the route conflict names. */
    siblingIds?: string[];
};
export declare const stickyFallbackExpected: {
    trustRevision: number;
    historyGeneration: number;
};
export declare function stickyFallbackCases(): Promise<StickyFallbackCase[]>;
type OrderedInput = {
    installed: InstalledTreehouseCatalogTrustV1;
    incoming: TreehouseCatalogEvidencePage;
};
/** The delivery-order reversal used by native_catalog_resolver_peer.ts, on a copy. */
export declare function reverseOrder<T extends OrderedInput>(value: T): T;
export {};
