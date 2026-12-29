import React, { useSyncExternalStore } from "react";
import { ExpoSecureStoreKeyStore } from "./native/custody";
import { keychainCustody } from "./native/keychain_custody";
import { forgetOnReject, freshStoreEpoch, openAppSession, openSavedGroup } from "./native/app_session";
import type { AppRoute, AppSession, AppSessionDeps } from "./native/app_session";
import type { MobileIdentity } from "./native/custody";
import { openExpoLegacyDb, readLegacyProfiles } from "./native/legacy_snapshot";
import type { LegacyDb } from "./native/legacy_snapshot";
import { openExpoReplicaDb } from "./native/sqlite_replica_store";
import { openExpoLocalStore } from "./local/sqlite_local_store";
import type { LocalStore, SavedGroup } from "./local/local_store";
import { createAdminCeremony } from "./session/ceremony/admin_saga";
import { createJoinerCeremony } from "./session/ceremony/joiner_saga";
import { createRejoin, openForRejoin } from "./session/ceremony/rejoin";
import { JOINER_CEREMONY_ID } from "./session/ceremony/types";
import { systemClock } from "./session/memory/clock";
import { launchStage, problemLine } from "./ui/onboarding_view";
import { identityMismatchCopy } from "./ui/strings";
import type { Connected, Lease } from "./native/session_owner";
import type { Bootstrap, DemoBarSlotProps } from "./ui/SessionProvider";

// The composition root (M1a.7, was src/App.tsx): the real adapters, and the demo behind its fence. Only this
// file reaches src/demo. Demo code (public demo identities, the demo relay manifest, the demo bar) is
// reachable only in dev builds or with EXPO_PUBLIC_TREEHOUSE_DEMO=1. The flag is read by dot notation so Metro
// inlines it (SDK 58 environment-variable guide); without it the demo modules are never required. Without the
// demo the app runs onboarding and the join ceremony (M2.1, M2.2). EXPO_PUBLIC_TREEHOUSE_DEMO=0 turns the demo
// off in a dev build too, so the onboarding path can run on the simulator.
const DEMO_ENABLED = process.env.EXPO_PUBLIC_TREEHOUSE_DEMO !== "0" && (__DEV__ || process.env.EXPO_PUBLIC_TREEHOUSE_DEMO === "1");
interface DemoModules {
  manifest: typeof import("./demo/manifest");
  identities: typeof import("./demo/identities");
  bar: typeof import("./demo/DemoBar");
  ownKey: typeof import("./demo/own_key");
  copy: typeof import("./demo/copy");
  relayCopy: typeof import("./demo/RelayCopyCard");
  startGroup: typeof import("./demo/start_group");
  slots: typeof import("./demo/slots");
  joinStatus: typeof import("./demo/JoinStatus");
  keptChoice: typeof import("./demo/kept_choice");
}
const demo: DemoModules | null = DEMO_ENABLED
  ? {
      manifest: require("./demo/manifest"),
      identities: require("./demo/identities"),
      bar: require("./demo/DemoBar"),
      ownKey: require("./demo/own_key"),
      copy: require("./demo/copy"),
      relayCopy: require("./demo/RelayCopyCard"),
      startGroup: require("./demo/start_group"),
      slots: require("./demo/slots"),
      joinStatus: require("./demo/JoinStatus"),
      keptChoice: require("./demo/kept_choice"),
    }
  : null;

type DemoManifest = import("./demo/manifest").DemoEndpointsManifest;
type DemoOwnKey = import("./demo/own_key").DemoOwnKey;
type KeptChoice = import("./demo/kept_choice").KeptChoice;

// Row 632 (demo only): the one current "this phone's key" demo choice, closed with its lease, and the demo
// bar's subscription to its status line.
let currentOwnKey: DemoOwnKey | null = null;
const ownKeyListeners = new Set<() => void>();
const notifyOwnKey = () => {
  for (const listener of [...ownKeyListeners]) listener();
};

// Row 645 (demo only): the choice kept across relaunches, and what an empty role stands for this launch.
const kept = demo?.keptChoice.createKeptChoice(notifyOwnKey) ?? null;

