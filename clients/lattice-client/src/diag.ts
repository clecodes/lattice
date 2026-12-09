// TEMPORARY diagnostic (row 611). Not for commit.
export type DiagEntry = {site: string; cls?: string | undefined; msg?: string | undefined; stack?: string | undefined; mem?: number; rss?: number; t: number; note?: string | undefined};
const g = globalThis as unknown as {__diag?: DiagEntry[]};
g.__diag ??= [];
export function diag(site: string, err?: unknown, note?: string): void {
  const e = err as {constructor?: {name?: string}; message?: string; stack?: string} | undefined;
  const m = process.memoryUsage();
  g.__diag!.push({site, cls: e?.constructor?.name, msg: e?.message === undefined ? undefined : String(e.message).slice(0, 300),
    stack: e?.stack === undefined ? undefined : String(e.stack).split("\n").slice(0, 6).join("\n"), mem: Math.round(m.heapUsed / 1048576), rss: Math.round(m.rss / 1048576), t: Date.now(), note});
  if (g.__diag!.length > 5000) g.__diag!.splice(0, 2500);
}
export function diagDump(): DiagEntry[] { return g.__diag!; }
export function diagReset(): void { g.__diag!.length = 0; }
