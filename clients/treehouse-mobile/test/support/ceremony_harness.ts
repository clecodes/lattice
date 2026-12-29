import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  decodeCarrierOpFrame,
  observeTreehouse,
  treehouseCommandDecoders,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, CarrierOpSigner } from "@treetopdevs/lattice-client";
import type { CarrierRoute } from "@treetopdevs/lattice-shell-kit";
import { createCachedLocalStore, memoryLocalBackend, MemoryLocalDisk } from "../../src/local/local_store";
import type { CeremonyRecord, LocalBackend, LocalStore, ProvisionRecord, SavedGroup } from "../../src/local/local_store";
import { DEVICE_SEED_KEY, MemoryKeyStore } from "../../src/native/custody";
import type { KeyStore } from "../../src/native/custody";
import { keychainCustody } from "../../src/native/keychain_custody";
import { createAdminCeremony } from "../../src/session/ceremony/admin_saga";
import type { AdminCeremony } from "../../src/session/ceremony/admin_saga";
import { createJoinerCeremony } from "../../src/session/ceremony/joiner_saga";
import type { JoinerCeremony } from "../../src/session/ceremony/joiner_saga";
import { systemClock } from "../../src/session/memory/clock";
import { MemoryKeyCustody } from "../../src/session/memory/key_custody";
import { MemoryReplicaDisk, MemoryReplicaStore } from "../../src/session/memory/replica_store";
import type { KeyCustody, RelayLink, TreehouseProduct } from "../../src/session/ports";
import { createFeedRelayLink, createTreehouseSession } from "../../src/session/session";
import type { TreehouseSession } from "../../src/session/session";
import { buildGroup, identityFromSeed, testIdentity } from "./group_fixture";
import type { Group, TestIdentity } from "./group_fixture";
import { connectAs, startLocalRelay } from "./local_relay";
import type { LocalRelay } from "./local_relay";

// The enrollment ceremony harness (M2.2): durable memory disks per phone, a fault plan that kills a phone at
// the durable save of a named step, a pool of pre-admitted joiner identities, one local BEAM relay per test
// file, and an observer that pulls the relay log over its own connection and judges it with lattice-client's
// observeTreehouse. Seeds stay inside closures: no seed, and no artifact text, is ever returned in a form a
// test prints; tests compare lengths, counts and booleans.

const NAMESPACE = randomBytes(16).toString("hex");
export const POOL_SIZE = 40;

/** Pool slot i: a joiner seed derived per process, its realm "j-ii" and its public identity. */
function poolSeed(slot: number): Uint8Array {
  return createHash("sha256").update(`treehouse-mobile-ceremony:${NAMESPACE}:${slot}`).digest();
}
export const poolRealm = (slot: number) => `j-${String(slot).padStart(2, "0")}`;
export const poolIdentity = (slot: number): TestIdentity => identityFromSeed(poolRealm(slot), poolSeed(slot));

// ---- Fault plan --------------------------------------------------------------------------------------------

export type FaultMode = "before" | "after";

/**
 * Kills a phone at its first durable write tagged `tag`: "before" throws instead of writing; "after" lets the
 * write land and then throws. Either way the phone is then dead: every later write throws, so a background
 * feed of a dead phone cannot write into the next launch. Tags: "key_ready" is the key store's seed write;
 * every ceremony record write is tagged with its step.
 */
export class FaultPlan {
  dead = false;
  tripped = false;
  constructor(readonly target: { tag: string; mode: FaultMode } | null = null) {}

  async guard<T>(tag: string | null, write: () => Promise<T>): Promise<T> {
    if (this.dead) throw new Error("phone_dead");
    const hit = this.target !== null && tag === this.target.tag;
    if (hit && this.target!.mode === "before") {
      this.dead = this.tripped = true;
      throw new Error("crash_before_write");
    }
    const result = await write();
    if (hit) {
      this.dead = this.tripped = true;
      throw new Error("crash_after_write");
    }
    return result;
  }

  check(): void {
    if (this.dead) throw new Error("phone_dead");
  }
}

/** The durable state of one phone: its key store, its LocalStore disk and its replica disk. */
export class PhoneDisks {
  readonly keys = new MemoryKeyStore();
  readonly local = new MemoryLocalDisk();
  readonly replicas = new MemoryReplicaDisk();