/** Shows `next` in the demo bar until its lease ends. The lease closes only its own choice, never a newer one's. */
function holdOwnKey(lease: Lease, next: DemoOwnKey): void {
  const off = next.subscribe(notifyOwnKey);
  lease.hold({
    close() {
      off();
      next.close();
      if (currentOwnKey !== next) return;
      currentOwnKey = null;
      notifyOwnKey();
    },
  });
  currentOwnKey = next;
  notifyOwnKey();
}

function subscribeOwnKey(listener: () => void): () => void {
  ownKeyListeners.add(listener);
  return () => ownKeyListeners.delete(listener);
}

const keyStore = new ExpoSecureStoreKeyStore();
// The device-local store: one expo-sqlite file for the app's lifetime. No memory fallback (M1a.3).
let local: Promise<LocalStore> | null = null;
/** A failed open is not kept, so Retry or Reconnect opens the file again (no restart needed). */
function openLocal(): Promise<LocalStore> {
  local ??= forgetOnReject(openExpoLocalStore(), (failed) => {
    if (local === failed) local = null;
  });
  return local;
}
// The M0 snapshot file, opened once and only read (carry-over).
let legacyDb: Promise<LegacyDb> | null = null;

function appDeps(store: LocalStore): AppSessionDeps {
  return {
    local: store,
    clock: systemClock,
    openReplicaDb: openExpoReplicaDb,
    async readLegacyProfiles(namespace) {
      legacyDb ??= forgetOnReject(openExpoLegacyDb(), (failed) => {
        if (legacyDb === failed) legacyDb = null;
      });
      return readLegacyProfiles(await legacyDb, namespace);
    },
  };
}

/** The admin's Invite ceremony over an app session (M2.4): the offer's routes are the ones this phone dials. */
function adminOpener(store: LocalStore): (app: AppSession, after?: Promise<void>) => ReturnType<typeof createAdminCeremony> {
  return (app, after) => createAdminCeremony({ session: app.session, local: store, routes: () => app.routeConfig, after });
}

/** The manifest's Treehouse routes; `dialled` is the demo manifest's product test (its validation uses the same one). */
function routesOf(manifest: DemoManifest, dialled: (product: string) => boolean): AppRoute[] {
  return manifest.endpoints
    .filter((ep) => dialled(ep.product))
    .map((ep) => ({
      replica: ep.replica,
      product: ep.product as AppRoute["product"],
      url: ep.ws_url,
      expectedPeerRealm: ep.peer_realm,
      expectedPeerPubkey: ep.peer_pubkey,
    }));
}

// The demo origin is the public demo relay unless the dev-build pointer names a loopback relay. A pointer that
// is not loopback is an error, never a silent switch to the public relay.
function initialOrigin(modules: DemoModules): { origin: string; error: string | null } {
  try {
    return { origin: modules.manifest.demoOrigin(modules.manifest.DEMO_ORIGIN_POINTER), error: null };
  } catch (e) {
    return { origin: "", error: e instanceof Error ? e.message : String(e) };
  }
}

/** The current own-key choice's status line, or null in every other choice. A string, so it is a stable snapshot. */
function ownKeyLine(modules: DemoModules): string | null {
  return currentOwnKey ? modules.copy.ownKeyStatusLine(currentOwnKey.status(), currentOwnKey.admission.state()) : null;
}

function demoBarSlot(modules: DemoModules, choices: KeptChoice): React.ComponentType<DemoBarSlotProps> {
  const Bar = modules.bar.DemoBar;
  const line = () => ownKeyLine(modules);
  return function DemoBarSlot(props: DemoBarSlotProps) {
    const ownKeyStatus = useSyncExternalStore(subscribeOwnKey, line);
    const shown = useSyncExternalStore(subscribeOwnKey, () => choices.choiceOf(props.role));
    // The launch's choice has an empty role: tapping the segment already shown must not connect again.
    const onRole = (next: string) => {
      if (!choices.isShown(props.role, next)) props.onRole(next);
    };
    return <Bar {...props} role={shown} onRole={onRole} ownKeyStatus={ownKeyStatus} />;
  };
}

/**
 * Without the demo (M2.1): read this phone's key without creating one (04: the key is created only from the
 * Trust card), then route by the launch stage. A key store that does not answer is custody "unavailable": 04's
 * line and the problem card with Retry, never a new key (07 STOP 5). The join ceremony opens the one app session
 * for the saved Group; the provider installs that same session once the joiner is in.
 */
async function connectOwn(lease: Lease): Promise<Connected> {
  const store = await openLocal();
  return connectJoiner(lease, store, keychainCustody(keyStore), (identity, group) => openSavedGroup(appDeps(store), identity, group));
}

