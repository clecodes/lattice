import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { observeRelay } from "./ceremony_harness";
import type { RelayObservation } from "./ceremony_harness";
import { buildGroup, identityFromSeed, testIdentity } from "./group_fixture";
import type { TestIdentity } from "./group_fixture";
import { connectAs, startLocalRelay } from "./local_relay";

// The loopback demo server (M1a.7): the local BEAM relay fixture plus the two HTTP routes the app's demo code
// fetches from the public demo relay, `/demo-endpoints.json` and `/demo-seed/<role>`, served on 127.0.0.1
// only. A dev build pointed here (EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN) posts to this relay and never to the
// public one. The two demo seeds are random per process and are served only to the app, as the public demo
// relay serves its own; they are never printed or logged. `/relay-ids/<space|thread>` lists the relay's own
// advertised ids (through a separate carrier session), the reference for "on relay".
//
// Row 624 (M2 exit): `admit` adds public keys (a joiner's key and its transport realm, read from its join request)
// to the relay manifest, which is fixed at start (G-1), so a phone that joins through the app can dial this relay.
// With `observer`, an observer identity is admitted too and `observe(recipient)` pulls both logs over its own
// connection and judges them with lattice-client's observeTreehouse (ceremony_harness observeRelay).

export interface LoopbackDemo {
  origin: string;
  relayIds(label: "space" | "thread"): Promise<string[]>;
  /** With `observer`: the relay log for `recipient`, pulled independently and judged by observeTreehouse. */
  observe(recipient: string): Promise<RelayObservation>;
  stop(): Promise<void>;
}

export interface LoopbackDemoOptions {
  port?: number;
  /** Extra keys the relay manifest admits (realm and public key only; no seed). */
  admit?: { realm: string; pubkey: string }[];
  observer?: boolean;
}

export async function startLoopbackDemo(opts: LoopbackDemoOptions = {}): Promise<LoopbackDemo> {
  const seeds = { founder: randomBytes(32), neighbor: randomBytes(32) };
  const founder = identityFromSeed("demo-founder", seeds.founder);
  const neighbor = identityFromSeed("demo-neighbor", seeds.neighbor);
  const group = await buildGroup({ identities: { admin: founder, members: [neighbor] } });
  const observer = opts.observer ? testIdentity("observer") : null;
  // A key admitted by the manifest only: the relay checks its realm and public key at the hello, nothing else.
  const extra = (opts.admit ?? []).map((k) => ({ realm: k.realm, pubkey: k.pubkey }) as TestIdentity);
  const relay = await startLocalRelay(group, [founder, neighbor, ...(observer ? [observer] : []), ...extra]);
  const routeOf = (label: "space" | "thread") =>
    relay.routes.find((r) => r.replica === (label === "space" ? group.space : group.thread).replica)!;

  const endpoint = (label: "space" | "thread") => {
    const route = routeOf(label);
    return {
      name: `treehouse-${label}`,
      product: label === "space" ? "Treehouse.Space" : "Treehouse.Thread",
      replica: route.replica,
      ws_url: route.url,
      peer_realm: route.expectedPeerRealm,
      peer_pubkey: route.expectedPeerPubkey,
      relay_realms: [founder.realm, neighbor.realm],
      initial_ops: (label === "space" ? group.space : group.thread).frames.length,
    };
  };
  const manifest = {
    mode: "loopback",
    notice: "Loopback demo relay for simulator runs. Demo keys are public to this machine.",
    manifest_path: "",
    health: { livez: "", readyz: "" },
    participants: {
      founder: { realm: founder.realm, pubkey: founder.pubkey, seed_file: "" },
      neighbor: { realm: neighbor.realm, pubkey: neighbor.pubkey, seed_file: "" },
    },
    endpoints: [endpoint("space"), endpoint("thread")],
    treehouse_routes: relay.routes,
  };

  const relayIds = async (label: "space" | "thread") => {
    const client = await connectAs(founder, routeOf(label));
    try {
      return [...(await client.advertise())].sort();
    } finally {
      client.close();
    }
  };

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "GET") return send(405, { error: "method" });
    if (path === "/demo-endpoints.json") return send(200, manifest);
    const seed = /^\/demo-seed\/(founder|neighbor)$/.exec(path ?? "");
    if (seed) {
      const role = seed[1] as "founder" | "neighbor";
      return send(200, { realm: role === "founder" ? founder.realm : neighbor.realm, seedHex: seeds[role].toString("hex") });
    }
    const ids = /^\/relay-ids\/(space|thread)$/.exec(path ?? "");
    if (ids)
      return void relayIds(ids[1] as "space" | "thread").then(
        (list) => send(200, { ids: list }),
        () => send(502, { error: "relay" }),
      );
    send(404, { error: "not_found" });
  });
  // A failed bind (the port is taken) leaves the caller no stop(), so the relay started above is killed here.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  }).catch(async (error: unknown) => {
    await relay.kill().catch(() => undefined);
    throw error;
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    relayIds,
    async observe(recipient) {
      if (!observer) throw new Error("started without an observer");
      return observeRelay({ group, relay, observer }, recipient);
    },
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await relay.kill();
    },
  };
}