  /** The number of seeds in the key store (only the device key is ever written). */
  async seedCount(): Promise<number> {
    return (this.keys as unknown as { store: Map<string, string> }).store.size;
  }
}

export function faultyKeys(keys: KeyStore, fault: FaultPlan): KeyStore {
  return {
    async getItem(key) {
      fault.check();
      return keys.getItem(key);
    },
    setItem: (key, value) => fault.guard(key === DEVICE_SEED_KEY ? "key_ready" : null, () => keys.setItem(key, value)),
    deleteItem: (key) => fault.guard(null, () => keys.deleteItem(key)),
  };
}

export function faultyLocal(disk: MemoryLocalDisk, fault: FaultPlan): LocalStore {
  const inner = memoryLocalBackend(disk);
  const backend: LocalBackend = {
    putPetname: (...a) => fault.guard(null, () => inner.putPetname(...a)),
    putDraft: (...a) => fault.guard(null, () => inner.putDraft(...a)),
    addRead: (...a) => fault.guard(null, () => inner.addRead(...a)),
    // Rows 666 and 635: the store pointer is one of a discard's writes.
    putSetting: (key, value) => fault.guard(key === "replicaStoreEpochs" ? "epoch" : null, () => inner.putSetting(key, value)),
    // A record deletion (Cancel, Revoke) is tagged "deleted", so a crash can be placed right before it.
    // The record write that starts a discard is tagged "discarding", not with the step it still carries.
    putCeremony: (id: string, record: CeremonyRecord | null) =>
      fault.guard(record?.discardTo !== undefined ? "discarding" : (record?.step ?? "deleted"), () => inner.putCeremony(id, record)),
    putGroup: (...a) => fault.guard("group", () => inner.putGroup(...a)),
    // Row 641: the demo start record, tagged with its step ("deleted" for null), so a crash lands at a real save.
    putProvision: (record: ProvisionRecord | null) => fault.guard(record?.step ?? "deleted", () => inner.putProvision(record)),
  };
  return createCachedLocalStore(JSON.parse(JSON.stringify(disk.snapshot)), backend);
}

/** The replica disk with every write refused once the phone is dead. */
function faultyReplicas(disk: MemoryReplicaDisk, fault: FaultPlan): MemoryReplicaDisk {
  const real = disk.replicas;
  const guarded = new Map(real) as typeof real;
  guarded.set = (key, value) => {
    fault.check();
    real.set(key, value);
    return Map.prototype.set.call(guarded, key, value) as typeof real;
  };
  return { replicas: guarded } as MemoryReplicaDisk;
}

// ---- Phones ------------------------------------------------------------------------------------------------

export interface Opened {
  session: TreehouseSession;
  link: RelayLink;
}

async function openSession(opts: {
  custody: KeyCustody;
  local: LocalStore;
  replicas: MemoryReplicaDisk;
  localRealm: string;
  routes: (CarrierRoute & { product: TreehouseProduct })[];
}): Promise<Opened> {
  const store = new MemoryReplicaStore(opts.replicas, systemClock);
  await store.open();
  for (const route of opts.routes) await store.adopt(route.replica, route.product);
  let link: RelayLink | null = null;
  const session = createTreehouseSession({
    custody: opts.custody,
    store,
    clock: systemClock,
    local: opts.local,
    link: (host) => (link = createFeedRelayLink(host, { pollMs: 0 })),
  });
  await session.open();
  await link!.configure({
    localRealm: opts.localRealm,
    routes: opts.routes.map(({ replica, url, expectedPeerRealm, expectedPeerPubkey }) => ({ replica, url, expectedPeerRealm, expectedPeerPubkey })),
  });
  if (opts.local.setting("syncEnabled")) await session.goOnline();
  return { session, link: link! };
}

export interface JoinerPhone {
  ceremony: JoinerCeremony;
  local: LocalStore;
  fault: FaultPlan;
  close(): Promise<void>;
}

