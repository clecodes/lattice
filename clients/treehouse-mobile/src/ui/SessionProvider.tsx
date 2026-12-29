import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ComponentType, ReactNode } from "react";
import { Alert, AppState, Platform, Share } from "react-native";
import type { AppSession } from "../native/app_session";
import type { MobileIdentity } from "../native/custody";
import { writeExportFile } from "../native/export_file";
import { bindLifecycle } from "../native/lifecycle";
import type { LifecycleBinding } from "../native/lifecycle";
import { createSessionOwner } from "../native/session_owner";
import type { Connected, Lease } from "../native/session_owner";
import type { TreehouseSession } from "../session/session";
import type { AdminCeremony } from "../session/ceremony/admin_saga";
import type { JoinerCeremony } from "../session/ceremony/joiner_saga";
import type { RejoinCeremony } from "../session/ceremony/rejoin";
import { runExportHeld } from "./export_held";
import type { LaunchStage } from "./onboarding_view";
import type { StartGroupPort } from "./start_group_view";
import { recovery, threadsTab } from "./strings";
import { pubkeyFingerprint } from "../session/key_check";
import { HISTORY_INVALID } from "./trust_card";
import type { Palette } from "./theme";

// SessionProvider (M1a.7): holds the one app session for the running identity and hands it to the routes.
// Since the session owner (src/native/session_owner.ts) opens and closes every session, this is a view of its snapshot.
// It knows nothing of the demo: the composition root (src/composition.tsx) passes a Bootstrap that connects
// an identity to its routes and, in dev builds only, a demo bar slot. Lifecycle is bound here: foreground
// starts the link and syncs, background stops it (src/native/lifecycle.ts).

export type { Connected } from "../native/session_owner";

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

/** Row 675: the join screen's demo slot, structurally (src/demo/JoinStatus.tsx). */
export interface JoinStatusSlotProps {
  /** The screen already offers a way to connect again. */
  hasReconnect: boolean;
  onReconnect(): void;
  onRole(role: string): void;
}

export interface Bootstrap {
  /** Null in a release build without EXPO_PUBLIC_TREEHOUSE_DEMO=1. */
  demo: {
    initialOrigin: string;
    /** Why the dev pointer was refused (never replaced by the public relay), or null. */
    initialError: string | null;
    defaultRole: string;
    /** The stage `role` is shown at while it connects, also when that fails; null keeps the one before. */
    stageOf(role: string): LaunchStage | null;
    Bar: ComponentType<DemoBarSlotProps>;
    /** The Safety card's demo line (04: the demo keys are public), from the demo fence. */
    safetyNote: string;
    /** Row 625: the Relay card's demo section, or absent. */
    RelayCopy?: ComponentType<RelayCopySlotProps>;
    /** Row 675: the join screen's demo status and actions, or absent. */
    JoinStatus?: ComponentType<JoinStatusSlotProps>;
  } | null;
  /** Registers everything it creates with `lease`, which closes it (03, One owner, one lease). */
  connect(lease: Lease, origin: string, role: string): Promise<Connected>;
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
  JoinStatus?: ComponentType<JoinStatusSlotProps>;
}

