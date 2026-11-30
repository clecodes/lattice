import assert from "node:assert/strict";
import { test } from "node:test";

// M2.2: the offer's routes are validated by the shell (this app), with exactly one route per scoped replica.
// Reference: the Tauri shell's routesForOffer rule (one route per replica in scope, none other) and the
// route alphabet's schemes (ws on loopback only).

const KEY = Buffer.alloc(32, 7).toString("base64");
const SPACE = "replica:treehouse:space:aaaa";
const T1 = "replica:treehouse:thread:bbbb";
const T2 = "replica:treehouse:thread:cccc";
const route = (replica: string, url = "ws://127.0.0.1:4000/carrier") => ({ replica, url, expectedPeerRealm: "relay-a", expectedPeerPubkey: KEY });

test("exactly one route per scoped replica", async () => {
  const { routesForOffer, offerRoute } = await import("../../src/session/ceremony/offer_routes");
  const routes = routesForOffer([route(T2), route(SPACE), route(T1)], { space: SPACE, threads: [T1, T2] });
  assert.deepEqual(routes.map((r) => r.replica), [SPACE, T1, T2], "scope order: Space first, then Threads");
  assert.deepEqual(offerRoute({ ...routes[0]!, extra: "x" } as never), route(SPACE));
});

test("ws only on loopback", async () => {
  const { routesForOffer } = await import("../../src/session/ceremony/offer_routes");
  assert.throws(() => routesForOffer([route(SPACE, "ws://relay.example.org/carrier")], { space: SPACE, threads: [] }), /invalid_route/);
  assert.equal(routesForOffer([route(SPACE, "wss://relay.example.org/carrier")], { space: SPACE, threads: [] }).length, 1);
  assert.equal(routesForOffer([route(SPACE, "ws://localhost:9/carrier")], { space: SPACE, threads: [] }).length, 1);
});

test("extra or missing route refuses route_replica_mismatch", async () => {
  const { routesForOffer } = await import("../../src/session/ceremony/offer_routes");
  assert.throws(() => routesForOffer([route(SPACE)], { space: SPACE, threads: [T1] }), /route_replica_mismatch/, "missing");
  assert.throws(() => routesForOffer([route(SPACE), route(T1), route(T2)], { space: SPACE, threads: [T1] }), /route_replica_mismatch/, "extra");
  assert.throws(() => routesForOffer([route(SPACE), route(T1), route(T1)], { space: SPACE, threads: [T1] }), /route_replica_mismatch/, "repeated");
  assert.throws(() => routesForOffer([], { space: SPACE, threads: [] }), /route_replica_mismatch/, "empty");
  assert.throws(() => routesForOffer([route(T1), route(T1.replace("thread", "space"))], { space: T1, threads: [] }), /route_replica_mismatch/, "a Thread as the Space");
});

test("the default joiner realm is m- and 12 hex characters of the key's SHA-256", async () => {
  const { defaultJoinerRealm, validateJoinerRealm } = await import("../../src/session/ceremony/offer_routes");
  const { createHash } = await import("node:crypto");
  const realm = defaultJoinerRealm(KEY);
  assert.equal(realm, `m-${createHash("sha256").update(Buffer.alloc(32, 7)).digest("hex").slice(0, 12)}`);
  assert.equal(validateJoinerRealm(realm), realm);
});
