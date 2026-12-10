const g = globalThis;
g.__diag ??= [];
export function diag(site, err, note) {
    const e = err;
    const m = process.memoryUsage();
    g.__diag.push({ site, cls: e?.constructor?.name, msg: e?.message === undefined ? undefined : String(e.message).slice(0, 300),
        stack: e?.stack === undefined ? undefined : String(e.stack).split("\n").slice(0, 6).join("\n"), mem: Math.round(m.heapUsed / 1048576), rss: Math.round(m.rss / 1048576), t: Date.now(), note });
    if (g.__diag.length > 5000)
        g.__diag.splice(0, 2500);
}
export function diagDump() { return g.__diag; }
export function diagReset() { g.__diag.length = 0; }
