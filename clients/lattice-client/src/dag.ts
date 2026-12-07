import { cmpHash } from "./op";
import type { Op } from "./op";

/** Index ops by id for O(1) lookup. */
export function index(ops: Op[]): Map<string, Op> {
  const m = new Map<string, Op>();
  for (const o of ops) m.set(o.id, o);
  return m;
}

/** A dependency cycle in `byId`: malformed input that `ancestors` and `depth` refuse. */
export class DagCycleError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`dependency cycle through ${id}`);
    this.name = "DagCycleError";
    this.id = id;
  }
}

/**
 * Transitive causal ancestors of `id` (exclusive of `id`). Memoized in `cache`: every visited id
 * ends up cached with its complete set. Iterative post-order walk, so chain length is not bounded
 * by the call stack. A cache is valid only for the `byId` it was filled from; never reuse one
 * across different op sets. A dependency cycle is malformed input and throws (the recursive
 * predecessor overflowed the stack there); no cycle member is cached.
 */
export function ancestors(id: string, byId: Map<string, Op>, cache = new Map<string, Set<string>>()): Set<string> {
  const root = cache.get(id);
  if (root) return root;
  const stack: Array<{ id: string; next: number }> = [{ id, next: 0 }];
  const open = new Set<string>([id]);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    // Only an absent op is a root; a present op with malformed `deps` throws, as before.
    const op = byId.get(frame.id);
    const deps = op ? op.deps : [];
    let descended = false;
    while (frame.next < deps.length) {
      const d = deps[frame.next++]!;
      if (open.has(d)) throw new DagCycleError(d);
      if (!cache.has(d)) {
        open.add(d);
        stack.push({ id: d, next: 0 });
        descended = true;
        break;
      }
    }
    if (descended) continue;
    const acc = new Set<string>();
    for (const d of deps) {
      // A dependency already in `acc` came with its whole (complete, cached) closure.
      if (acc.has(d)) continue;
      acc.add(d);
      const sub = cache.get(d);
      if (sub) for (const a of sub) acc.add(a);
    }
    cache.set(frame.id, acc);
    open.delete(frame.id);
    stack.pop();
  }
  return cache.get(id)!;
}

/** Two ops are concurrent iff neither is an ancestor of the other. */
export function concurrent(a: string, b: string, byId: Map<string, Op>, cache = new Map<string, Set<string>>()): boolean {
  return !ancestors(a, byId, cache).has(b) && !ancestors(b, byId, cache).has(a);
}

/**
 * Lamport depth = longest path from a root. Deterministic; used as the LWW clock.
 * A dep absent from `byId` (pruned/partial log) counts as −1 so an op whose deps
 * are all missing sits at height 0 — the same base as `dag.ex`.
 */
export function depth(id: string, byId: Map<string, Op>, cache = new Map<string, number>()): number {
  const hit = cache.get(id);
  if (hit !== undefined) return hit;
  // Iterative post-order walk (no recursion per chain link); a cycle throws, as in `ancestors`.
  const stack: Array<{ id: string; next: number }> = [{ id, next: 0 }];
  const open = new Set<string>([id]);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const op = byId.get(frame.id);
    const ds = op ? op.deps : [];
    let descended = false;
    while (frame.next < ds.length) {
      const x = ds[frame.next++]!;
      if (!byId.has(x)) continue;
      if (open.has(x)) throw new DagCycleError(x);
      if (!cache.has(x)) {
        open.add(x);
        stack.push({ id: x, next: 0 });
        descended = true;
        break;
      }
    }
    if (descended) continue;
    let max = -1;
    for (const x of ds) {
      const h = byId.has(x) ? cache.get(x)! : -1;
      if (h > max) max = h;
    }
    cache.set(frame.id, ds.length ? max + 1 : 0);
    open.delete(frame.id);
    stack.pop();
  }
  return cache.get(id)!;
}

/**
 * Canonical linear extension of the DAG: a deterministic topological sort with
 * ascending-hash tiebreak among ready ops. This is the same order the reducer
 * and byte-identical replay use, so scrubbing/replay is well-defined.
 */
export function canonicalOrder(ops: Op[], byId = index(ops)): string[] {
  const incoming = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const o of ops) {
    incoming.set(o.id, 0);
    children.set(o.id, []);
  }
  for (const o of ops) {
    for (const d of o.deps) {
      if (!byId.has(d)) continue; // dep outside this op set: treat as satisfied
      incoming.set(o.id, (incoming.get(o.id) ?? 0) + 1);
      children.get(d)!.push(o.id);
    }
  }
  // ready = incoming 0, ordered by ascending hash
  const ready = ops.filter((o) => (incoming.get(o.id) ?? 0) === 0).map((o) => o.id);
  const out: string[] = [];
  const cmp = (x: string, y: string) => cmpHash(byId.get(x)!.hash, byId.get(y)!.hash);
  ready.sort(cmp);
  while (ready.length) {
    const id = ready.shift()!;
    out.push(id);
    for (const c of children.get(id) ?? []) {
      incoming.set(c, (incoming.get(c) ?? 0) - 1);
      if ((incoming.get(c) ?? 0) === 0) {
        // insert keeping ascending-hash order
        const h = byId.get(c)!.hash;
        let i = 0;
        while (i < ready.length) {
          const rid = ready[i];
          if (rid === undefined || cmpHash(byId.get(rid)!.hash, h) >= 0) break;
          i++;
        }
        ready.splice(i, 0, c);
      }
    }
  }
  return out;
}
