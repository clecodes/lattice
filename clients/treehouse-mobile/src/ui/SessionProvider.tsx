import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import { Alert, AppState, Platform, Share } from "react-native";
import type { AppSession } from "../native/app_session";
import type { MobileIdentity } from "../native/custody";
import { writeExportFile } from "../native/export_file";
import { bindLifecycle, openSessionTarget, watchCeremonySession } from "../native/lifecycle";
import type { LifecycleBinding } from "../native/lifecycle";
import type { TreehouseSession } from "../session/session";
import type { AdminCeremony } from "../session/ceremony/admin_saga";
import type { JoinerCeremony } from "../session/ceremony/joiner_saga";
import type { KeyCustody } from "../session/ports";
import type { LaunchStage } from "./onboarding_view";
import type { StartGroupPort } from "./start_group_view";
import { exportFile, recovery, refusalCopy, threadsTab } from "./strings";
import { pubkeyFingerprint } from "./key_check";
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
  openAdmin: ((app: AppSession) => AdminCeremony) | null;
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
  const lifecycleRef = useRef<LifecycleBinding | null>(null);
  const [app, setApp] = useState<AppSession | null>(null);
  const [identity, setIdentity] = useState<MobileIdentity | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(boot.demo?.initialError ?? null);
  const [notice, setNotice] = useState<string | null>(null);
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
      adminRef.current?.close();
      const built = next && openAdminRef.current ? openAdminRef.current(next) : null;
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
      setLoading(true);
      if (boot.demo?.initialError) {
        setError(boot.demo.initialError);
        setLoading(false);
        return;
      }
      try {
        await install(null);
        // A join ceremony's session that was never installed (still joining) is closed by a reconnect too.
        const previousJoiner = joinerRef.current;
        joinerRef.current = null;
        setJoiner(null);
        await previousJoiner?.ceremony.close();
        startGroupRef.current?.close();
        startGroupRef.current = null;
        setStartGroup(null);
        if (stale()) return;
        const connected = await boot.connect(targetOrigin, targetRole);
        if (stale()) {
          await connected.app?.close();
          await connected.joiner?.ceremony.close();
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
        if (!stale()) setError(errorText(err));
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
    const binding = bindLifecycle(
      AppState,
      openSessionTarget(() => [appRef.current?.session, joinerRef.current?.app()?.session]),
    );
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
    const session = appRef.current?.session;
    if (!session) return null;
    try {
      const exported = await session.exportSpaceFrames();
      if (!exported.ok) {
        setError(refusalCopy[exported.reason]);
        return null;
      }
      let written: { uri: string } | null = null;
      try {
        written = await writeExportFile(exported.value.fileName, exported.value.text);
      } catch {
        written = null;
      }
      if (written) {
        // Share's `url` is iOS only (reactnative.dev/docs/share); Android shares the same text as `message`.
        const content = Platform.OS === "ios" ? { url: written.uri, title: exported.value.fileName } : { message: exported.value.text, title: exported.value.fileName };
        await Share.share(content, { subject: recovery.exportTitle });
        return exported.value.fileName;
      }
      // The file could not be written: say so, then share the same D-31 text so the export is not lost.
      setError(exportFile.writeFailed);
      await Share.share({ message: exported.value.text, title: exported.value.fileName }, { subject: recovery.exportTitle });
      return null;
    } catch (err) {
      setError(errorText(err));
      return null;
    }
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
          const generation = ++connectGenRef.current;
          void (async () => {
            try {
              const fresh = await current.resync();
              if (generation !== connectGenRef.current) {
                await fresh.close();
                return;
              }
              await install(fresh);
            } catch (err) {
              setError(errorText(err));
            }
          })();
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
      demo,
      stage,
      joiner,
      admin,
      retry,
      keyCreated,
      finishJoin,
      startGroup,
    }),
    [app, identity, detail, loading, error, notice, displayName, exportHeld, confirmResync, demo, stage, joiner, admin, retry, keyCreated, finishJoin, startGroup],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession outside SessionProvider");
  return value;
}
