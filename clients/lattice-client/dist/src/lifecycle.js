import { authoritySecurity } from "./materialize";
/**
 * True when `ops` hold a tombstone of `replica` authored by its bound root.
 *
 * Precondition: `ops` come from verified, dependency-closed frames. This checks no signature and no
 * dependency. Like the BEAM it reads no body, cap, structural error or quarantine verdict.
 */
export function replicaTombstoned(schema, ops, replica) {
    const tombstones = ops.filter((op) => op.kind === "tombstone" && op.replica === replica);
    if (tombstones.length === 0)
        return false;
    const { root } = authoritySecurity(schema, ops, replica);
    if (root === null)
        return false;
    return tombstones.some((op) => op.authorPubkey === undefined
        ? op.author === root.realm : op.authorPubkey === root.pubkey);
}
