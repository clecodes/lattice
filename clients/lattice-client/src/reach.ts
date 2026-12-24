// Internal to the judge (not exported from index.ts): causal-past membership without building one
// Set per op. `materialize` indexes its own ancestor cache; every other cache keeps the `ancestors`
// Sets, so callers of the exported judge functions see no change.
import { ancestors, DagCycleError } from "./dag";
import type { Op } from "./op";

interface Index {
  byId: Map<string, Op>;
  /** id -> bit position, for every id seen as a dependency (present in `byId` or not). */
  slots: Map<string, number>;
  /** id -> bitset of its causal past; an id is here only once its whole past is. */
  past: Map<string, Uint32Array>;
}

const indexes = new WeakMap<Map<string, Set<string>>, Index>();

/** Answer `pastOf` over this cache from bitsets. Valid for this `byId` only. */
export function indexAncestors(cache: Map<string, Set<string>>, byId: Map<string, Op>): void {
  indexes.set(cache, { byId, slots: new Map(), past: new Map() });
}

/**
 * `ancestors(id, byId, cache).has`, computed at the call so that a cycle or malformed `deps` throws
 * here exactly as it does there.
 */
export function pastOf(id: string, byId: Map<string, Op>, cache: Map<string, Set<string>>): (ancestor: string) => boolean {
  const index = indexes.get(cache);
  const known = cache.get(id);
  if (known !== undefined || index === undefined || index.byId !== byId) {
    const set = known ?? ancestors(id, byId, cache);
    return (ancestor) => set.has(ancestor);
  }
  const bits = closure(id, index);
  return (ancestor) => {
    const slot = index.slots.get(ancestor);
    return slot !== undefined && ((bits[slot >>> 5] ?? 0) & (1 << (slot & 31))) !== 0;
  };
}

/** The walk of `ancestors` (same order, same throws), accumulating bits instead of a Set. */
function closure(id: string, { byId, slots, past }: Index): Uint32Array {
  const root = past.get(id);
  if (root) return root;
  const depsOf = (at: string): readonly string[] => {
    const op = byId.get(at);
    if (!op) return [];
    return Array.isArray(op.deps) ? op.deps : [...op.deps];
  };
  const slotOf = (at: string): number => {
    let slot = slots.get(at);
    if (slot === undefined) slots.set(at, slot = slots.size);
    return slot;
  };
  const stack: Array<{ id: string; deps: readonly string[]; next: number }> = [{ id, deps: depsOf(id), next: 0 }];
  const open = new Set<string>([id]);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const deps = frame.deps;
    let descended = false;
    while (frame.next < deps.length) {
      const d = deps[frame.next++]!;
      if (open.has(d)) throw new DagCycleError(d);
      if (!past.has(d)) {
        open.add(d);
        stack.push({ id: d, deps: depsOf(d), next: 0 });
        descended = true;
        break;
      }
    }
    if (descended) continue;
    let words = 0;
    for (const d of deps) words = Math.max(words, (slotOf(d) >>> 5) + 1, past.get(d)!.length);
    const acc = new Uint32Array(words);
    for (const d of deps) {
      const slot = slotOf(d);
      acc[slot >>> 5]! |= 1 << (slot & 31);
      const sub = past.get(d)!;
      for (let i = 0; i < sub.length; i++) acc[i]! |= sub[i]!;
    }
    past.set(frame.id, acc);
    open.delete(frame.id);
    stack.pop();
  }
  return past.get(id)!;
}