/** Row 641 (demo only): the start record's launch facts, computed by the demo; never set in release. */
interface StartFacts {
  startBound: boolean;
  startOwnKey: boolean;
}

/**
 * The launch over one custody and one way to open a saved Group's session: the release build's own key
 * (openSavedGroup), or the demo's "this phone's key" choice, which first asks the demo relay to let the key in.
 */
async function connectJoiner(
  lease: Lease,
  store: LocalStore,
  custody: ReturnType<typeof keychainCustody>,
  openGroup: (identity: MobileIdentity, group: SavedGroup) => Promise<AppSession>,
  startFacts: ((key: string | null) => StartFacts) | null = null,
  follow: DemoOwnKey["follow"] | null = null,
): Promise<Connected> {
  const status = await custody.status();
  if (status === "unavailable")
    return { identity: null, app: null, detail: identityMismatchCopy.key_unavailable, stage: "key_unavailable", joiner: null, openAdmin: null };
  // The Group the lease's session dials: a confirmed rejoin's routes, or the saved ones (row 636).
  let dialed: SavedGroup | null = null;
  const openDialed = async (identity: MobileIdentity, group: SavedGroup): Promise<AppSession> => {
    const opening = await openForRejoin(store, identity.publicKeyBase64, group, (wanted) => openGroup(identity, wanted));
    dialed = opening.dialed;
    return opening.opened;
  };
  // Registered before resume, which may open the saved Group's session.
  const ceremony = lease.hold(createJoinerCeremony({
    custody,
    local: store,
    now: () => Date.now(),
    async openGroup(group) {
      const identity = custody.identity(group.localRealm);
      if (!identity) throw new Error("identity_unavailable");
      return (await lease.replace(() => openDialed(identity, group))).session;
    },
    groupSession: () => lease.session?.session ?? null,
    closeGroup: () => lease.closeSession(),
    freshStoreEpoch: (publicKey) => freshStoreEpoch(appDeps(store), publicKey),
    unsentCount: () => lease.session?.unsentCount() ?? 0,
    heldPhase: () => lease.session?.heldPhase() ?? null,
  }));
  follow?.(ceremony);
  // Resume opens the saved Group's session when the ceremony is at routes_saved or later.
  await ceremony.resume();
  const custodyNow = (await custody.status()) === "available" ? "available" : status;
  const saved = store.ceremony(JOINER_CEREMONY_ID);
  const stage = launchStage({
    custody: custodyNow,
    ceremonyStep: saved?.step ?? null,
    groupSaved: store.group() !== null,
    ceremonyOwnKey: saved === null || saved.recipient === (await custody.publicKey()),
    ...(startFacts ? startFacts(await custody.publicKey()) : {}),
  });
  // A saved Group for a key this phone does not hold: the problem card, and no session over that history.
  if (stage === "key_mismatch")
    return { identity: null, app: null, detail: problemLine(stage, custodyNow), stage, joiner: null, openAdmin: null };
  const group = store.group();
  const identity = custody.identity(group?.localRealm ?? "mobile-device");
  if (stage === "group" && lease.session === null && group && identity) await lease.open(() => openDialed(identity, group));
  const rejoin = lease.hold(createRejoin({
    local: store,
    publicKey: () => ceremony.state().publicKey,
    groupSession: () => lease.session?.session ?? null,
    dialed: () => dialed,
  }));
  return {
    identity,
    app: stage === "group" ? lease.session : null,
    detail: null,
    stage,
    joiner: { ceremony, custody, app: () => lease.session },
    rejoin,
    openAdmin: adminOpener(store),
  };
}

/**
 * Demo only (row 632): this phone's own key in the demo. The same onboarding and join ceremony as the release
 * build; a created key asks the demo relay to let it connect, and the saved Group is opened under the realm the
 * relay derives from the key (src/demo/own_key.ts). The offer, the admin's saga and the saved Group are unchanged.
 */
