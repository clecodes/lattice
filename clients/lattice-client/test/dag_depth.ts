// Plan 690: ancestors() and depth() must not recurse per dependency link, must not re-merge a
// dependency already covered, must refuse cycles without caching a partial set, and
// analyzeAuthority must fill the caller's ancestor cache.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ancestors, DagCycleError, depth } from "../src/dag";
import {
  analyzeAuthority,
  canonicalOrder,
  carrierOpsToSemanticOps,
  decodeCarrierOpFrame,
  index,
  materialize,
} from "../src/index";
import type { CarrierOpFrame, Op, ReplicaSchema } from "../src/index";

function mk(id: string, deps: string[]): Op {
  return { id, hash: id, deps } as unknown as Op;
}

// Linear chain at the replica rollover cap (4,000 ops).
{
  const n = 4000;
  const byId = new Map<string, Op>();
  for (let i = 0; i < n; i++) byId.set(`c${i}`, mk(`c${i}`, i === 0 ? [] : [`c${i - 1}`]));
  const t0 = performance.now();
  const anc = ancestors(`c${n - 1}`, byId);
  const ms = performance.now() - t0;
  assert.equal(anc.size, n - 1);
  assert.ok(!anc.has(`c${n - 1}`));
  assert.ok(anc.has("c0"));
  console.log(`linear ${n}: ${ms.toFixed(0)} ms, heapUsed ${(process.memoryUsage().heapUsed / 1e6).toFixed(0)} MB`);
  assert.equal(depth(`c${n - 1}`, byId), n - 1);
}

// Diamond-heavy DAG: each op depends on the previous two.
{
  const n = 2000;
  const byId = new Map<string, Op>();
  for (let i = 0; i < n; i++) {
    const deps = [i - 1, i - 2].filter((j) => j >= 0).map((j) => `d${j}`);
    byId.set(`d${i}`, mk(`d${i}`, deps));
  }
  const cache = new Map<string, Set<string>>();
  const anc = ancestors(`d${n - 1}`, byId, cache);
  assert.equal(anc.size, n - 1);
  assert.equal(cache.size, n);
  assert.equal(ancestors("d10", byId, cache).size, 10);
}

// Redundant dependencies: every op lists every earlier op, newest first. A dependency already
// covered by an earlier dependency's closure is not merged again, so set insertions stay
// quadratic (the size of the answer), not cubic. This holds only for newest-first listing:
// oldest-first listing is still cubic (as on the recursive predecessor), because merging out of
// listed order would change the returned set's iteration order. That is a row 657 follow-up.
{
  const n = 300;
  const byId = new Map<string, Op>();
  for (let i = 0; i < n; i++) {
    const deps: string[] = [];
    for (let j = i - 1; j >= 0; j--) deps.push(`r${j}`);
    byId.set(`r${i}`, mk(`r${i}`, deps));
  }
  const add = Set.prototype.add;
  let adds = 0;
  let anc: Set<string>;
  Set.prototype.add = function (this: Set<unknown>, value: unknown) {
    adds++;
    return add.call(this, value);
  } as typeof Set.prototype.add;
  try {
    anc = ancestors(`r${n - 1}`, byId);
  } finally {
    Set.prototype.add = add;
  }
  assert.equal(anc.size, n - 1);
  assert.ok(adds < n * n, `redundant deps took ${adds} set insertions for ${n} ops`);
}

// Cycles are malformed input: refuse them, and never cache a set for a cycle member.
{
  const cycles: Array<[string[], Array<[string, string[]]>]> = [
    [["a"], [["a", ["a"]]]],
    [["a", "b", "c"], [["a", ["b"]], ["b", ["c"]], ["c", ["a"]]]],
    [["a", "b"], [["a", ["b", "c"]], ["b", ["a"]], ["c", []]]],
  ];
  for (const [members, edges] of cycles) {
    const byId = new Map(edges.map(([id, deps]) => [id, mk(id, deps)] as const));
    const cache = new Map<string, Set<string>>();
    assert.throws(() => ancestors("a", byId, cache), DagCycleError);
    for (const id of members) assert.ok(!cache.has(id), `cycle member ${id} was cached`);
    for (const id of members) assert.throws(() => ancestors(id, byId, cache), DagCycleError);
    for (const id of members) assert.throws(() => depth(id, byId), DagCycleError);
  }
}

// A present op with a malformed dependency list is not a root: both walks throw TypeError.
{
  const byId = new Map<string, Op>([["a", { id: "a", hash: "a", deps: null } as unknown as Op]]);
  assert.throws(() => ancestors("a", byId), TypeError);
  assert.throws(() => depth("a", byId), TypeError);
}

