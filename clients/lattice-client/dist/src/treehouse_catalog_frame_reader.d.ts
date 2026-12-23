import type { CarrierOpFrame } from "./carrier";
/**
 * The frame reader of catalog trust: `decodeCarrierOpFrame`, less any frame that holds an integer
 * above MAX_SAFE_INTEGER outside beacon metadata and `replace_catalog_v1` arguments. It is the
 * counterpart of `Treehouse.CatalogProductReader`, and catalog-trust outcomes depend on it: such a
 * history is `unsupported_cutoff` on both sides. A judge or a pull uses `decodeCarrierOpFrame`.
 */
export declare function decodeCatalogCarrierOpFrame(frame: unknown): CarrierOpFrame;