async function connectDemoOwnKey(lease: Lease, modules: DemoModules, store: LocalStore, origin: string): Promise<Connected> {
  const ownKey = modules.ownKey.createDemoOwnKey({ origin, deps: appDeps(store) });
  holdOwnKey(lease, ownKey);
  const custody = ownKey.custody(keychainCustody(keyStore));
  const record = store.provision();
  const connected = await connectJoiner(
    lease,
    store,
    custody,
    (identity, group) => ownKey.openGroup(identity, group),
    (key) => ({ startBound: modules.startGroup.startBinds(record), startOwnKey: record === null || record.founder === key }),
    ownKey.follow,
  );
  // Row 641: Start a group, before a Group is saved (and to finish a start whose Group is saved but whose last step
  // is not). Not for a problem stage.
  const startGroup =
    connected.stage === "key_mismatch" || connected.stage === "key_unavailable" || connected.stage === "joining"
      ? null
      : lease.hold(modules.startGroup.createDemoStartGroup({ origin, local: store, custody, ownKey, hold: modules.startGroup.holdInReplicaStore(appDeps(store)) }));
  // A Group saved by a start that crashed before its last save: resume writes that last step (a no-op otherwise).
  if (startGroup && connected.stage === "group") void startGroup.resume().catch(() => undefined);
  // A key that already exists asks the relay now (a new one asks on create); with no key yet this only records
  // that, so the bar says so and nothing is sent. Not for a saved Group of another key, nor one on another host;
  // an open that already asked is not asked again (the admission keeps its answer).
  if (connected.stage !== "key_mismatch" && connected.stage !== "key_unavailable") void ownKey.admitFor(store.group());
  return { ...connected, startGroup };
}

/** A saved Group, or a join past its key: what makes the own-key choice safe to restore. */
function hasJoinRecord(store: LocalStore): boolean {
  const step = store.ceremony(JOINER_CEREMONY_ID)?.step ?? null;
  return store.group() !== null || (step !== null && step !== "key_ready");
}

async function connect(lease: Lease, origin: string, role: string): Promise<Connected> {
  if (!demo || !kept) return connectOwn(lease);
  const store = await openLocal();
  return kept.connect({ lease, store, origin, role, joinRecord: hasJoinRecord(store) }, (choice) =>
    choice === demo.identities.DEMO_OWN_KEY ? connectDemoOwnKey(lease, demo, store, origin) : connectDemoRole(lease, demo, store, origin, choice),
  );
}

/** Demo only: a public demo identity over the relay the manifest at `origin` names. */
async function connectDemoRole(lease: Lease, modules: DemoModules, store: LocalStore, origin: string, role: import("./demo/identities").DemoRole): Promise<Connected> {
  const manifest = await modules.manifest.fetchDemoEndpoints(origin);
  const identity = await modules.identities.loadDemoIdentity(origin, role);
  const routes = routesOf(manifest, modules.manifest.isTreehouseRouteProduct);
  const app = await lease.open(() => openAppSession(appDeps(store), { identity, routes }));
  return {
    identity,
    app,
    stage: "group",
    joiner: null,
    // The demo roles share one LocalStore: the saga reads only the ceremonies of the Space and key it holds now,
    // and the People tab and the Invite screen show them only to a key that can invite.
    openAdmin: adminOpener(store),
    detail: `Mode: ${manifest.mode} · Routes: ${routes.length}${__DEV__ ? ` · store ${app.epoch}` : ""}`,
  };
}

export const bootstrap: Bootstrap = {
  demo: demo && kept
    ? (() => {
        const start = initialOrigin(demo);
        return {
          initialOrigin: start.origin,
          initialError: start.error,
          // Empty: the first connect restores the kept choice (row 645).
          defaultRole: "",
          // The tabs hold the demo bar, whose address field corrects a public role that cannot connect.
          stageOf: (role) => (kept.choiceOf(role) === demo.identities.DEMO_OWN_KEY ? null : "group"),
          Bar: demoBarSlot(demo, kept),
          // The demo relay is open in every demo choice, so the Safety card says so too.
          safetyNote: `${demo.identities.DEMO_KEYS_PUBLIC} ${demo.copy.DEMO_RELAY_OPEN}`,
          // Row 625: the Relay card's relay-loss section (demo builds only).
          RelayCopy: demo.relayCopy.RelayCopyCard,
          // Row 675: the own-key join screen's status, Reconnect and way back.
          JoinStatus: demo.joinStatus.joinStatusSlot({
            subscribe: subscribeOwnKey,
            stopped: () => currentOwnKey?.joinStopped() ?? false,
            line: () => ownKeyLine(demo),
          }),
        };
      })()
    : null,
  connect,
};
