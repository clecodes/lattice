import type { ReplicaSchema } from "../../src/index";
export declare function tree(value: unknown): unknown;
export declare const digest: (value: unknown) => string;
export declare function projectState(schema: ReplicaSchema, state: Record<string, unknown>): {
    digest: string;
    fields: Record<string, string>;
};
