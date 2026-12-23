// Plan 690: ancestors() and depth() must not recurse per dependency link, must not re-merge a
// dependency already covered, must refuse cycles without caching a partial set, and
// analyzeAuthority must fill the caller's ancestor cache.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ancestors, DagCycleError, depth } from "../src/dag";
import { analyzeAuthority, canonicalOrder, carrierOpsToSemanticOps, decodeCarrierOpFrame, index, materialize, orSet, } from "../src/index";
function mk(id, deps) {
    return { id, hash: id, deps };
}
// The recursive predecessors from origin/main, verbatim, as the oracle for what each walk returns.
function reference(id, byId, cache = new Map()) {
    const hit = cache.get(id);
    if (hit)
        return hit;
    const acc = new Set();
    const op = byId.get(id);
    if (op) {
        for (const d of op.deps) {
            if (!acc.has(d)) {
                acc.add(d);
                for (const a of reference(d, byId, cache))
                    acc.add(a);
            }
        }
    }
    cache.set(id, acc);
    return acc;
}
function referenceDepth(id, byId, cache = new Map()) {
    const hit = cache.get(id);
    if (hit !== undefined)
        return hit;
    const op = byId.get(id);
    const ds = op ? op.deps : [];
    const d = ds.length
        ? Math.max(...ds.map((x) => (byId.has(x) ? referenceDepth(x, byId, cache) : -1))) + 1
        : 0;
    cache.set(id, d);
    return d;
}
// Linear chain at the replica rollover cap (4,000 ops).
{
    const n = 4000;
    const byId = new Map();
    for (let i = 0; i < n; i++)
        byId.set(`c${i}`, mk(`c${i}`, i === 0 ? [] : [`c${i - 1}`]));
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
    const byId = new Map();
    for (let i = 0; i < n; i++) {
        const deps = [i - 1, i - 2].filter((j) => j >= 0).map((j) => `d${j}`);
        byId.set(`d${i}`, mk(`d${i}`, deps));
    }
    const cache = new Map();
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
    const byId = new Map();
    for (let i = 0; i < n; i++) {
        const deps = [];
        for (let j = i - 1; j >= 0; j--)
            deps.push(`r${j}`);
        byId.set(`r${i}`, mk(`r${i}`, deps));
    }
    const add = Set.prototype.add;
    let adds = 0;
    let anc;
    Set.prototype.add = function (value) {
        adds++;
        return add.call(this, value);
    };
    try {
        anc = ancestors(`r${n - 1}`, byId);
    }
    finally {
        Set.prototype.add = add;
    }
    assert.equal(anc.size, n - 1);
    assert.ok(adds < n * n, `redundant deps took ${adds} set insertions for ${n} ops`);
}
// Cycles are malformed input: refuse them, and never cache a set for a cycle member.
{
    const cycles = [
        [["a"], [["a", ["a"]]]],
        [["a", "b", "c"], [["a", ["b"]], ["b", ["c"]], ["c", ["a"]]]],
        [["a", "b"], [["a", ["b", "c"]], ["b", ["a"]], ["c", []]]],
    ];
    for (const [members, edges] of cycles) {
        const byId = new Map(edges.map(([id, deps]) => [id, mk(id, deps)]));
        const cache = new Map();
        assert.throws(() => ancestors("a", byId, cache), DagCycleError);
        for (const id of members)
            assert.ok(!cache.has(id), `cycle member ${id} was cached`);
        for (const id of members)
            assert.throws(() => ancestors(id, byId, cache), DagCycleError);
        for (const id of members)
            assert.throws(() => depth(id, byId), DagCycleError);
    }
}
// A present op with a malformed dependency list is not a root: both walks throw TypeError.
{
    const byId = new Map([["a", { id: "a", hash: "a", deps: null }]]);
    assert.throws(() => ancestors("a", byId), TypeError);
    assert.throws(() => depth("a", byId), TypeError);
}
// Dependency lists that are not plain dense arrays read exactly as the recursive predecessors read
// them: `ancestors` through the iteration protocol, `depth` through `.map` (holes skipped, NaN
// from `Math.max`, NaN propagated to children). Same result, same iteration order, same throw.
{
    const outcome = (f) => {
        try {
            return { ok: f() };
        }
        catch (error) {
            return { error: error.constructor.name };
        }
    };
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [, "missing"];
    const shapes = [
        ["set deps", [["a", []], ["b", ["a"]], ["c", new Set(["b"])]]],
        ["string deps", [["a", []], ["b", "a"]]],
        ["sparse deps", [["a", sparse], ["b", ["a"]], ["z", []]]],
        ["hole then present", [["a", []], ["b", [, "a"]]]],
        ["set deps with length-free depth", [["a", []], ["b", new Set(["a"])], ["c", ["b"]]]],
    ];
    for (const [name, edges] of shapes) {
        const byId = new Map(edges.map(([id, deps]) => [id, mk(id, deps)]));
        for (const id of [...byId.keys()]) {
            const want = outcome(() => [...reference(id, byId)]);
            assert.deepEqual(outcome(() => [...ancestors(id, byId)]), want, `${name}: ancestors ${id}`);
            const wantDepth = outcome(() => referenceDepth(id, byId));
            const gotDepth = outcome(() => depth(id, byId));
            if ("ok" in wantDepth && "ok" in gotDepth) {
                assert.ok(Object.is(gotDepth.ok, wantDepth.ok), `${name}: depth ${id} is ${gotDepth.ok}, want ${wantDepth.ok}`);
            }
            else {
                assert.deepEqual(gotDepth, wantDepth, `${name}: depth ${id}`);
            }
        }
    }
}
// The same through materialize: an OR-set removal whose deps are a Set still observes the add,
// and a sparse dependency list keeps the LWW winner it had.
{
    const orSetSchema = { name: "Depth.SetDeps", fields: { tags: { merge: "or_set" } } };
    const add = { id: "a", hash: "a", deps: [], kind: "command", author: "alice", field: "tags", mutation: "add", value: "x" };
    const bridge = { id: "b", hash: "b", deps: ["a"], kind: "command", author: "alice", field: "tags", mutation: "add", value: "y" };
    const remove = { id: "c", hash: "c", deps: new Set(["b"]), kind: "command", author: "alice", field: "tags", mutation: "remove", value: "x" };
    assert.deepEqual(materialize(orSetSchema, [add, bridge, remove]).state.tags, ["y"]);
    const lwwSchema = { name: "Depth.Sparse", fields: { title: { merge: "lww" } } };
    // eslint-disable-next-line no-sparse-arrays
    const holed = [, "missing"];
    const a = { id: "a", hash: "a", deps: holed, kind: "command", author: "alice", field: "title", mutation: "write", value: "from a" };
    const z = { id: "z", hash: "z", deps: [], kind: "command", author: "alice", field: "title", mutation: "write", value: "from z" };
    assert.equal(materialize(lwwSchema, [a, z]).state.title, "from a");
}
// Differential check against the original recursive definition on random acyclic DAGs, with
// missing deps, duplicate deps, shuffled dep order, unknown roots and one shared cache.
{
    let seed = 690;
    const rand = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let round = 0; round < 25; round++) {
        const n = 20 + Math.floor(rand() * 60);
        const byId = new Map();
        for (let i = 0; i < n; i++) {
            const deps = [];
            const k = Math.floor(rand() * 5);
            for (let j = 0; j < k && i > 0; j++)
                deps.push(`g${Math.floor(rand() * i)}`);
            if (rand() < 0.2)
                deps.push(`missing${Math.floor(rand() * 3)}`);
            if (deps.length > 0 && rand() < 0.3)
                deps.push(deps[0]);
            deps.sort(() => rand() - 0.5);
            byId.set(`g${i}`, mk(`g${i}`, deps));
        }
        const ids = [...byId.keys(), "unknown"].sort(() => rand() - 0.5);
        const shared = new Map();
        const depthCache = new Map();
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
    const schema = { name: "Depth.Fixture", fields: { title: { merge: "lww" }, posts: { merge: "causal_list" } } };
    const n = 4000;
    const ops = [];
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
        });
    }
    const result = materialize(schema, ops);
    assert.equal(result.state.title, "tip");
    assert.equal(result.state.posts.length, n - 1);
}
// Counts cached ancestor sets (a Map entry whose key is one of `ids` and whose value is a Set) per
// Map while `run` executes: the ids stored with a Set more than once in any Map (a closure computed
// again), the peak number of cached ancestor ids live at once, the peak number of
// Maps holding any such entry at once, and the first Map to cache `firstKey` (with whether it was
// ever cleared). The Map prototype patches are installed inside the `try` and each one that took is
// restored in `finally`, so a failed installation or a failing `run` never leaks a patch.
function trackAncestorCaches(ids, firstKey, run) {
    const entries = new Map();
    let live = 0;
    let peak = 0;
    let peakMaps = 0;
    let firstCache;
    let firstCacheCleared = false;
    const stored = new Set();
    const repeated = [];
    const proto = Map.prototype;
    const originals = { set: proto.set, clear: proto.clear, delete: proto.delete };
    const tracked = (map, key) => {
        if (typeof key !== "string" || !ids.has(key))
            return undefined;
        const value = proto.get.call(map, key);
        return value instanceof Set ? value.size : undefined;
    };
    const drop = (map, size) => {
        const e = entries.get(map);
        e.count -= 1;
        e.size -= size;
        live -= size;
        if (e.count === 0)
            entries.delete(map);
    };
    const patches = {
        set(key, value) {
            const before = tracked(this, key);
            if (before !== undefined)
                drop(this, before);
            const result = originals.set.call(this, key, value);
            const after = tracked(this, key);
            if (after !== undefined) {
                if (stored.has(key))
                    repeated.push(key);
                else
                    stored.add(key);
                if (firstCache === undefined && key === firstKey)
                    firstCache = this;
                const e = entries.get(this) ?? { count: 0, size: 0 };
                e.count += 1;
                e.size += after;
                originals.set.call(entries, this, e);
                live += after;
                peak = Math.max(peak, live);
                peakMaps = Math.max(peakMaps, entries.size);
            }
            return result;
        },
        clear() {
            if (this === firstCache)
                firstCacheCleared = true;
            const e = entries.get(this);
            if (e !== undefined) {
                live -= e.size;
                entries.delete(this);
            }
            return originals.clear.call(this);
        },
        delete(key) {
            const before = tracked(this, key);
            if (before !== undefined)
                drop(this, before);
            return originals.delete.call(this, key);
        },
    };
    const installed = [];
    let result;
    try {
        for (const name of ["set", "clear", "delete"]) {
            proto[name] = patches[name];
            installed.push(name);
        }
        result = run();
    }
    finally {
        for (const name of installed)
            proto[name] = originals[name];
    }
    return { result, repeated, peak, peakMaps, firstCache, firstCacheCleared };
}
// The tracker leaves no patch behind when a later patch cannot be installed.
{
    const native = { set: Map.prototype.set, clear: Map.prototype.clear, delete: Map.prototype.delete };
    const descriptor = Object.getOwnPropertyDescriptor(Map.prototype, "delete");
    Object.defineProperty(Map.prototype, "delete", { ...descriptor, writable: false });
    try {
        assert.throws(() => trackAncestorCaches(new Set(), "", () => undefined), TypeError);
    }
    finally {
        Object.defineProperty(Map.prototype, "delete", descriptor);
    }
    assert.equal(Map.prototype.set, native.set);
    assert.equal(Map.prototype.clear, native.clear);
    assert.equal(Map.prototype.delete, native.delete);
}
// materialize holds one ancestor cache, filled by the judge and read by the OR-set reducer: no
// closure is computed twice, at most one Map holds cached ancestor sets at any moment, and at most
// one full chain closure of cached ancestor ids is live. This counts cached entries (deterministic), not heap bytes. The Map
// that first caches the beacon's ancestry (filled by analyzeAuthority) is materialize's own and is
// cleared.
{
    const schema = { name: "Depth.OrSet", fields: { tags: { merge: "or_set" }, posts: { merge: "causal_list" } } };
    const n = 400;
    const oid = (i) => `o${String(i).padStart(5, "0")}`;
    const ops = [];
    for (let i = 0; i < n; i++) {
        const base = { id: oid(i), hash: oid(i), deps: i === 0 ? [] : [oid(i - 1)], author: "alice" };
        if (i === 0)
            ops.push({ ...base, kind: "command", field: "tags", mutation: "add", value: "x" });
        else if (i === n - 2) {
            ops.push({ ...base, kind: "authority", field: "beacon", mutation: "write", value: 1, authority: { type: "beacon", epoch: 1 } });
        }
        else if (i === n - 1)
            ops.push({ ...base, kind: "command", field: "tags", mutation: "remove", value: "x" });
        else
            ops.push({ ...base, kind: "command", field: "posts", mutation: "append", value: i });
    }
    const run = trackAncestorCaches(new Set(ops.map((op) => op.id)), oid(n - 2), () => materialize(schema, ops));
    assert.deepEqual(run.result.state.tags, []);
    assert.deepEqual(run.result.quarantine, [oid(n - 2)]);
    assert.equal(run.result.quarantineReasons.get(oid(n - 2)), "unauthorized_beacon");
    assert.ok(run.firstCache !== undefined, "the authority pass cached the beacon's ancestry");
    assert.ok(run.firstCacheCleared, "the authority pass's ancestor cache is materialize's, and is released");
    assert.deepEqual(run.repeated, [], `${run.repeated.length} closures were computed again`);
    assert.equal(run.peakMaps, 1, `${run.peakMaps} ancestor caches were live at once`);
    const closure = (n * (n - 1)) / 2;
    assert.ok(run.peak <= closure, `peak live cached ancestor ids ${run.peak} exceeds one chain closure ${closure}`);
}
// The same with an application conflict policy, which walks ancestry after the quarantine pass:
// conflict resolution and the OR-set reducer read the same cache, which is released after both.
{
    const schema = { name: "PolicyFixture", fields: { events: { merge: "causal_list" }, tags: { merge: "or_set" } } };
    const n = 300;
    const oid = (i) => `p${String(i).padStart(5, "0")}`;
    const claim = (id, deps) => ({ id, hash: id, deps, author: "alice", kind: "command", command: "claim", field: "events", mutation: "append", value: { kind: "claim", key: "k", label: id } });
    const ops = [];
    for (let i = 0; i < n; i++) {
        const deps = i === 0 ? [] : [oid(i - 1)];
        if (i === 0)
            ops.push({ id: oid(i), hash: oid(i), deps, author: "alice", kind: "command", field: "tags", mutation: "add", value: "x" });
        else if (i === n - 2)
            ops.push(claim(oid(i), deps));
        else if (i === n - 1)
            ops.push({ id: oid(i), hash: oid(i), deps, author: "alice", kind: "command", field: "tags", mutation: "remove", value: "x" });
        else
            ops.push({ id: oid(i), hash: oid(i), deps, author: "alice", kind: "command", field: "events", mutation: "append", value: i });
    }
    ops.push(claim("q-independent", []));
    const run = trackAncestorCaches(new Set(ops.map((op) => op.id)), oid(n - 2), () => materialize(schema, ops));
    assert.deepEqual(run.result.state.tags, []);
    assert.deepEqual(run.result.quarantine, ["q-independent"]);
    assert.equal(run.result.quarantineReasons.get("q-independent"), "application_conflict");
    assert.ok(run.firstCacheCleared, "materialize released its judging ancestor cache");
    assert.equal(run.peakMaps, 1, `${run.peakMaps} ancestor caches were live at once`);
    assert.deepEqual(run.repeated, [], `${run.repeated.length} closures were computed again`);
}
// The whole materialize result equals an expectation that shares no code with the judge, and the
// OR-set tags also equal public orSet with a fresh index. Random acyclic DAGs over an or_set, an lww
// and a causal_list field; beacon ops make the judge fill its cache, and some rounds materialize a
// dependency-closed subset. No op has a genesis, so every beacon is unauthorized and every command
// is honored; ids ascend along dependencies, so canonical order is id order.
{
    let seed = 718;
    const rand = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const schema = { name: "Depth.RandomOrSet", fields: { tags: { merge: "or_set" }, title: { merge: "lww" }, posts: { merge: "causal_list" } } };
    let refusedSomewhere = false;
    let removedSomewhere = false;
    let survivedConcurrentRemove = false;
    for (let round = 0; round < 25; round++) {
        const n = 15 + Math.floor(rand() * 45);
        const ops = [];
        for (let i = 0; i < n; i++) {
            const id = `s${String(i).padStart(3, "0")}`;
            const deps = [];
            const k = i === 0 ? 0 : 1 + Math.floor(rand() * 2);
            for (let j = 0; j < k; j++) {
                const d = `s${String(Math.max(0, i - 1 - Math.floor(rand() * 6))).padStart(3, "0")}`;
                if (!deps.includes(d))
                    deps.push(d);
            }
            const base = { id, hash: id, deps, author: "alice" };
            const roll = rand();
            if (roll < 0.12) {
                ops.push({ ...base, kind: "authority", field: "beacon", mutation: "write", value: 1, authority: { type: "beacon", epoch: 1 } });
            }
            else if (roll < 0.22) {
                ops.push({ ...base, kind: "command", field: "title", mutation: "write", value: `t${i}` });
            }
            else if (roll < 0.32) {
                ops.push({ ...base, kind: "command", field: "posts", mutation: "append", value: i });
            }
            else {
                ops.push({ ...base, kind: "command", field: "tags", mutation: roll < 0.7 ? "add" : "remove", value: ["x", "y", "z"][Math.floor(rand() * 3)] });
            }
        }
        let included;
        if (round % 3 === 2) {
            included = new Set();
            for (const op of ops)
                if (op.deps.every((d) => included.has(d)) && rand() < 0.92)
                    included.add(op.id);
        }
        const run = trackAncestorCaches(new Set(ops.map((op) => op.id)), "", () => materialize(schema, ops, included));
        assert.deepEqual(run.repeated, [], `round ${round}: closures computed again`);
        const result = run.result;
        const byId = index(ops);
        const order = ops.filter((op) => included?.has(op.id) ?? true).map((op) => op.id);
        const beacons = order.filter((id) => byId.get(id).kind === "authority");
        const live = order.filter((id) => !beacons.includes(id)).map((id) => byId.get(id));
        const effects = live.filter((op) => op.field === "tags");
        refusedSomewhere ||= beacons.length > 0;
        const adds = effects.filter((op) => op.mutation === "add");
        const removes = effects.filter((op) => op.mutation === "remove");
        const surviving = new Set();
        for (const add of adds) {
            const sameValue = removes.filter((remove) => remove.value === add.value);
            if (sameValue.some((remove) => reference(remove.id, byId).has(add.id))) {
                removedSomewhere = true;
                continue;
            }
            if (sameValue.some((remove) => !reference(add.id, byId).has(remove.id)))
                survivedConcurrentRemove = true;
            surviving.add(add.value);
        }
        const tags = [...surviving].sort();
        const depthOf = (op) => referenceDepth(op.id, byId);
        // Stable sorts over id order: equal depths stay ordered by id.
        const byDepth = (field) => live.filter((op) => op.field === field).sort((a, b) => depthOf(a) - depthOf(b));
        const title = byDepth("title").at(-1);
        assert.deepEqual(result, {
            state: { tags, title: title?.value, posts: byDepth("posts").map((op) => op.value) },
            quarantine: beacons,
            quarantineReasons: new Map(beacons.map((id) => [id, "unauthorized_beacon"])),
            order,
            winners: { title: title?.id ?? null },
        }, `round ${round}: naive reference`);
        assert.deepEqual(orSet(effects, byId), tags, `round ${round}: public orSet`);
    }
    assert.ok(removedSomewhere, "no round removed a tag");
    assert.ok(refusedSomewhere, "no round refused a beacon");
    assert.ok(survivedConcurrentRemove, "no round kept an add concurrent with a remove of its value");
}
// Guard, not a fail-first test: it fails if ancestry is ever kept across calls by op id.
// Two op sets that reuse the same ids with different ancestry, one after the other: no ancestry
// carries over from the first.
{
    const schema = { name: "Depth.ReusedIds", fields: { tags: { merge: "or_set" } } };
    const opsWith = (removeDeps) => [
        { id: "a", hash: "a", deps: [], kind: "command", author: "alice", field: "tags", mutation: "add", value: "x" },
        { id: "b", hash: "b", deps: removeDeps, kind: "command", author: "alice", field: "tags", mutation: "remove", value: "x" },
    ];
    assert.deepEqual(materialize(schema, opsWith(["a"])).state.tags, []);
    assert.deepEqual(materialize(schema, opsWith([])).state.tags, ["x"]);
    assert.deepEqual(materialize(schema, opsWith(["a"])).state.tags, []);
}
// Guard, not a fail-first test: it fails if the index goes back to `export *`.
// The cache-bound OR-set entry point stays internal: a caller could pair a cache with another op set.
assert.equal("orSetWith" in (await import("../src/index")), false);
// analyzeAuthority fills a caller-supplied ancestor cache (beacon and transfer paths) and decides
// exactly what a default-cache run decides.
{
    const here = dirname(fileURLToPath(import.meta.url));
    const project = (a) => JSON.stringify({
        honored: [...a.honoredWrites].sort(),
        quarantined: [...a.quarantinedWrites].sort(),
        reasons: [...a.quarantineReasons].sort(),
        acquires: [...a.acquiresByRole].sort(),
    }, (_key, item) => typeof item === "bigint" ? { bigint: item.toString() } : item);
    const cases = [
        ["township_beacon_unauthorized.json", "beacon"],
        ["township_authority_double_transfer.json", "transfer"],
    ];
    for (const [file, type] of cases) {
        const vec = JSON.parse(readFileSync(join(here, "vectors", file), "utf8"));
        const frames = vec.oracleCarrierOps.map((f) => decodeCarrierOpFrame(f));
        const ops = carrierOpsToSemanticOps(frames, vec.realmByPubkey);
        const byId = index(ops);
        const included = new Set(ops.map((op) => op.id));
        const order = canonicalOrder(ops, byId);
        const replica = ops.find((op) => op.replica !== undefined)?.replica;
        const targets = ops.filter((op) => op.kind === "authority" && op.authority?.type === type);
        assert.ok(targets.length > 0, `${file} has a ${type} op`);
        const cache = new Map();
        const cached = analyzeAuthority(vec.schema, ops, included, order, byId, replica, cache);
        for (const target of targets)
            assert.ok(cache.has(target.id), `${file}: ${type} ${target.id} cached`);
        assert.equal(project(cached), project(analyzeAuthority(vec.schema, ops, included, order, byId, replica)));
    }
}
console.log("dag_depth ok");
