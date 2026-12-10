import type { ReplicaSchema } from "../../src/index";
interface ProjectedState {
    field: Record<string, unknown>;
    holder: Record<string, unknown>;
}
export declare class ProjectionError extends Error {
}
export declare function tree(value: unknown): unknown;
export declare const digest: (value: unknown) => string;
export declare const representation: {
    readonly holderRole: (authority: string) => string;
    readonly keyBytes: 32;
};
export declare function projectState(schema: ReplicaSchema, state: Record<string, unknown>): ProjectedState;
export {};