export interface SessionContextValue {
  /** The current connect's number: a screen drops what it kept for another one (03, One owner, one lease). */
  lease: number;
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
  /** Joining the saved Group again after a removal (row 636); null while connecting and where there is no join. */
  rejoin: RejoinCeremony | null;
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

/** The lines an installed session shows: history that failed its check, and a carry-over or route left behind. */
function describe(app: AppSession): { error: string | null; notice: string | null } {
  const history = app.session.read().history;
  const carried = app.carryOver;
  const notices = [
    carried && !carried.ok ? `${recovery.carryOverFailed} (${carried.reason})` : null,
    ...app.adoptFailed.map((f) => `${f.replica}: ${f.reason}`),
  ].filter((n): n is string => n !== null);
  return { error: history.ok ? null : `${HISTORY_INVALID} (${history.reason})`, notice: notices.length > 0 ? notices.join("\n") : null };
}

export function SessionProvider({ boot, children }: { boot: Bootstrap; children: ReactNode }): React.JSX.Element {
  const lifecycleRef = useRef<LifecycleBinding | null>(null);
  const initialError = boot.demo?.initialError ?? null;
  // The demo is always the group stage, so its first render goes to the tabs as before M2.1, even if connect fails.
  const [owner] = useState(() =>
    createSessionOwner({ stage: boot.demo ? "group" : null, error: initialError, describe, opened: () => lifecycleRef.current?.reconcile() }),
  );
  const { lease, app, identity, detail, error, notice, resyncing, stage, joiner, rejoin, admin, startGroup, ...now } = useSyncExternalStore(owner.subscribe, owner.snapshot);
  // A refused dev pointer connects to nothing.
  const loading = now.loading && initialError === null;
  const setError = owner.setError;
  const [origin, setOrigin] = useState(boot.demo?.initialOrigin ?? "");
  // Bumped by Reconnect, so retrying the same origin still reconnects.
  const [attempt, setAttempt] = useState(0);
  const [originDraft, setOriginDraft] = useState(boot.demo?.initialOrigin ?? "");
  const [role, setRole] = useState(boot.demo?.defaultRole ?? "");
  useEffect(() => {
    if (initialError === null) void owner.connect((held) => boot.connect(held, origin, role), boot.demo?.stageOf(role) ?? null);
  }, [owner, boot, initialError, origin, role, attempt]);

  useEffect(() => () => void owner.end().catch(() => undefined), [owner]);

  // Lifecycle (03): over the session the current lease opened last, the join ceremony's before Open included (M2.2).
  useEffect(() => {
    const binding = bindLifecycle(AppState, {
      foreground: async () => {
        // The connect failed and left no session (the key store was locked at launch, for one): connect again
        // now the app is back. A connect in flight, or one that succeeded with no group, is left alone.
        if (owner.snapshot().failed) {
          // As Retry: the failure's line goes, so it does not outlive a connect that works.
          owner.setError(null);
          return setAttempt((n) => n + 1);
        }
        return owner.target.foreground();
      },
      background: () => owner.target.background(),
    });
    lifecycleRef.current = binding;
    return () => {
      lifecycleRef.current = null;
      binding();
    };
  }, [owner]);

  const exportHeld = useCallback(async (): Promise<string | null> => {
    // The export belongs to the app session it started from: after a role or origin switch or a re-sync replaces
    // that session, runExportHeld writes, shares and reports nothing more (src/ui/export_held.ts).
    const from = owner.snapshot().app;
    if (!from) return null;
    return runExportHeld({
      session: from.session,
      current: () => owner.snapshot().app === from,
      ios: Platform.OS === "ios",
      write: writeExportFile,
      share: (content, options) => Share.share(content, options),
      setError,
    });
  }, [owner, setError]);

  const confirmResync = useCallback(() => {
    const from = owner.snapshot().app;
    if (!from) return;
    Alert.alert(recovery.resyncTitle, recovery.confirmResync, [
      { text: recovery.cancel, style: "cancel" },
      // The owner ignores it when a reconnect or role switch replaced that session while the alert was open, and
      // when another re-sync runs (closing review, Neon).
      { text: recovery.confirm, style: "destructive", onPress: () => void owner.resync(from) },
    ]);
  }, [owner]);

  const retry = useCallback(() => {
    setError(null);
    setAttempt((n) => n + 1);
  }, [setError]);

  // Row 636: a confirmed or cancelled rejoin whose routes the session does not dial connects once more.
  useEffect(() => {
    if (!rejoin) return;
    let asked = false;
    const follow = () => {
      if (asked || !rejoin.state().redial) return;
      asked = true;
      retry();
    };
    follow();
    return rejoin.subscribe(follow);
  }, [rejoin, retry]);

  const keyCreated = owner.keyCreated;
  const finishJoin = owner.finishJoin;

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
            ...(boot.demo.JoinStatus ? { JoinStatus: boot.demo.JoinStatus } : {}),
          }
        : null,
    [boot, origin, role, originDraft],
  );

  const value = useMemo<SessionContextValue>(
    () => ({
      lease,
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
      rejoin,
      admin,
      retry,
      keyCreated,
      finishJoin,
      startGroup,
    }),
    [lease, setError, app, identity, detail, loading, error, notice, displayName, exportHeld, confirmResync, resyncing, demo, stage, joiner, rejoin, admin, retry, keyCreated, finishJoin, startGroup],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession outside SessionProvider");
  return value;
}
