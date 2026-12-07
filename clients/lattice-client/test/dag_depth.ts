// Plan 690: ancestors() must not recurse per dependency link.
import assert from "node:assert/strict";
import { ancestors } from "../src/dag";
import type { Op } from "../src/op";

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

console.log("dag_depth ok");
