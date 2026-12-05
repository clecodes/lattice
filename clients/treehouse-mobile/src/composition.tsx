import React from "react";
import { ExpoSecureStoreKeyStore } from "./native/custody";
import { keychainCustody } from "./native/keychain_custody";
import { forgetOnReject, openAppSession, openSavedGroup } from "./native/app_session";
import type { AppRoute, AppSession, AppSessionDeps } from "./native/app_session";
import { openExpoLegacyDb, readLegacyProfiles } from "./native/legacy_snapshot";
import type { LegacyDb } from "./native/legacy_snapshot";
import { openExpoReplicaDb } from "./native/sqlite_replica_store";
import { openExpoLocalStore } from "./local/sqlite_local_store";
import type { LocalStore } from "./local/local_store";
import { createAdminCeremony } from "./session/ceremony/admin_saga";
import { createJoinerCeremony } from "./session/ceremony/joiner_saga";
import { JOINER_CEREMONY_ID } from "./session/ceremony/types";
import { systemClock } from "./session/memory/clock";
import { launchStage, problemLine } from "./ui/onboarding_view";
import { identityMismatchCopy } from "./ui/strings";
import type { Bootstrap, Connected, DemoBarSlotProps } from "./ui/SessionProvider";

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
}
const demo: DemoModules | null = DEMO_ENABLED
  ? {
      manifest: require("./demo/manifest"),
      identities: require("./demo/identities"),
      bar: require("./demo/DemoBar"),
    }
  : null;

type DemoManifest = import("./demo/manifest").DemoEndpointsManifest;

const keyStore = new ExpoSecureStoreKeyStore();
// The device-local store: one expo-sqlite file for the app's lifetime. No memory fallback (M1a.3).
let local: Promise<LocalStore> | null = null;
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
function adminOpener(store: LocalStore): (app: AppSession) => ReturnType<typeof createAdminCeremony> {
  return (app) => createAdminCeremony({ session: app.session, local: store, routes: () => app.routeConfig });
}

function routesOf(manifest: DemoManifest): AppRoute[] {
  return manifest.endpoints
    .filter((ep) => ep.product === "Treehouse.Space" || ep.product === "Treehouse.Thread")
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

function demoBarSlot(modules: DemoModules): React.ComponentType<DemoBarSlotProps> {
  const { DEMO_ROLES } = modules.identities;
  const isRole = (r: string): r is (typeof DEMO_ROLES)[number] => (DEMO_ROLES as readonly string[]).includes(r);
  const Bar = modules.bar.DemoBar;
  return function DemoBarSlot(props: DemoBarSlotProps) {
    return <Bar {...props} role={isRole(props.role) ? props.role : DEMO_ROLES[0]} />;
  };
}

/**
 * Without the demo (M2.1): read this phone's key without creating one (04: the key is created only from the
 * Trust card), then route by the launch stage. A key store that does not answer is custody "unavailable": 04's
 * line and the problem card with Retry, never a new key (07 STOP 5). The join ceremony opens the one app session
 * for the saved Group; the provider installs that same session once the joiner is in.
 */
async function connectOwn(): Promise<Connected> {
  // A failed open is not kept, so Retry opens the file again (as the demo connect does).
  local ??= forgetOnReject(openExpoLocalStore(), (failed) => {
    if (local === failed) local = null;
  });
  const store = await local;
  const custody = keychainCustody(keyStore);
  const status = await custody.status();
  if (status === "unavailable")
    return { identity: null, app: null, detail: identityMismatchCopy.key_unavailable, stage: "key_unavailable", joiner: null, openAdmin: null };
  let opened: AppSession | null = null;
  const ceremony = createJoinerCeremony({
    custody,
    local: store,
    now: () => Date.now(),
    async openGroup(group) {
      const identity = custody.identity(group.localRealm);
      if (!identity) throw new Error("identity_unavailable");
      if (opened) await opened.close();
      opened = await openSavedGroup(appDeps(store), identity, group);
      return opened.session;
    },
  });
  // Resume opens the saved Group's session when the ceremony is at routes_saved or later.
  await ceremony.resume();
  const custodyNow = (await custody.status()) === "available" ? "available" : status;
  const saved = store.ceremony(JOINER_CEREMONY_ID);
  const stage = launchStage({
    custody: custodyNow,
    ceremonyStep: saved?.step ?? null,
    groupSaved: store.group() !== null,
    ceremonyOwnKey: saved === null || saved.recipient === (await custody.publicKey()),
  });
  // A saved Group for a key this phone does not hold: the problem card, and no session over that history.
  if (stage === "key_mismatch")
    return { identity: null, app: null, detail: problemLine(stage, custodyNow), stage, joiner: null, openAdmin: null };
  const group = store.group();
  const identity = custody.identity(group?.localRealm ?? "mobile-device");
  if (stage === "group" && opened === null && group && identity) opened = await openSavedGroup(appDeps(store), identity, group);
  return {
    identity,
    app: stage === "group" ? opened : null,
    detail: null,
    stage,
    joiner: { ceremony, custody, app: () => opened },
    openAdmin: adminOpener(store),
  };
}

async function connect(origin: string, role: string): Promise<Connected> {
  if (!demo) return connectOwn();
  const { DEMO_ROLES } = demo.identities;
  const demoRole = (DEMO_ROLES as readonly string[]).includes(role) ? (role as (typeof DEMO_ROLES)[number]) : DEMO_ROLES[0];
  const manifest = await demo.manifest.fetchDemoEndpoints(origin);
  const identity = await demo.identities.loadDemoIdentity(origin, demoRole);
  // A failed open is not kept, so Reconnect opens the file again (no restart needed).
  local ??= forgetOnReject(openExpoLocalStore(), (failed) => {
    if (local === failed) local = null;
  });
  const store = await local;
  const app = await openAppSession(appDeps(store), { identity, routes: routesOf(manifest) });
  return {
    identity,
    app,
    stage: "group",
    joiner: null,
    // The demo roles share one LocalStore: the saga reads only the ceremonies of the Space and key it holds now,
    // and the People tab and the Invite screen show them only to a key that can invite.
    openAdmin: adminOpener(store),
    detail: `Mode: ${manifest.mode} · Routes: ${routesOf(manifest).length}${__DEV__ ? ` · store ${app.epoch}` : ""}`,
  };
}

export const bootstrap: Bootstrap = {
  demo: demo
    ? (() => {
        const start = initialOrigin(demo);
        return {
          initialOrigin: start.origin,
          initialError: start.error,
          defaultRole: demo.identities.DEMO_ROLES[0],
          Bar: demoBarSlot(demo),
          safetyNote: demo.identities.DEMO_KEYS_PUBLIC,
        };
      })()
    : null,
  connect,
};
