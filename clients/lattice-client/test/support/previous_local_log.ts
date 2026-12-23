/**
 * How the client before row 769 read a stored log and compared its ticks, copied from commit 48313907
 * (`local_log.ts` load, and the legacy arm of `authority.ts` successionRejectionReason). A log this
 * client writes must never make that comparison accept a succession this client refuses. Do not edit.
 */
export function previousLoad(raw: string): any[] {
  const ops = JSON.parse(raw) as unknown;
  if (!Array.isArray(ops)) throw new Error("local op log is not an array");
  return ops;
}

export function previousTickVerdict(claimed: any, acquires: { atTick?: any }[], heartbeats: { atTick: any }[], dormantTicks: any) {
  const lastActive = Math.max(
    0,
    ...acquires.flatMap((acquire) => acquire.atTick !== undefined ? [acquire.atTick] : []),
    ...heartbeats.map((heartbeat) => heartbeat.atTick),
  );
  return claimed < lastActive + dormantTicks ? "premature_succession" : undefined;
}
