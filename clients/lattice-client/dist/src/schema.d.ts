import type { Op } from "./op";
export type CrdtKind = "lww" | "or_set" | "causal_list";
export type FieldSpec = {
    merge: CrdtKind;
    gatedBy?: string;
    default?: unknown;
} | {
    authority: string;
    default?: unknown;
};
export interface ReplicaSchema {
    /** e.g. "Township.Matter" — provenance of the schema, matched against the oracle. */
    name: string;
    fields: Record<string, FieldSpec>;
    /**
     * ADR 0007: commands whose validity carries the co-signed consent conjunct —
     * the TS mirror of the replica module's `command_op_status/2` callback.
     */
    consentCommands?: readonly string[];
}
export declare function isAuthorityField(spec: FieldSpec): spec is {
    authority: string;
};
/** The authority role gating writes to `field`, or null if the field is ungated. */
export declare function gatedBy(schema: ReplicaSchema, field: string): string | null;
/** The role name a field tracks the holder of, if it is an authority field. */
export declare function authorityRole(schema: ReplicaSchema, field: string): string | null;
/**
 * The effects of `op` that may reach a field of `schema`. An authority op moves a role holder and
 * nothing else, as in Elixir, where only commands write state: when the role it names is not a
 * declared role, for example an ordinary field, it has no effect.
 */
export declare function fieldEffects(schema: ReplicaSchema, op: Op): Op[];
/** Validate complete ordered effects before any capability or reduction work. */
export declare function validCommandEffects(schema: ReplicaSchema, op: Op): boolean;
