import type { CarrierOpFrame, Op, TreehouseCommand } from "../../src/index";
export declare function threadHistory(): Promise<{
    frames: CarrierOpFrame[];
    admit: () => Promise<void>;
    add(command: TreehouseCommand, deps: string[], by?: "founder" | "member" | "intruder"): Promise<string>;
    ops(count?: number): Op[];
}>;
