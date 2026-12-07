import { cmpHash } from "./op";
/** Index ops by id for O(1) lookup. */
export function index(ops) {
    const m = new Map();
    for (const o of ops)
        m.set(o.id, o);
    return m;
}
/**
 * Transitive causal ancestors of `id` (exclusive of `id`). Memoized in `cache`: every visited id
 * ends up cached. Iterative post-order walk, so chain length is not bounded by the call stack.
 */
export function ancestors(id, byId, cache = new Map()) {
    const root = cache.get(id);
    if (root)
        return root;
    const stack = [{ id, next: 0 }];
    const open = new Set([id]);
    while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        const deps = byId.get(frame.id)?.deps ?? [];
        let descended = false;
        while (frame.next < deps.length) {
            const d = deps[frame.next++];
            if (!cache.has(d) && !open.has(d)) {
                open.add(d);
                stack.push({ id: d, next: 0 });
                descended = true;
                break;
            }
        }
        if (descended)
            continue;
        const acc = new Set();
        for (const d of deps) {
            acc.add(d);
            const sub = cache.get(d);
            if (sub)
                for (const a of sub)
                    acc.add(a);
        }
        cache.set(frame.id, acc);
        open.delete(frame.id);
        stack.pop();
    }
    return cache.get(id);
}
/** Two ops are concurrent iff neither is an ancestor of the other. */
export function concurrent(a, b, byId, cache = new Map()) {
    return !ancestors(a, byId, cache).has(b) && !ancestors(b, byId, cache).has(a);
}
/**
 * Lamport depth = longest path from a root. Deterministic; used as the LWW clock.
 * A dep absent from `byId` (pruned/partial log) counts as −1 so an op whose deps
 * are all missing sits at height 0 — the same base as `dag.ex`.
 */
export function depth(id, byId, cache = new Map()) {
    const hit = cache.get(id);
    if (hit !== undefined)
        return hit;
    const op = byId.get(id);
    const ds = op ? op.deps : [];
    const d = ds.length
        ? Math.max(...ds.map((x) => (byId.has(x) ? depth(x, byId, cache) : -1))) + 1
        : 0;
    cache.set(id, d);
    return d;
}
/**
 * Canonical linear extension of the DAG: a deterministic topological sort with
 * ascending-hash tiebreak among ready ops. This is the same order the reducer
 * and byte-identical replay use, so scrubbing/replay is well-defined.
 */
export function canonicalOrder(ops, byId = index(ops)) {
    const incoming = new Map();
    const children = new Map();
    for (const o of ops) {
        incoming.set(o.id, 0);
        children.set(o.id, []);
    }
    for (const o of ops) {
        for (const d of o.deps) {
            if (!byId.has(d))
                continue; // dep outside this op set: treat as satisfied
            incoming.set(o.id, (incoming.get(o.id) ?? 0) + 1);
            children.get(d).push(o.id);
        }
    }
    // ready = incoming 0, ordered by ascending hash
    const ready = ops.filter((o) => (incoming.get(o.id) ?? 0) === 0).map((o) => o.id);
    const out = [];
    const cmp = (x, y) => cmpHash(byId.get(x).hash, byId.get(y).hash);
    ready.sort(cmp);
    while (ready.length) {
        const id = ready.shift();
        out.push(id);
        for (const c of children.get(id) ?? []) {
            incoming.set(c, (incoming.get(c) ?? 0) - 1);
            if ((incoming.get(c) ?? 0) === 0) {
                // insert keeping ascending-hash order
                const h = byId.get(c).hash;
                let i = 0;
                while (i < ready.length) {
                    const rid = ready[i];
                    if (rid === undefined || cmpHash(byId.get(rid).hash, h) >= 0)
                        break;
                    i++;
                }
                ready.splice(i, 0, c);
            }
        }
    }
    return out;
}
