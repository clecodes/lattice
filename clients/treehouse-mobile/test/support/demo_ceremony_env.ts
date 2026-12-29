import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoOwnKey } from "../../src/demo/own_key";
import type { CreateDemoOwnKeyOptions, DemoOwnKey } from "../../src/demo/own_key";
import { openMemoryLocalStore } from "../../src/local/local_store";
import type { AppSession } from "../../src/native/app_session";
import { MemoryKeyStore } from "../../src/native/custody";
import { keychainCustody } from "../../src/native/keychain_custody";
import { createJoinerCeremony } from "../../src/session/ceremony/joiner_saga";
import { systemClock } from "../../src/session/memory/clock";
import { FaultPlan, slotSeed } from "./ceremony_harness";
import type { CeremonyEnv, JoinerPhone } from "./ceremony_harness";
import { buildGroup, identityFromSeed, testIdentity } from "./group_fixture";
import type { TestIdentity } from "./group_fixture";
import { startLocalRelay } from "./local_relay";
import { nodeSqliteDb } from "./node_sqlite";

// Row 632 (demo scaffolding): the ceremony environment over a local demo-admission relay. The manifest admits
// only the admin and an observer; a joiner key is not in it (the relay would answer 409 key_in_use for a listed
// key), so a joiner reaches the routes only by admitting itself at `admitOrigin`. The pool slots still name the
// joiner's seed and the admin-assigned realm ("j-00", ...), but none of them is admitted by the manifest.

export interface DemoCeremonyEnv extends CeremonyEnv {
  admitOrigin: string;
  /** kill -9 and boot again on the same manifest, logs and ports: every admitted key is forgotten. */
  restart(): Promise<void>;
}

/** `listed` keys are admitted by the manifest under their own realm, so the relay answers their admit 409 key_in_use. */
export async function startDemoCeremonyEnv(listed: TestIdentity[] = []): Promise<DemoCeremonyEnv> {
  const group = await buildGroup({ members: 0 });
  const observer = testIdentity("observer");
  const relay = await startLocalRelay(group, [group.admin, observer, ...listed], { demoAdmission: true });
  if (!relay.admitOrigin) {
    await relay.kill();
    throw new Error("demo relay started without an admit endpoint");
  }
  let next = 0;
  return {
    group,
    relay,
    observer,
    admitOrigin: relay.admitOrigin,
    routes: relay.routes.map((r) => ({ ...r, product: r.replica === group.space.replica ? ("Treehouse.Space" as const) : ("Treehouse.Thread" as const) })),
    takeSlot: () => next++,
    slotsUsed: () => next,
    restart: () => relay.restart(),
    stop: () => relay.kill(),
  };
}

export interface OwnKeyJoiner {
  phone: JoinerPhone;
  ownKey: DemoOwnKey;
  /** The app session the ceremony opened through ownKey.openGroup, once routes are saved. */
  app(): AppSession | null;
  publicKey: string;
  close(): Promise<void>;
}

/**
 * A joiner phone as the app's demo "This phone's key" choice builds it (composition.tsx connectDemoOwnKey): the
 * device-key custody wrapped by ownKey.custody, and the saved Group opened by ownKey.openGroup over SQLite files
 * (node:sqlite) and an in-memory LocalStore. The seed is the pool slot's, held only in this closure.
 */
export async function startOwnKeyJoiner(env: Pick<DemoCeremonyEnv, "admitOrigin">, slot: number, opts: { readmitIntervalMs?: number; fetch?: CreateDemoOwnKeyOptions["fetch"] } = {}): Promise<OwnKeyJoiner> {
  const root = mkdtempSync(join(tmpdir(), "treehouse-own-key-"));
  const handles: { close(): void }[] = [];
  const local = await openMemoryLocalStore();
  const deps = {
    local,
    clock: systemClock,
    openReplicaDb: async (name: string) => {
      const db = nodeSqliteDb(join(root, name));
      handles.push(db);
      return db;
    },
    readLegacyProfiles: async () => null,
    link: { pollMs: 0 },
  };
  const ownKey = createDemoOwnKey({ origin: env.admitOrigin, deps, ...(opts.readmitIntervalMs === undefined ? {} : { readmitIntervalMs: opts.readmitIntervalMs }), ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  const seed = slotSeed(slot);
  const custody = ownKey.custody(keychainCustody(new MemoryKeyStore(), { random: () => Uint8Array.from(seed) }));
  let app: AppSession | null = null;
  let opening: Promise<unknown> = Promise.resolve();
  const ceremony = createJoinerCeremony({
    custody,
    local,
    now: () => Date.now(),
    openGroup(group) {
      const open = (async () => {
        const identity = custody.identity(group.localRealm);
        if (!identity) throw new Error("identity_unavailable");
        if (app) await app.close();
        app = await ownKey.openGroup(identity, group);
        return app.session;
      })();
      opening = open.catch(() => undefined);
      return open;
    },
    groupSession: () => app?.session ?? null,
    closeGroup: async () => assert.fail("no discard in this environment"),
    freshStoreEpoch: async () => assert.fail("no discard in this environment"),
    unsentCount: () => 0,
    heldPhase: () => null,
  });
  ownKey.follow(ceremony);
  await ceremony.resume();
  const closePhone = async () => {
    await ceremony.close();
    await opening;
    await app?.close();
  };
  const close = async () => {
    ownKey.close();
    await closePhone().catch(() => undefined);
    for (const db of handles) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    rmSync(root, { recursive: true, force: true });
  };
  return {
    phone: { ceremony, local, fault: new FaultPlan(), close: closePhone },
    ownKey,
    app: () => app,
    publicKey: identityFromSeed("unused", seed).pubkey,
    close,
  };
}
