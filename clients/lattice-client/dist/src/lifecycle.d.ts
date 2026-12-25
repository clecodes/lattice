import type { Op } from "./op";
import type { ReplicaSchema } from "./schema";
/**
 * True when `ops` hold a tombstone of `replica` authored by its bound root.
 *
 * Precondition: `ops` come from verified, dependency-closed frames. This checks no signature and no
 * dependency. Like the BEAM it reads no body, cap, structural error or quarantine verdict.
 */
export declare function replicaTombstoned(schema: ReplicaSchema, ops: Op[], replica: string): boolean;