/** Launch the joiner phone over its disks. `random` gives the pool slot's seed on every call (a relaunch too). */
export async function launchJoiner(disks: PhoneDisks, seed: Uint8Array, fault = new FaultPlan()): Promise<JoinerPhone> {
  const keys = faultyKeys(disks.keys, fault);
  const custody = keychainCustody(keys, { random: () => Uint8Array.from(seed) });
  const local = faultyLocal(disks.local, fault);
  const replicas = faultyReplicas(disks.replicas, fault);
  // The phone owns the session, as the session owner's lease does in the app.
  let held: TreehouseSession | null = null;
  let opening: Promise<unknown> = Promise.resolve();
  const closeGroup = async () => {
    await held?.close();
    held = null;
  };
  const ceremony = createJoinerCeremony({
    custody,
    local,
    now: () => Date.now(),
    openGroup(group: SavedGroup) {
      const open = (async () => {
        await closeGroup();
        return (held = (await openSession({ custody, local, replicas, localRealm: group.localRealm, routes: group.routes })).session);
      })();
      opening = open.catch(() => undefined);
      return open;
    },
    groupSession: () => held,
    closeGroup,
    // Memory disks have no store epochs: a discard is tested over real files (join_discard.test.mts).
    freshStoreEpoch: async () => assert.fail("this harness cannot discard a Group"),
    unsentCount: () => 0,
    heldPhase: () => null,
  });
  await ceremony.resume();
  return {
    ceremony,
    local,
    fault,
    async close() {
      await ceremony.close();
      await opening;
      await closeGroup();
    },
  };
}

export interface AdminPhone extends Opened {
  ceremony: AdminCeremony;
  local: LocalStore;
  fault: FaultPlan;
  signs: { count: number };
  routes: CarrierRoute[];
  close(): Promise<void>;
}

export async function launchAdmin(env: CeremonyEnv, disks: PhoneDisks, fault = new FaultPlan()): Promise<AdminPhone> {
  const inner = MemoryKeyCustody.holding(env.group.admin.signer);
  const signs = { count: 0 };
  const custody: KeyCustody = {
    status: () => inner.status(),
    publicKey: () => inner.publicKey(),
    create: () => inner.create(),
    async sign(bytes) {
      signs.count++;
      return inner.sign(bytes);
    },
  };
  const local = faultyLocal(disks.local, fault);
  const opened = await openSession({
    custody,
    local,
    replicas: faultyReplicas(disks.replicas, fault),
    localRealm: env.group.admin.realm,
    routes: env.routes,
  });
  const ceremony = createAdminCeremony({
    session: opened.session,
    local,
    routes: () => ({ localRealm: env.group.admin.realm, routes: env.relay.routes }),
  });
  // The app syncs on foreground; the harness does the same once at launch, so the admin holds its Space.
  await opened.session.syncNow();
  await ceremony.resume();
  return { ...opened, ceremony, local, fault, signs, routes: env.relay.routes, close: () => opened.session.close() };
}

/**
 * The same environment, whose offers name another relay key for every Thread route: a phone that joins with one
 * reaches the Space and is refused at each Thread. The admin's own routes are unchanged.
 */
export function withThreadsRefused<E extends CeremonyEnv>(env: E): E {
  const wrong = testIdentity("another-relay").pubkey;
  const routes = env.relay.routes.map((r) => (r.replica === env.group.space.replica ? r : { ...r, expectedPeerPubkey: wrong }));
  return { ...env, relay: { ...env.relay, routes } };
}

// ---- Environment: one relay per test file ------------------------------------------------------------------

export interface CeremonyEnv {
  group: Group;
  relay: LocalRelay;
  observer: TestIdentity;
  routes: (CarrierRoute & { product: TreehouseProduct })[];
  /** The next unused pool slot; throws when the pool is exhausted. */
  takeSlot(): number;
  slotsUsed(): number;
  stop(): Promise<void>;
}

/** An admin-only Group with one legacy-rooted Thread, on a local relay that admits the admin, an observer and the pool. */
export async function startCeremonyEnv(): Promise<CeremonyEnv> {
  const group = await buildGroup({ members: 0 });
  const observer = testIdentity("observer");
  const pool = Array.from({ length: POOL_SIZE }, (_, i) => poolIdentity(i));
  const relay = await startLocalRelay(group, [group.admin, observer, ...pool]);
  let next = 0;
  return {
    group,
    relay,
    observer,
    routes: relay.routes.map((r) => ({ ...r, product: r.replica === group.space.replica ? ("Treehouse.Space" as const) : ("Treehouse.Thread" as const) })),
    takeSlot() {
      if (next >= POOL_SIZE) throw new Error("joiner pool exhausted");
      return next++;
    },
    slotsUsed: () => next,
    stop: () => relay.kill(),
  };
}

