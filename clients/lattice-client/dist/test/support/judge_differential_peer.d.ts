import type { ReplicaSchema } from "../../src/index";
export declare function tree(value: unknown): unknown;
export declare const digest: (value: unknown) => string;
export declare const representation: {
    readonly holderKey: (role: string) => string;
    readonly keyBytes: 32;
};
export declare function projectState(schema: ReplicaSchema, state: Record<string, unknown>): Record<string, unknown>;
