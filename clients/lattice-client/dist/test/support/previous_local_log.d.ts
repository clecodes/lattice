/**
 * How the client before row 769 read a stored log and compared its ticks, copied from commit 48313907
 * (`local_log.ts` load, and the legacy arm of `authority.ts` successionRejectionReason). A log this
 * client writes must never make that comparison accept a succession this client refuses. Do not edit.
 */
export declare function previousLoad(raw: string): any[];
export declare function previousTickVerdict(claimed: any, acquires: {
    atTick?: any;
}[], heartbeats: {
    atTick: any;
}[], dormantTicks: any): "premature_succession" | undefined;