export const slotSeed = poolSeed;

// ---- Independent relay observation ------------------------------------------------------------------------

export interface RelayObservation {
  spaceFrames: CarrierOpFrame[];
  threadFrames: CarrierOpFrame[];
  /** Honored (not quarantined) issue_invitation ops naming the recipient. */
  honoredInvitations: number;
  /** Honored admit_member ops naming the recipient. */
  admits: number;
  /** Honored revoke_invitation ops whose target is an invitation naming the recipient. */
  revokes: number;
  /** Honored revoke_invitation ops in the Space, for any recipient. */
  spaceRevokes: number;
  /** Delegation frames in the Thread naming the recipient as audience. */
  grants: number;
  /** The recipient's honored posts' texts in the Thread (the judge's visible posts). */
  posts: string[];
}

async function pull(identity: TestIdentity, route: CarrierRoute): Promise<CarrierOpFrame[]> {
  const client = await connectAs(identity, route);
  try {
    return (await client.pull([])).map((frame) => decodeCarrierOpFrame(frame as never));
  } finally {
    client.close();
  }
}

/** Pull both logs as the observer (its own connection, not the app's link) and judge them with observeTreehouse. */
export async function observeRelay(env: Pick<CeremonyEnv, "group" | "relay" | "observer">, recipient: string): Promise<RelayObservation> {
  const spaceRoute = env.relay.routes.find((r) => r.replica === env.group.space.replica)!;
  const threadRoute = env.relay.routes.find((r) => r.replica === env.group.thread.replica)!;
  const spaceFrames = await pull(env.observer, spaceRoute);
  const threadFrames = await pull(env.observer, threadRoute);
  const spaceOps = carrierOpsToSemanticOps(spaceFrames, {}, treehouseCommandDecoders("Treehouse.Space"));
  const space = observeTreehouse("Treehouse.Space", spaceOps);
  const honored = spaceOps.filter((op) => !space.quarantineReasons.has(op.id) && op.kind === "command");
  const threadOps = carrierOpsToSemanticOps(threadFrames, {}, treehouseCommandDecoders("Treehouse.Thread"));
  const thread = observeTreehouse("Treehouse.Thread", threadOps);
  const invitationsFor = new Set(honored.filter((op) => op.command === "issue_invitation" && op.commandArgs?.[0] === recipient).map((op) => op.id));
  const revokeOps = honored.filter((op) => op.command === "revoke_invitation");
  const posts = (thread.posts as { author: string; text: unknown }[]).filter((p) => p.author === recipient).map((p) => String(p.text));
  return {
    spaceFrames,
    threadFrames,
    honoredInvitations: honored.filter((op) => op.command === "issue_invitation" && op.commandArgs?.[0] === recipient).length,
    revokes: revokeOps.filter((op) => invitationsFor.has(op.commandArgs?.[0] as string)).length,
    spaceRevokes: revokeOps.length,
    admits: honored.filter((op) => op.command === "admit_member" && op.commandArgs?.[1] === recipient).length,
    grants: threadFrames.filter((f) => carrierDelegationsFromFrames([f]).some((d) => d.audience === recipient)).length,
    posts,
  };
}

// ---- Driving both sides ------------------------------------------------------------------------------------

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface CeremonyRun {
  joiner: JoinerPhone;
  admin: AdminPhone;
  slot: number;
  /** Artifact texts seen, by kind, kept only for length and secret checks. */
  artifacts: { request?: string; offer?: string; acceptance?: string };
}

/**
 * Advance both sides one action at a time until the joiner is ready, or a phone has crashed. Every action is
 * the one the saved step calls for, so the same driver continues a relaunched ceremony from its saved step.
 */