// Differential check against the original recursive definition on random acyclic DAGs, with
// missing deps, duplicate deps, shuffled dep order, unknown roots and one shared cache.
{
  function reference(id: string, byId: Map<string, Op>, cache = new Map<string, Set<string>>()): Set<string> {
    const hit = cache.get(id);
    if (hit) return hit;
    const acc = new Set<string>();
    const op = byId.get(id);
    if (op) {
      for (const d of op.deps) {
        if (!acc.has(d)) {
          acc.add(d);
          for (const a of reference(d, byId, cache)) acc.add(a);
        }
      }
    }
    cache.set(id, acc);
    return acc;
  }
  function referenceDepth(id: string, byId: Map<string, Op>): number {
    const op = byId.get(id);
    const ds = op ? op.deps : [];
    return ds.length ? Math.max(...ds.map((x) => (byId.has(x) ? referenceDepth(x, byId) : -1))) + 1 : 0;
  }
  let seed = 690;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let round = 0; round < 25; round++) {
    const n = 20 + Math.floor(rand() * 60);
    const byId = new Map<string, Op>();
    for (let i = 0; i < n; i++) {
      const deps: string[] = [];
      const k = Math.floor(rand() * 5);
      for (let j = 0; j < k && i > 0; j++) deps.push(`g${Math.floor(rand() * i)}`);
      if (rand() < 0.2) deps.push(`missing${Math.floor(rand() * 3)}`);
      if (deps.length > 0 && rand() < 0.3) deps.push(deps[0]!);
      deps.sort(() => rand() - 0.5);
      byId.set(`g${i}`, mk(`g${i}`, deps));
    }
    const ids = [...byId.keys(), "unknown"].sort(() => rand() - 0.5);
    const shared = new Map<string, Set<string>>();
    const depthCache = new Map<string, number>();
    for (const id of ids) {
      const want = [...reference(id, byId)].sort();
      assert.deepEqual([...ancestors(id, byId)].sort(), want, `fresh cache ${id}`);
      assert.deepEqual([...ancestors(id, byId, shared)].sort(), want, `shared cache ${id}`);
      assert.equal(depth(id, byId, depthCache), referenceDepth(id, byId), `depth ${id}`);
    }
  }
}

// materialize on a 4,000-op chain with an LWW write at the tip must not overflow the stack.
{
  const schema: ReplicaSchema = { name: "Depth.Fixture", fields: { title: { merge: "lww" }, posts: { merge: "causal_list" } } };
  const n = 4000;
  const ops: Op[] = [];
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    ops.push({
      id: `m${String(i).padStart(5, "0")}`,
      hash: `m${String(i).padStart(5, "0")}`,
      deps: i === 0 ? [] : [`m${String(i - 1).padStart(5, "0")}`],
      kind: "command",
      author: "alice",
      field: last ? "title" : "posts",
      mutation: last ? "write" : "append",
      value: last ? "tip" : i,
    } as Op);
  }
  const result = materialize(schema, ops);
  assert.equal(result.state.title, "tip");
  assert.equal((result.state.posts as unknown[]).length, n - 1);
}

