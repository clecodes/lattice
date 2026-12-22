import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { observeRelay } from "./ceremony_harness";
import type { RelayObservation } from "./ceremony_harness";
import { buildGroup, identityFromSeed, testIdentity } from "./group_fixture";
import type { TestIdentity } from "./group_fixture";
import { connectAs, startLocalRelay } from "./local_relay";

// The loopback demo server (M1a.7): the local BEAM relay fixture plus the two HTTP routes the app's demo code
// fetches from the public demo relay, `/demo-endpoints.json` and `/demo-seed/<role>`, served on 127.0.0.1
// only. A dev build pointed here (EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN) posts to this relay and never to the
// public one. The two demo seeds (steward, neighbor) are random per process and are served only to the app, as the public demo
// relay serves its own; they are never printed or logged. `/relay-ids/<space|thread>` lists the relay's own
// advertised ids (through a separate carrier session), the reference for "on relay".
//
// Row 624 (M2 exit): `admit` adds public keys (a joiner's key and its transport realm, read from its join request)
// to the relay manifest, which is fixed at start (G-1), so a phone that joins through the app can dial this relay.
// With `observer`, an observer identity is admitted too and `observe(recipient)` pulls both logs over its own
// connection and judges them with lattice-client's observeTreehouse (ceremony_harness observeRelay).

export interface LoopbackDemo {
  origin: string;
  /** Row 632: kill -9 and boot the relay again on the same manifest and ports (admitted keys are forgotten). */
  restartRelay(): Promise<void>;
  /**
   * Row 625 (demo scaffolding): kill -9, rewrite both relay logs empty and boot the same manifest (same ports and
   * relay keys), so a phone's saved routes still reach it and "Check the relay's copy" finds it empty.
   */
  wipeRelay(): Promise<void>;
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
  /**
   * Row 632 (demo scaffolding): run the relay with demo admission and forward `POST /demo/admit` (at most 256
   * bytes) to its loopback admit endpoint, passing the status and body through. Without it, any POST is 405.
   */
  demoAdmission?: boolean;
  /** Row 644 (simulator pass): print one line per forwarded admit (time and status only, never the key). */
  logAdmits?: boolean;
}

const ADMIT_BODY_LIMIT = 256;

export async function startLoopbackDemo(opts: LoopbackDemoOptions = {}): Promise<LoopbackDemo> {
  // Row 763: the Space and Thread root is a separate random key whose seed is never served and which is no relay
  // realm. The published steward holds the admin and moderator roles by transfer; it admits the neighbor.
  const seeds = { steward: randomBytes(32), neighbor: randomBytes(32) };
  const root = identityFromSeed("demo-root", randomBytes(32));
  const steward = identityFromSeed("demo-steward", seeds.steward);
  const neighbor = identityFromSeed("demo-neighbor", seeds.neighbor);
  const group = await buildGroup({ identities: { admin: root, members: [] }, steward, stewardAdmits: [neighbor] });
  // The relay is seeded through the steward's host: the relay does structural delivery only.
  const relayGroup = { ...group, admin: steward };
  const observer = opts.observer ? testIdentity("observer") : null;
  // A key admitted by the manifest only: the relay checks its realm and public key at the hello, nothing else.
  const extra = (opts.admit ?? []).map((k) => ({ realm: k.realm, pubkey: k.pubkey }) as TestIdentity);
  const relay = await startLocalRelay(relayGroup, [steward, neighbor, ...(observer ? [observer] : []), ...extra], {
    demoAdmission: opts.demoAdmission === true,
  });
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
      relay_realms: [steward.realm, neighbor.realm],
      initial_ops: (label === "space" ? group.space : group.thread).frames.length,
    };
  };
  const manifest = {
    mode: "loopback",
    notice: opts.demoAdmission
      ? "Loopback demo relay for simulator runs, with demo admission: anyone on this machine can admit a key and get a copy of the demo group. Demo keys are public to this machine, and whoever runs it can read everything on it and withhold any of it."
      : "Loopback demo relay for simulator runs. Demo keys are public to this machine.",
    health: { livez: "", readyz: "" },
    participants: {
      steward: { realm: steward.realm, pubkey: steward.pubkey },
      neighbor: { realm: neighbor.realm, pubkey: neighbor.pubkey },
      root: { realm: root.realm, pubkey: root.pubkey },
    },
    endpoints: [endpoint("space"), endpoint("thread")],
    treehouse_routes: relay.routes,
  };

  const relayIds = async (label: "space" | "thread") => {
    const client = await connectAs(steward, routeOf(label));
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
    if (req.method === "POST" && path === "/demo/admit" && relay.admitOrigin)
      return void forwardAdmit(req, res, relay.admitOrigin, opts.logAdmits === true);
    if (req.method !== "GET") return send(405, { error: "method" });
    if (path === "/demo-endpoints.json") return send(200, manifest);
    const seed = /^\/demo-seed\/(steward|neighbor)$/.exec(path ?? "");
    if (seed) {
      const role = seed[1] as "steward" | "neighbor";
      return send(200, { realm: role === "steward" ? steward.realm : neighbor.realm, seedHex: seeds[role].toString("hex") });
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
    restartRelay: () => relay.restart(),
    wipeRelay: () => relay.wipeAndRestart(),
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

/** Forward one admit request to the relay's loopback admit endpoint; the status, body and retry-after pass through. */
function forwardAdmit(req: IncomingMessage, res: ServerResponse, admitOrigin: string, log = false): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let refused = false;
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > ADMIT_BODY_LIMIT && !refused) {
      refused = true;
      const tooLarge = JSON.stringify({ error: "too_large" });
      // React Native's fetch has no body stream, so the app reads a reply only when its length is announced.
      res.writeHead(413, { "content-type": "application/json", "cache-control": "no-store", "content-length": String(Buffer.byteLength(tooLarge)) });
      // The rest of the body is read and dropped, so the reply is not cut off by a reset.
      res.end(tooLarge);
    } else if (!refused) chunks.push(chunk);
  });
  req.on("end", () => {
    if (refused) return;
    void (async () => {
      let status = 502;
      let headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
      let body = JSON.stringify({ error: "relay" });
      try {
        const upstream = await fetch(`${admitOrigin}/demo/admit`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: Buffer.concat(chunks).toString("utf8"),
          signal: AbortSignal.timeout(10_000),
        });
        // The whole body is read before any header is sent, so a failed read is still a 502.
        const text = await upstream.text();
        status = upstream.status;
        headers = { "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store" };
        const retryAfter = upstream.headers.get("retry-after");
        if (retryAfter) headers["retry-after"] = retryAfter;
        body = text;
      } catch {
        // The 502 above.
      }
      if (log) console.log(`${new Date().toISOString()} ADMIT_FORWARDED status ${status}`);
      // Announced, as the app's bounded read on React Native (no body stream) requires.
      headers["content-length"] = String(Buffer.byteLength(body));
      res.writeHead(status, headers);
      res.end(body);
    })();
  });
}
