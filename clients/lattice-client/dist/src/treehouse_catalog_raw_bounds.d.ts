export declare const CATALOG_RAW_NODE_LIMIT: number;
export declare const CATALOG_RAW_STRING_LIMIT: number;
/** Row 286: the encode budget that authenticates a frame admitted by these raw bounds. */
export declare const catalogRawObservationMaxDepth = 65;
export declare const CATALOG_RAW_EVIDENCE_DEPTH_LIMIT: number;
export declare function withinCatalogRawHistoriesBounds(histories: unknown): boolean;
export declare function withinCatalogRawEvidenceBounds(value: unknown): boolean;
export declare function withinCatalogRawObservationBounds(frame: unknown): boolean;