export async function drive(run: CeremonyRun, opts: { deadlineMs?: number } = {}): Promise<"ready" | "crashed"> {
  const end = Date.now() + (opts.deadlineMs ?? 60_000);
  const { joiner, admin } = run;
  const crashed = () => joiner.fault.tripped || admin.fault.tripped;
  const realm = poolRealm(run.slot);
  let lastProgress = "";
  while (Date.now() < end) {
    if (crashed()) return "crashed";
    const j = joiner.ceremony.state();
    if (j.step === "ready") return "ready";
    const key = j.publicKey;
    const a = key ? admin.ceremony.state().find((c) => c.recipient === key) : undefined;
    const marker = `${j.step}|${a?.step ?? "-"}`;
    if (marker !== lastProgress) {
      lastProgress = marker;
      // Steps and refusal reasons only: never an artifact or a key.
      if (process.env.CEREMONY_DEBUG) console.error(`drive ${marker} joiner refusal ${j.refusal} admin refusal ${a?.refusal ?? "-"}`);
    }
    switch (j.step) {
      case "no_key":
        await joiner.ceremony.createKey();
        break;
      case "key_unavailable":
        throw new Error("joiner custody unavailable");
      case "key_ready":
      case "request_shown": {
        const request = await joiner.ceremony.joinRequest();
        if (!request.ok) break;
        run.artifacts.request = request.value;
        if (!a) {
          await admin.ceremony.scanRequest(request.value, { joinerRealm: realm, petname: `joiner ${run.slot}` });
        } else if (a.step === "request_scanned") {
          await admin.ceremony.createInvitation(a.recipient);
        } else if (a.step === "invitation_saved") {
          if (!(await admin.ceremony.waitOnRelay(a.recipient)).ok || !admin.ceremony.state().find((c) => c.recipient === key)) break;
          if (admin.ceremony.state().find((c) => c.recipient === key)?.step === "invitation_saved") await pause(100);
        } else {
          const offer = await admin.ceremony.offer(a.recipient);
          if (!offer.ok) break;
          run.artifacts.offer = offer.value;
          const reviewed = await joiner.ceremony.reviewOffer(offer.value);
          if (reviewed.ok) await joiner.ceremony.confirmOffer();
        }
        break;
      }
      case "offer_reviewed":
        await joiner.ceremony.confirmOffer();
        break;
      case "routes_saved": {
        const verified = await joiner.ceremony.verify();
        if (!verified.ok && verified.reason !== "invitation_not_found" && verified.reason !== "storage_failed")
          throw new Error(`verify refused ${verified.reason}`);
        if (!verified.ok) await pause(100);
        break;
      }
      case "invitation_verified": {
        const acceptance = await joiner.ceremony.acceptance();
        if (acceptance.ok) run.artifacts.acceptance = acceptance.value;
        break;
      }
      case "acceptance_shown": {
        let text = j.acceptance;
        if (!text) {
          const again = await joiner.ceremony.acceptance();
          text = again.ok ? again.value : null;
        }
        if (text) run.artifacts.acceptance = text;
        if (!a || a.step === "offer_shown" || a.step === "invitation_on_relay") {
          if (text) await admin.ceremony.scanAcceptance(text);
        } else if (a.step === "acceptance_scanned") {
          await admin.ceremony.admit(a.recipient);
        } else if (a.step === "admission_saved") {
          await admin.ceremony.waitAdmissionOnRelay(a.recipient);
          if (admin.ceremony.state().find((c) => c.recipient === key)?.step === "admission_saved") await pause(100);
        } else {
          const admitted = await joiner.ceremony.checkAdmitted();
          if (admitted.ok && !admitted.value) await pause(100);
        }
        break;
      }
      case "admitted":
        await joiner.ceremony.finish();
        break;
    }
  }
  const j = joiner.ceremony.state();
  const a = admin.ceremony.state().find((c) => c.recipient === j.publicKey);
  throw new Error(`ceremony did not finish (last ${lastProgress}; joiner refusal ${j.refusal}; admin refusal ${a?.refusal ?? "-"})`);
}

/** The joiner posts once ready and waits until its post is acknowledged by the relay. */
export async function postOnRelay(joiner: JoinerPhone, thread: string, text: string, ms = 30_000): Promise<string> {
  const session = joiner.ceremony.session();
  if (!session) throw new Error("no joiner session");
  const posted = await session.postMessage(thread, text);
  if (!posted.ok) throw new Error(`post refused ${posted.reason}`);
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await session.syncNow();
    if (session.read().timelines[thread]?.messages.find((m) => m.id === posted.value.id)?.delivery === "on_relay") return posted.value.id;
    await pause(100);
  }
  throw new Error("post never reached on_relay");
}

export type { CarrierOpSigner };
