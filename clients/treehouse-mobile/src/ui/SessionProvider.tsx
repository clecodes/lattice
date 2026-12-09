import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import { Alert, AppState, Platform, Share } from "react-native";
import type { AppSession } from "../native/app_session";
import type { MobileIdentity } from "../native/custody";
import { writeExportFile } from "../native/export_file";
import { bindLifecycle, closeJoiner, openSessionTarget, watchCeremonySession } from "../native/lifecycle";
import type { LifecycleBinding } from "../native/lifecycle";
import type { TreehouseSession } from "../session/session";
import type { AdminCeremony } from "../session/ceremony/admin_saga";
import type { JoinerCeremony } from "../session/ceremony/joiner_saga";
import type { KeyCustody } from "../session/ports";
import { runExportHeld } from "./export_held";
import type { LaunchStage } from "./onboarding_view";
import type { StartGroupPort } from "./start_group_view";
import { recovery, threadsTab } from "./strings";
import { pubkeyFingerprint } from "../session/key_check";
import { HISTORY_INVALID } from "./trust_card";
import type { Palette } from "./theme";

// SessionProvider (M1a.7): holds the one app session for the running identity and hands it to the routes.
// It knows nothing of the demo: the composition root (src/composition.tsx) passes a Bootstrap that connects
// an identity to its routes and, in dev builds only, a demo bar slot. Lifecycle is bound here: foreground
// starts the link and syncs, background stops it (src/native/lifecycle.ts).

/** What a connect produced: the identity and, when this phone holds a group's routes, its app session. */
export interface Connected {
  /** Null before this phone has a key, or when its key cannot be read. */
  identity: MobileIdentity | null;
  /** Null when there is no group to open yet (onboarding, or a join ceremony still in progress). */
  app: AppSession | null;
  /** One dev line about the routes, or null. */
  detail: string | null;
  /** Where the launch goes (04 Navigation map, M2.1). The demo's public roles are always "group"; its own-key choice (row 632) is not. */
  stage: LaunchStage;
  /**
   * The join ceremony: without the demo, and in the demo's own-key choice (row 632); null for the demo's public
   * roles. `app()` is the session it opened for the saved Group, if any.
   */
  joiner: { ceremony: JoinerCeremony; custody: KeyCustody & { identity(realm: string): MobileIdentity | null }; app(): AppSession | null } | null;
  /**
   * Builds the admin's Invite ceremony over an app session (M2.4): its LocalStore and its route book. Called again
   * whenever the app session changes (a role switch, a re-sync, the joiner's Open). Null: no Invite on this build.
   */
  /** `after` is the previous ceremony's close(): the new one's steps wait for it to drain (row 670 review). */
  openAdmin: ((app: AppSession, after?: Promise<void>) => AdminCeremony) | null;
  /**
   * Row 641: Start a group, offered only by the demo's own-key composition on a demo relay with slots. Null in a
   * release build and in every other connect path.
   */
  startGroup?: StartGroupPort | null;
}

/** The demo bar's props, structurally (the composition root adapts src/demo's DemoBar to it). */
export interface DemoBarSlotProps {
  colors: Palette;
  role: string;
  onRole(role: string): void;
  originDraft: string;
  onOriginDraft(text: string): void;
  onReconnect(): void;
  detail?: string | null;
}

/** Row 625: the Relay card's relay-loss demo section, structurally (src/demo/RelayCopyCard.tsx). */
export interface RelayCopySlotProps {
  session: TreehouseSession | null;
  colors: Palette;
  addresses: readonly string[];
}

export interface Bootstrap {
  /** Null in a release build without EXPO_PUBLIC_TREEHOUSE_DEMO=1. */
  demo: {
    initialOrigin: string;
    /** Why the dev pointer was refused (never replaced by the public relay), or null. */
    initialError: string | null;
    defaultRole: string;
    Bar: ComponentType<DemoBarSlotProps>;
    /** The Safety card's demo line (04: the demo keys are public), from the demo fence. */
    safetyNote: string;
    /** Row 625: the Relay card's demo section, or absent. */
    RelayCopy?: ComponentType<RelayCopySlotProps>;
  } | null;
  connect(origin: string, role: string): Promise<Connected>;
}

export interface DemoControls {
  origin: string;
  role: string;
  setRole(role: string): void;
  originDraft: string;
  setOriginDraft(text: string): void;
  reconnect(): void;
  Bar: ComponentType<DemoBarSlotProps>;
  safetyNote: string;
  RelayCopy?: ComponentType<RelayCopySlotProps>;
}

