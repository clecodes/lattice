import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  bindTownshipReplica,
  carrierOpsToSemanticOps,
  decodeCarrierOpFrame,
  observeTreehouse,
  treehouseCommandDecoders,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import { demoTransportRealm } from "../../src/demo/admission";
import { createDemoOwnKey } from "../../src/demo/own_key";
import type { DemoOwnKey } from "../../src/demo/own_key";
import { createDemoStartGroup, holdInReplicaStore, startBinds } from "../../src/demo/start_group";
import type { LocalStore, SavedRoute } from "../../src/local/local_store";
import type { AppSession } from "../../src/native/app_session";
import { keychainCustody } from "../../src/native/keychain_custody";
import type { KeychainCustody } from "../../src/native/keychain_custody";
import { createAdminCeremony } from "../../src/session/ceremony/admin_saga";
import { JOINER_CEREMONY_ID } from "../../src/session/ceremony/types";
import { systemClock } from "../../src/session/memory/clock";
import type { RelayLink } from "../../src/session/ports";
import { launchStage } from "../../src/ui/onboarding_view";
import type { LaunchStage } from "../../src/ui/onboarding_view";
import type { StartGroupPort } from "../../src/ui/start_group_view";
import { faultyKeys, faultyLocal, FaultPlan, PhoneDisks } from "./ceremony_harness";
import type { AdminPhone } from "./ceremony_harness";
import { buildGroup, identityFromSeed } from "./group_fixture";
import type { Group, TestIdentity } from "./group_fixture";
import { connectAs, startLocalRelay } from "./local_relay";
import type { LocalRelay } from "./local_relay";
import { nodeSqliteDb } from "./node_sqlite";

// Row 641 (demo scaffolding; Core tier, loopback only): a local `scripts/demo_relay_node.exs` relay with demo
// admission and the demo slot pool, and the phones that start a group on it. The relay's manifest lists only the
// fixture group's admin (its "founder seed"); every other key gets onto the relay by admitting itself. Seeds stay
// inside closures and are never printed.

export interface DemoSlotsEnv {
  /** The manifest's fixture group: only its admin is listed in the manifest. */
  group: Group;
  relay: LocalRelay;
  admitOrigin: string;
  slotsDir: string;
  /** The `DEMO_SLOTS_READY <claimed>/<total>` line at boot, or null without slots. */
  slotsReady: string | null;
  /** The claims the relay committed: {slot, replica, root, product}. */
  claims(): { slot: number; replica: string; root: string; product: string }[];
  stop(): Promise<void>;
}

/**
 * A demo relay with admission and (unless `slots: false`) slots. `preclaim: n` writes n claims for fresh keys into
 * claims.json before the boot; their slot directories do not exist, so the relay prints DEMO_SLOT_DOWN for them and
 * they stay claimed.
 */
