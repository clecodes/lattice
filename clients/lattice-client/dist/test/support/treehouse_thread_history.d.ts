import type { CarrierOpFrame, Op, TreehouseCommand } from "../../src/index";
/** `dormantTicks` arms a succession policy that names the member as the moderator successor. */
export declare const threadHistory: (dormantTicks?: number) => Promise<{
    frames: CarrierOpFrame[];
    admit: (expiresEpoch?: number) => Promise<void>;
    /** Withdraws the member's grant. */
    revoke: (deps: string[]) => Promise<void>;
    beacon: (epoch: number, deps: string[]) => Promise<void>;
    heartbeat: (atTick: number, deps: string[], by?: "founder" | "member") => Promise<void>;
    /** The member claims the moderator role under the genesis succession policy. */
    succeed(atTick: number, deps: string[]): Promise<void>;
    /** The member hands the role back under its succession delegation (needs `succeed` first). */
    handBack(deps: string[]): Promise<void>;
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
    heartbeat: (atTick: number, deps: string[], by?: "founder" | "member") => Promise<void>;
    /** The member claims the moderator role under the genesis succession policy. */
    succeed(atTick: number, deps: string[]): Promise<void>;
    /** The member hands the role back under its succession delegation (needs `succeed` first). */
    handBack(deps: string[]): Promise<void>;
    recipient: string;
    /** The member's acceptance of an invitation in this history. */
    accept(invitation: string): Promise<string>;
    /** Hands the moderator role to the member. */
    transfer(deps: string[]): Promise<void>;
    add(command: TreehouseCommand, deps: string[], by?: "founder" | "member" | "intruder"): Promise<string>;
    ops(count?: number): Op[];
}>;