export interface SessionContextValue {
  session: TreehouseSession | null;
  app: AppSession | null;
  identity: MobileIdentity | null;
  detail: string | null;
  loading: boolean;
  error: string | null;
  notice: string | null;
  setError(text: string | null): void;
  /** "You", a petname, or the key check (01: the transport realm is never shown). */
  displayName(pubkey: string, petname?: string | null): string;
  /**
   * 04 recovery and Group tab Export: write the held Space frames to a file and share that file (M1b.7). Offered
   * in every phase. Resolves to the file name written, or null when nothing was written (a refusal, or a failed
   * write, after which the D-31 text is shared instead so the export is never lost).
   */
  exportHeld(): Promise<string | null>;
  /** 04 recovery: re-sync from the relay into a fresh store, after confirmation. history_invalid only. */
  confirmResync(): void;
  /** True while a confirmed re-sync runs: a second one would be ignored, so the button is disabled. */
  resyncing: boolean;
  demo: DemoControls | null;
  /** The launch stage (M2.1). Null while the first connect runs. */
  stage: LaunchStage | null;
  /** The join ceremony without the demo and in the demo's own-key choice (row 632); null for the demo's public roles. */
  joiner: JoinerCeremony | null;
  /** The admin's Invite ceremony over the current app session (M2.4); null with no session. */
  admin: AdminCeremony | null;
  /** Rerun connect: the problem card's Retry, after the key store did not answer. */
  retry(): void;
  /** After Create key: read the new key's identity (the key check shows from now on). */
  keyCreated(): void;
  /** The joiner's "Open": finish the ceremony and install the session it opened as the app session. */
  finishJoin(): Promise<boolean>;
  /** Row 641: the demo's Start a group port, or null (release, and every other connect path). */
  startGroup: StartGroupPort | null;
}

