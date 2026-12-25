import type { CarrierOpFrame, Op, TreehouseCommand } from "../../src/index";
export declare const threadHistory: () => Promise<{
    frames: CarrierOpFrame[];
    admit: (expiresEpoch?: number) => Promise<void>;
    /** Withdraws the member's grant. */
    revoke: (deps: string[]) => Promise<void>;
    beacon: (epoch: number, deps: string[]) => Promise<void>;
    recipient: string;
    /** The member's acceptance of an invitation in this history. */
    accept(invitation: string): Promise<string>;
    /** Hands the moderator role to the member. */
    transfer(deps: string[]): Promise<void>;
    add(command: TreehouseCommand, deps: string[], by?: "founder" | "member" | "intruder"): Promise<string>;
    ops(count?: number): Op[];
}>;
export declare const spaceHistory: () => Promise<{
    frames: CarrierOpFrame[];
    admit: (expiresEpoch?: number) => Promise<void>;
    /** Withdraws the member's grant. */
    revoke: (deps: string[]) => Promise<void>;
    beacon: (epoch: number, deps: string[]) => Promise<void>;
    recipient: string;
    /** The member's acceptance of an invitation in this history. */
    accept(invitation: string): Promise<string>;
    /** Hands the moderator role to the member. */
    transfer(deps: string[]): Promise<void>;
    add(command: TreehouseCommand, deps: string[], by?: "founder" | "member" | "intruder"): Promise<string>;
    ops(count?: number): Op[];
}>;