// materialize must not hold the authority pass's ancestor sets while the OR-set reducer builds its
// own: with a beacon (walked by analyzeAuthority) and an observed OR-set removal at the tip of a
// chain, at most one full chain closure of cached ancestor ids is live at any moment. This counts
// cached entries (deterministic), not heap bytes. The cache holding the beacon's ancestry (filled
// by analyzeAuthority) must be materialize's own, released before any other cache is filled.
{
  const schema: ReplicaSchema = { name: "Depth.OrSet", fields: { tags: { merge: "or_set" }, posts: { merge: "causal_list" } } };
  const n = 400;
  const oid = (i: number) => `o${String(i).padStart(5, "0")}`;
  const ops: Op[] = [];
  for (let i = 0; i < n; i++) {
    const base = { id: oid(i), hash: oid(i), deps: i === 0 ? [] : [oid(i - 1)], author: "alice" };
    if (i === 0) ops.push({ ...base, kind: "command", field: "tags", mutation: "add", value: "x" } as Op);
    else if (i === n - 2) {
      ops.push({ ...base, kind: "authority", field: "beacon", mutation: "write", value: 1, authority: { type: "beacon", epoch: 1 } } as unknown as Op);
    } else if (i === n - 1) ops.push({ ...base, kind: "command", field: "tags", mutation: "remove", value: "x" } as Op);
    else ops.push({ ...base, kind: "command", field: "posts", mutation: "append", value: i } as Op);
  }
  const ids = new Set(ops.map((op) => op.id));
  const liveByMap = new Map<Map<unknown, unknown>, number>();
  let live = 0;
  let peak = 0;
  const cleared = new Set<Map<unknown, unknown>>();
  let beaconCache: Map<unknown, unknown> | undefined;
  let beaconCacheReleasedFirst: boolean | undefined;
  const set = Map.prototype.set;
  const clear = Map.prototype.clear;
  const del = Map.prototype.delete;
  Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    if (typeof key === "string" && ids.has(key) && value instanceof Set && !this.has(key)) {
      if (beaconCache === undefined && key === oid(n - 2)) beaconCache = this;
      if (beaconCache !== undefined && this !== beaconCache && beaconCacheReleasedFirst === undefined) {
        beaconCacheReleasedFirst = cleared.has(beaconCache);
      }
      liveByMap.set(this, (liveByMap.get(this) ?? 0) + value.size);
      live += value.size;
      if (live > peak) peak = live;
    }
    return set.call(this, key, value);
  } as typeof Map.prototype.set;
  Map.prototype.clear = function (this: Map<unknown, unknown>) {
    cleared.add(this);
    live -= liveByMap.get(this) ?? 0;
    liveByMap.delete(this);
    return clear.call(this);
  };
  Map.prototype.delete = function (this: Map<unknown, unknown>, key: unknown) {
    const value = this.get(key);
    if (liveByMap.has(this) && typeof key === "string" && ids.has(key) && value instanceof Set) {
      liveByMap.set(this, liveByMap.get(this)! - value.size);
      live -= value.size;
    }
    return del.call(this, key);
  };
  let result: ReturnType<typeof materialize>;
  try {
    result = materialize(schema, ops);
  } finally {
    Map.prototype.set = set;
    Map.prototype.clear = clear;
    Map.prototype.delete = del;
  }
  assert.deepEqual(result.state.tags, []);
  assert.ok(beaconCache !== undefined, "the authority pass cached the beacon's ancestry");
  assert.equal(beaconCacheReleasedFirst, true, "the authority pass's ancestor cache is materialize's, released before reduction");
  assert.deepEqual(result.quarantine, [oid(n - 2)]);
  const closure = (n * (n - 1)) / 2;
  assert.ok(peak <= closure, `peak live cached ancestor ids ${peak} exceeds one chain closure ${closure}`);
}

// analyzeAuthority fills a caller-supplied ancestor cache (beacon and transfer paths) and decides
// exactly what a default-cache run decides.
{
  const here = dirname(fileURLToPath(import.meta.url));
  type Vector = { schema: ReplicaSchema; oracleCarrierOps: unknown[]; realmByPubkey: Record<string, string> };
  const project = (a: ReturnType<typeof analyzeAuthority>) => JSON.stringify({
    honored: [...a.honoredWrites].sort(),
    quarantined: [...a.quarantinedWrites].sort(),
    reasons: [...a.quarantineReasons].sort(),
    acquires: [...a.acquiresByRole].sort(),
  });
  const cases: Array<[string, "beacon" | "transfer"]> = [
    ["township_beacon_unauthorized.json", "beacon"],
    ["township_authority_double_transfer.json", "transfer"],
  ];
  for (const [file, type] of cases) {
    const vec = JSON.parse(readFileSync(join(here, "vectors", file), "utf8")) as Vector;
    const frames = vec.oracleCarrierOps.map((f) => decodeCarrierOpFrame(f as CarrierOpFrame));
    const ops = carrierOpsToSemanticOps(frames, vec.realmByPubkey);
    const byId = index(ops);
    const included = new Set(ops.map((op) => op.id));
    const order = canonicalOrder(ops, byId);
    const replica = ops.find((op) => op.replica !== undefined)?.replica;
    const targets = ops.filter((op) => op.kind === "authority" && op.authority?.type === type);
    assert.ok(targets.length > 0, `${file} has a ${type} op`);
    const cache = new Map<string, Set<string>>();
    const cached = analyzeAuthority(vec.schema, ops, included, order, byId, replica, cache);
    for (const target of targets) assert.ok(cache.has(target.id), `${file}: ${type} ${target.id} cached`);
    assert.equal(project(cached), project(analyzeAuthority(vec.schema, ops, included, order, byId, replica)));
  }
}

console.log("dag_depth ok");