const SessionContext = createContext<SessionContextValue | null>(null);

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SessionProvider({ boot, children }: { boot: Bootstrap; children: ReactNode }): React.JSX.Element {
  const appRef = useRef<AppSession | null>(null);
  const connectGenRef = useRef(0);
  // The re-sync in flight (it never rejects), so a second confirmation is ignored and a connect waits for it.
  const resyncRef = useRef<Promise<void> | null>(null);
  const lifecycleRef = useRef<LifecycleBinding | null>(null);
  // True once the latest connect has failed (a locked key store, an unreachable manifest) and nothing has
  // replaced it: the next foreground connects again, since a build without the demo bar has no Reconnect.
  const connectFailedRef = useRef(false);
  const [app, setApp] = useState<AppSession | null>(null);
  const [identity, setIdentity] = useState<MobileIdentity | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(boot.demo?.initialError ?? null);
  const [notice, setNotice] = useState<string | null>(null);
  const [resyncing, setResyncing] = useState(false);
  const [origin, setOrigin] = useState(boot.demo?.initialOrigin ?? "");
  // Bumped by Reconnect, so retrying the same origin still reconnects.
  const [attempt, setAttempt] = useState(0);
  const [originDraft, setOriginDraft] = useState(boot.demo?.initialOrigin ?? "");
  const [role, setRole] = useState(boot.demo?.defaultRole ?? "");
  // The demo is always the group stage, so its first render goes to the tabs as before M2.1, even if connect fails.
  const [stage, setStage] = useState<LaunchStage | null>(boot.demo ? "group" : null);
  const joinerRef = useRef<Connected["joiner"]>(null);
  const [joiner, setJoiner] = useState<JoinerCeremony | null>(null);
  const openAdminRef = useRef<Connected["openAdmin"]>(null);
  const adminRef = useRef<AdminCeremony | null>(null);
  const [admin, setAdmin] = useState<AdminCeremony | null>(null);
  const startGroupRef = useRef<StartGroupPort | null>(null);
  const [startGroup, setStartGroup] = useState<StartGroupPort | null>(null);

  /** Swap in a new app session and close the previous one. */
  const install = useCallback(async (next: AppSession | null) => {
    const previous = appRef.current;
    appRef.current = next;
    setApp(next);
    // The Invite ceremony follows the app session: rebuilt over the new one, never left on a closed one.
    if (previous !== next || adminRef.current === null) {
      // Not awaited: the old ceremony's running step may wait on the previous session, closed below. The new one
      // queues its steps behind that drain instead, so it never reads a record the old one is still writing.
      const drained = adminRef.current?.close();
      const built = next && openAdminRef.current ? openAdminRef.current(next, drained) : null;
      adminRef.current = built;
      setAdmin(built);
      if (built) void built.resume();
    }
    if (previous && previous !== next) await previous.close();
    if (!next) {
      setNotice(null);
      return;
    }
    // A session that opened while the app was already in the background must not keep its sockets (03).
    lifecycleRef.current?.reconcile();
    const history = next.session.read().history;
    setError(history.ok ? null : `${HISTORY_INVALID} (${history.reason})`);
    const carried = next.carryOver;
    const notices = [
      carried && !carried.ok ? `${recovery.carryOverFailed} (${carried.reason})` : null,
      ...next.adoptFailed.map((f) => `${f.replica}: ${f.reason}`),
    ].filter((n): n is string => n !== null);
    setNotice(notices.length > 0 ? notices.join("\n") : null);
  }, []);

  const connect = useCallback(
    async (targetOrigin: string, targetRole: string) => {
      // A later connect (role or origin switch, re-sync) supersedes this one.
      const generation = ++connectGenRef.current;
      const stale = () => generation !== connectGenRef.current;
      connectFailedRef.current = false;
      setLoading(true);
      if (boot.demo?.initialError) {
        setError(boot.demo.initialError);
        setLoading(false);
        return;
      }
      try {
        const installed = appRef.current;
        await install(null);
        // A join ceremony's session that was never installed (still joining) is closed by a reconnect too, with
        // the app session it opened (the replica database handle).
        const previousJoiner = joinerRef.current;
        joinerRef.current = null;
        setJoiner(null);
        await closeJoiner(previousJoiner, installed);
        startGroupRef.current?.close();
        startGroupRef.current = null;
        setStartGroup(null);
        // The previous session is gone, so its key and route line go with it: a connect that then fails must not
        // leave the Group tab and the banner showing a key that has no session.
        if (!stale()) {
          setIdentity(null);
          setDetail(null);
        }
        // A re-sync still running may save its store pointer; this connect reads the pointer only after it settles,
        // so the session opened here and the next launch name the same store.
        await resyncRef.current;
        if (stale()) return;
        const connected = await boot.connect(targetOrigin, targetRole);
        if (stale()) {
          await connected.app?.close();
          await closeJoiner(connected.joiner, connected.app);
          connected.startGroup?.close();
          return;
        }
        setIdentity(connected.identity);
        setDetail(connected.detail);
        joinerRef.current = connected.joiner;
        setJoiner(connected.joiner?.ceremony ?? null);
        startGroupRef.current = connected.startGroup ?? null;
        setStartGroup(connected.startGroup ?? null);
        setStage(connected.stage);
        openAdminRef.current = connected.openAdmin;
        await install(connected.app);
        if (connected.stage === "key_unavailable" && connected.detail) setError(connected.detail);
      } catch (err) {
        if (!stale()) {
          setError(errorText(err));
          connectFailedRef.current = true;
        }
      } finally {
        if (!stale()) setLoading(false);
      }
    },
    [boot, install],
  );

  useEffect(() => {
    void connect(origin, role);
  }, [connect, origin, role, attempt]);

  useEffect(
    () => () => {
      connectGenRef.current++;
      startGroupRef.current?.close();
      void install(null);
    },
    [install],
  );

  // Lifecycle (03): through a ref, because a re-sync or a role switch replaces the session.
  useEffect(() => {
    // The installed app session, else the join ceremony's session before Open installs it (M2.2).
    const open = openSessionTarget(() => [appRef.current?.session, joinerRef.current?.app()?.session]);
    const binding = bindLifecycle(AppState, {
      foreground: async () => {
        // The connect failed and left no session (the key store was locked at launch, for one): connect again
        // now the app is back. A connect in flight, or one that succeeded with no group, is left alone.
        if (connectFailedRef.current) {
          connectFailedRef.current = false;
          setAttempt((n) => n + 1);
          return;
        }
        return open.foreground();
      },
      background: () => open.background(),
    });
    lifecycleRef.current = binding;
    return () => {
      lifecycleRef.current = null;
      binding();
    };
  }, []);

  // A join ceremony opens its session on Confirm (or on resume, before this effect runs): one that opened while
  // the app was already in the background is stopped, as install() does for the app session (03 Lifecycle).
  useEffect(() => {
    if (!joiner) return;
    return watchCeremonySession({
      subscribe: (listener) => joiner.subscribe(listener),
      opened: () => joinerRef.current?.app() ?? null,
      installed: () => appRef.current,
      reconcile: () => lifecycleRef.current?.reconcile(),
    });
  }, [joiner]);

  const exportHeld = useCallback(async (): Promise<string | null> => {
    // The export belongs to the app session it started from: after a role or origin switch or a re-sync replaces
    // that session, runExportHeld writes, shares and reports nothing more (src/ui/export_held.ts).
    const from = appRef.current;
    if (!from) return null;
    return runExportHeld({
      session: from.session,
      current: () => appRef.current === from,
      ios: Platform.OS === "ios",
      write: writeExportFile,
      share: (content, options) => Share.share(content, options),
      setError,
    });
  }, []);

  const confirmResync = useCallback(() => {
    const current = appRef.current;
    if (!current) return;
    Alert.alert(recovery.resyncTitle, recovery.confirmResync, [
      { text: recovery.cancel, style: "cancel" },
      {
        text: recovery.confirm,
        style: "destructive",
        onPress: () => {
          // A reconnect or role switch while the alert was open replaced the session: this alert is stale
          // and must not re-sync the old identity over the new one (closing review, Neon).
          if (appRef.current !== current) return;
          // One re-sync at a time: a second confirmation would close this session under the first one's result.
          if (resyncRef.current) return;
          const generation = ++connectGenRef.current;
          const stillCurrent = () => generation === connectGenRef.current;
          const run = (async () => {
            try {
              // Superseded before its pointer is saved, the re-sync saves nothing (resync_superseded).
              const fresh = await current.resync(stillCurrent);
              if (!stillCurrent()) {
                await fresh.close();
                return;
              }
              await install(fresh);
            } catch (err) {
              if (stillCurrent()) setError(errorText(err));
            }
          })();
          resyncRef.current = run;
          setResyncing(true);
          void run.finally(() => {
            if (resyncRef.current === run) {
              resyncRef.current = null;
              setResyncing(false);
            }
          });
        },
      },
    ]);
  }, [install]);

  const retry = useCallback(() => {
    setError(null);
    setAttempt((n) => n + 1);
  }, []);

  const keyCreated = useCallback(() => {
    const id = joinerRef.current?.custody.identity("mobile-device") ?? null;
    if (id) setIdentity(id);
  }, []);

  const finishJoin = useCallback(async (): Promise<boolean> => {
    const current = joinerRef.current;
    if (!current) return false;
    const finished = await current.ceremony.finish();
    const opened = current.app();
    if (!finished.ok || !opened) return false;
    // The one session the ceremony opened becomes the app session; lifecycle binds to it through install.
    await install(opened);
    setStage("group");
    return true;
  }, [install]);

  const displayName = useCallback(
    (pubkey: string, petname?: string | null) => {
      if (identity && pubkey === identity.publicKeyBase64) return threadsTab.you;
      return petname || threadsTab.keyCheck(pubkeyFingerprint(pubkey));
    },
    [identity],
  );

  const demo = useMemo<DemoControls | null>(
    () =>
      boot.demo
        ? {
            origin,
            role,
            setRole,
            originDraft,
            setOriginDraft,
            reconnect: () => {
              setOrigin(originDraft.trim() || boot.demo!.initialOrigin);
              setAttempt((n) => n + 1);
            },
            Bar: boot.demo.Bar,
            safetyNote: boot.demo.safetyNote,
            ...(boot.demo.RelayCopy ? { RelayCopy: boot.demo.RelayCopy } : {}),
          }
        : null,
    [boot, origin, role, originDraft],
  );

  const value = useMemo<SessionContextValue>(
    () => ({
      session: app?.session ?? null,
      app,
      identity,
      detail,
      loading,
      error,
      notice,
      setError,
      displayName,
      exportHeld,
      confirmResync,
      resyncing,
      demo,
      stage,
      joiner,
      admin,
      retry,
      keyCreated,
      finishJoin,
      startGroup,
    }),
    [app, identity, detail, loading, error, notice, displayName, exportHeld, confirmResync, resyncing, demo, stage, joiner, admin, retry, keyCreated, finishJoin, startGroup],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession outside SessionProvider");
  return value;
}