export async function startDemoSlotsEnv(opts: { preclaim?: number; slots?: boolean } = {}): Promise<DemoSlotsEnv> {
  const group = await buildGroup({ members: 0 });
  const root = mkdtempSync(join(tmpdir(), "treehouse-slots-"));
  const slotsDir = join(root, "slots");
  mkdirSync(slotsDir);
  const preclaim = opts.preclaim ?? 0;
  if (preclaim > 0) {
    const claims = [];
    for (let slot = 1; slot <= preclaim; slot++) {
      const pub = ed25519.getPublicKey(randomBytes(32));
      const product = slot % 2 === 1 ? "space" : "thread";
      const replica = await bindTownshipReplica(
        `replica:treehouse:${product}:${randomBytes(32).toString("base64url")}#authority:bounded-continuation-v1`,
        pub,
      );
      claims.push({ slot, replica, root: Buffer.from(pub).toString("base64"), product });
    }
    writeFileSync(join(slotsDir, "claims.json"), JSON.stringify({ version: 1, claims }));
  }
  let relay: LocalRelay;
  try {
    relay = await startLocalRelay(group, [group.admin], { demoAdmission: true, ...(opts.slots === false ? {} : { demoSlots: { dir: slotsDir } }) });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    group,
    relay,
    admitOrigin: relay.admitOrigin!,
    slotsDir,
    slotsReady: relay.slotsReady,
    claims() {
      try {
        return (JSON.parse(readFileSync(join(slotsDir, "claims.json"), "utf8")) as { claims: ReturnType<DemoSlotsEnv["claims"]> }).claims;
      } catch {
        return [];
      }
    },
    async stop() {
      try {
        await relay.kill();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

/** The durable state of one founder phone across relaunches: key store, LocalStore disk and replica files. */
export class FounderDisks {
  readonly phone = new PhoneDisks();
  readonly dir = mkdtempSync(join(tmpdir(), "treehouse-founder-"));
  /** This phone's key, fixed, so a relaunch reads the same key back. */
  readonly seed = Uint8Array.from(randomBytes(32));
  get publicKey(): string {
    return identityFromSeed("unused", this.seed).pubkey;
  }
  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export interface FounderPhone {
  disks: FounderDisks;
  fault: FaultPlan;
  local: LocalStore;
  custody: KeychainCustody;
  ownKey: DemoOwnKey;
  startGroup: StartGroupPort;
  /** As composition.tsx connectDemoOwnKey: the launch stage, and the saved Group opened through ownKey.openGroup. */
  launch(): Promise<{ stage: LaunchStage; app: AppSession | null }>;
  app(): AppSession | null;
  close(): Promise<void>;
}

/**
 * One launch of a founder phone as the demo's "This phone's key" choice builds it: device-key custody wrapped by
 * ownKey.custody, the own-key app deps with `chainedThreadGrants`, the start port, replica stores on node:sqlite
 * files, and the LocalStore on a memory disk whose writes go through `fault` (each start record write is tagged
 * with its step).
 */
export async function founderPhone(env: Pick<DemoSlotsEnv, "admitOrigin">, disks: FounderDisks, fault = new FaultPlan()): Promise<FounderPhone> {
  const handles: { close(): void }[] = [];
  const local = faultyLocal(disks.phone.local, fault);
  const deps = {
    local,
    clock: systemClock,
    openReplicaDb: async (name: string) => {
      fault.check();
      const db = nodeSqliteDb(join(disks.dir, name));
      handles.push(db);
      return db;
    },
    readLegacyProfiles: async () => null,
    link: { pollMs: 0 },
    chainedThreadGrants: true,
  };
  const ownKey = createDemoOwnKey({ origin: env.admitOrigin, deps, readmitIntervalMs: 0 });
  const custody = ownKey.custody(keychainCustody(faultyKeys(disks.phone.keys, fault), { random: () => Uint8Array.from(disks.seed) }));
  const startGroup = createDemoStartGroup({ origin: env.admitOrigin, local, custody, ownKey, hold: holdInReplicaStore(deps) });
  let app: AppSession | null = null;
  return {
    disks,
    fault,
    local,
    custody,
    ownKey,
    startGroup,
    app: () => app,
    async launch() {
      const status = await custody.status();
      const key = await custody.publicKey();
      const record = local.provision();
      const stage = launchStage({
        custody: status,
        ceremonyStep: local.ceremony(JOINER_CEREMONY_ID)?.step ?? null,
        groupSaved: local.group() !== null,
        startBound: startBinds(record),
        startOwnKey: record === null || record.founder === key,
      });
      const group = local.group();
      if (stage === "group" && group) {
        const identity = custody.identity(group.localRealm);
        if (!identity) throw new Error("identity_unavailable");
        if (app) await app.close();
        app = await ownKey.openGroup(identity, group);
      }
      return { stage, app };
    },
    async close() {
      startGroup.close();
      ownKey.close();
      await app?.close().catch(() => undefined);
      for (const db of handles) {
        try {
          db.close();
        } catch {
          // Already closed.
        }
      }
    },
  };
}

/** The founder's Invite ceremony over its app session, shaped for the ceremony harness's drive(). */
export async function adminFromApp(founder: FounderPhone, app: AppSession): Promise<AdminPhone> {
  const ceremony = createAdminCeremony({ session: app.session, local: founder.local, routes: () => app.routeConfig });
  await ceremony.resume();
  return {
    session: app.session,
    // drive() never reads the admin's link; the app session owns it.
    link: null as unknown as RelayLink,
    ceremony,
    local: founder.local,
    fault: founder.fault,
    signs: { count: 0 },
    routes: app.routeConfig.routes,
    close: async () => ceremony.close(),
  };
}

export interface SlotObservation {
  spaceFrames: CarrierOpFrame[];
  threadFrames: CarrierOpFrame[];
  /** The Space root plus its admitted members, as the roster counts them. */
  members: string[];
  /** Honored posts' authors and texts. */
  posts: { author: string; text: string }[];
  /** Quarantined ops across both logs. */
  quarantined: number;
}

/**
 * A freshly admitted observer pulls both slots under its own demo realm (its own connection, not any app's link) and
 * judges them with lattice-client's observeTreehouse.
 */
export async function observeSlots(env: Pick<DemoSlotsEnv, "admitOrigin">, routes: readonly SavedRoute[], observer: TestIdentity): Promise<SlotObservation> {
  const res = await fetch(`${env.admitOrigin}/demo/admit`, { method: "POST", body: JSON.stringify({ pubkey: observer.pubkey }) });
  if (res.status !== 200) throw new Error(`observer admit ${res.status}`);
  const realm = demoTransportRealm(observer.pubkey);
  const pull = async (route: SavedRoute) => {
    const client = await connectAs({ ...observer, realm }, route);
    try {
      return (await client.pull([])).map((frame) => decodeCarrierOpFrame(frame as never));
    } finally {
      client.close();
    }
  };
  const spaceRoute = routes.find((r) => r.product === "Treehouse.Space")!;
  const threadRoute = routes.find((r) => r.product === "Treehouse.Thread")!;
  const spaceFrames = await pull(spaceRoute);
  const threadFrames = await pull(threadRoute);
  const space = observeTreehouse("Treehouse.Space", carrierOpsToSemanticOps(spaceFrames, {}, treehouseCommandDecoders("Treehouse.Space")));
  const thread = observeTreehouse("Treehouse.Thread", carrierOpsToSemanticOps(threadFrames, {}, treehouseCommandDecoders("Treehouse.Thread")));
  const genesis = spaceFrames.find((f) => f.deps.length === 0 && f.kind === "authority");
  const listed = Array.isArray((space.state as { members?: unknown }).members) ? ((space.state as { members: unknown[] }).members.filter((m) => typeof m === "string") as string[]) : [];
  return {
    spaceFrames,
    threadFrames,
    members: [...new Set([...(genesis && !space.quarantineReasons.has(genesis.id) ? [genesis.author] : []), ...listed])],
    posts: (thread.posts as { author: string; text: unknown }[]).map((p) => ({ author: p.author, text: String(p.text) })),
    quarantined: space.quarantineReasons.size + thread.quarantineReasons.size,
  };
}

/** A fresh observer identity, held only here. */
export const freshObserver = (): TestIdentity => identityFromSeed("observer", randomBytes(32));

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `step` until it returns a value, or fail after `ms`. */
export async function until<T>(what: string, step: () => Promise<T | null> | T | null, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await step();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(150);
  }
}

/** Post through the app session and wait for the relay's acknowledgement. */
export async function postAndAwait(session: AppSession["session"], thread: string, text: string, ms = 60_000): Promise<string> {
  const posted = await session.postMessage(thread, text);
  if (!posted.ok) throw new Error(`post refused ${posted.reason}`);
  await until(
    "the post on the relay",
    async () => {
      await session.syncNow();
      return session.read().timelines[thread]?.messages.find((m) => m.id === posted.value.id)?.delivery === "on_relay" ? true : null;
    },
    ms,
  );
  return posted.value.id;
}

/**
 * The relay manifest's listed key (the fixture admin, the "founder seed" of the demo relay) tries both new slot
 * routes under its manifest realm, its demo-key realm and "demo-slot-root", then asks to be admitted. Returns
 * every refusal message and the admit status.
 */
export async function founderSeedRefusals(env: DemoSlotsEnv, routes: readonly SavedRoute[]): Promise<{ refused: number; tried: number; admitStatus: number; admitError: unknown }> {
  const listed = env.group.admin;
  let refused = 0;
  let tried = 0;
  for (const route of routes)
    for (const realm of [listed.realm, demoTransportRealm(listed.pubkey), "demo-slot-root"]) {
      tried++;
      try {
        const client = await connectAs({ ...listed, realm }, route);
        client.close();
      } catch (error) {
        if (/unauthenticated/.test(error instanceof Error ? error.message : String(error))) refused++;
      }
    }
  const res = await fetch(`${env.admitOrigin}/demo/admit`, { method: "POST", body: JSON.stringify({ pubkey: listed.pubkey }) });
  const body = (await res.json().catch(() => ({}))) as { error?: unknown };
  return { refused, tried, admitStatus: res.status, admitError: body.error };
}
