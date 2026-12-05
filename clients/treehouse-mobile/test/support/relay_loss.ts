import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  decodeCarrierOpFrame,
  liveTreehouseDelegations,
  observeTreehouse,
  treehouseCommandDecoders,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import type { CarrierRoute } from "@treetopdevs/lattice-shell-kit";
import { MemoryLocalDisk, openMemoryLocalStore } from "../../src/local/local_store";
import { openAppSession } from "../../src/native/app_session";
import type { AppSession } from "../../src/native/app_session";
import type { Group, TestIdentity } from "./group_fixture";
import { connectAs } from "./local_relay";
import type { LocalRelay } from "./local_relay";
import { nodeSqliteDb } from "./node_sqlite";
import type { NodeSqliteDb } from "./node_sqlite";

// Row 625 (relay loss, Core tier): shared by test/core/relay_reseed.test.mts and the runnable
// `demo:relay-loss`. A phone is the real app session (openAppSession over node:sqlite and the real feed link);
// the reference is an independent observer's own pull of the relay, judged by lattice-client's observeTreehouse.
// Nothing here prints or returns a seed.

/** What the observer reads from the relay: sorted ids per route and the judged facts a person would see. */
export interface RelaySnapshot {
  space: string[];
  thread: string[];
  posts: { author: string; text: string }[];
  members: string[];
  /** Thread delegation ids with whether the judge counts them live, sorted by id. */
  grants: [string, "live" | "not_live"][];
}

export interface Phone {
  app: AppSession;
  /** Sorted ids this phone's replica store holds for `replica`, read from its database. */
  held(replica: string): Promise<string[]>;
  close(): Promise<void>;
}

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(100);
  }
}

export async function advertised(identity: TestIdentity, route: CarrierRoute): Promise<string[]> {
  const client = await connectAs(identity, route);
  try {
    return [...(await client.advertise())].sort();
  } finally {
    client.close();
  }
}

async function pull(identity: TestIdentity, route: CarrierRoute): Promise<CarrierOpFrame[]> {
  const client = await connectAs(identity, route);
  try {
    return (await client.pull([])).map((frame) => decodeCarrierOpFrame(frame as never));
  } finally {
    client.close();
  }
}

export function routeFor(relay: LocalRelay, replica: string): CarrierRoute {
  const route = relay.routes.find((r) => r.replica === replica);
  if (!route) throw new Error("no route for replica");
  return route;
}

/** The observer's own pull of both routes, judged by observeTreehouse. */
export async function observe(observer: TestIdentity, group: Group, relay: LocalRelay): Promise<RelaySnapshot> {
  const spaceFrames = await pull(observer, routeFor(relay, group.space.replica));
  const threadFrames = await pull(observer, routeFor(relay, group.thread.replica));
  const space = observeTreehouse("Treehouse.Space", carrierOpsToSemanticOps(spaceFrames, {}, treehouseCommandDecoders("Treehouse.Space")));
  const thread = observeTreehouse("Treehouse.Thread", carrierOpsToSemanticOps(threadFrames, {}, treehouseCommandDecoders("Treehouse.Thread")));
  const live = new Set(liveTreehouseDelegations("Treehouse.Thread", threadFrames, group.thread.replica).map((d) => d.id));
  const grants = [...new Set(carrierDelegationsFromFrames(threadFrames).map((d) => d.id))]
    .sort()
    .map((id): [string, "live" | "not_live"] => [id, live.has(id) ? "live" : "not_live"]);
  const members = ((space.state as { members?: unknown[] }).members ?? []).map(String).sort();
  return {
    space: spaceFrames.map((f) => f.id).sort(),
    thread: threadFrames.map((f) => f.id).sort(),
    posts: (thread.posts as { author: string; text: unknown }[]).map((p) => ({ author: p.author, text: String(p.text) })),
    members,
    grants,
  };
}

function mobile(identity: TestIdentity) {
  return {
    realm: identity.realm,
    publicKey: identity.signer.publicKey,
    publicKeyBase64: identity.pubkey,
    fingerprint: identity.pubkey.replace(/[^A-Za-z0-9]/g, "").slice(0, 10),
    color: "#000000",
    source: "demo-seed" as const,
    signer: identity.signer as never,
  };
}

/** The real app session for `identity` on a fresh node:sqlite store under a temp directory, going online. */
export async function openRelayPhone(identity: TestIdentity, group: Group, relay: LocalRelay): Promise<Phone> {
  const root = mkdtempSync(join(tmpdir(), "treehouse-relay-loss-"));
  let db: NodeSqliteDb | null = null;
  const app = await openAppSession(
    {
      local: await openMemoryLocalStore(new MemoryLocalDisk()),
      clock: { now: () => Date.now() },
      openReplicaDb: async (name) => (db = nodeSqliteDb(join(root, name))),
      readLegacyProfiles: async () => null,
      link: { pollMs: 0 },
    },
    {
      identity: mobile(identity),
      routes: relay.routes.map((r) => ({
        ...r,
        product: r.replica === group.space.replica ? ("Treehouse.Space" as const) : ("Treehouse.Thread" as const),
      })),
    },
  );
  return {
    app,
    async held(replica) {
      if (!db) return [];
      const rows = await db.getAllAsync<{ id: string }>("SELECT id FROM frame WHERE replica = ?", replica);
      return rows.map((r) => r.id).sort();
    },
    async close() {
      try {
        await app.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

/** Every route of this phone's link is live (a redial after a relay restart has finished). */
export const allLive = (phone: Phone) => {
  const routes = phone.app.session.read().link.routes;
  return routes.length > 0 && routes.every((r) => r.connection === "live");
};
