// Lifecycle (03, M1a.7): foreground starts the link and syncs; background stops it and closes the sockets.
// No background work is scheduled. The binder takes React Native's AppState (or a stand-in with the same
// shape, for Core tests) so this file imports nothing native itself.

/** The slice of React Native's AppState the binder uses (`AppState.currentState`, the "change" event). */
export interface AppStateLike {
  currentState: string | null | undefined;
  addEventListener(type: "change", listener: (state: string) => void): { remove(): void };
}

export interface LifecycleTarget {
  foreground(): Promise<unknown>;
  background(): Promise<unknown>;
}

/**
 * Bind app state changes to the target. `active` foregrounds and `background` backgrounds; `inactive` (iOS
 * transitions, the app switcher) does nothing. Transitions run one at a time in arrival order, so the link
 * never starts while a stop is still closing it, and a repeated state collapses into one transition. A failing
 * transition does not stop the next. The state at bind time counts as applied: the app session's open already
 * went online for an active launch. Returns the unbinder, with `reconcile()`: call it after a new session is
 * installed, so a session that opened (and went online) while the app was already in the background is
 * stopped, queued behind any transition still running.
 */
export type LifecycleBinding = (() => void) & { reconcile(): void };

export function bindLifecycle(appState: AppStateLike, target: LifecycleTarget): LifecycleBinding {
  let applied: "active" | "background" | null =
    appState.currentState === "active" ? "active" : appState.currentState === "background" ? "background" : null;
  let queue: Promise<void> = Promise.resolve();
  let bound = true;

  const run = (next: "active" | "background") => {
    queue = queue.then(async () => {
      if (!bound) return;
      try {
        await (next === "active" ? target.foreground() : target.background());
      } catch {
        // The session reports link failures in its read models; the next transition still runs.
      }
    });
  };

  const subscription = appState.addEventListener("change", (state) => {
    const next = state === "active" ? "active" : state === "background" ? "background" : null;
    if (!next || next === applied) return;
    applied = next;
    run(next);
  });

  const unbind = () => {
    bound = false;
    subscription.remove();
  };
  return Object.assign(unbind, {
    reconcile() {
      // Only background needs re-applying: an installed session's open already went online.
      if (applied === "background") run("background");
    },
  });
}

/**
 * The target over whichever session is open now, in order: the installed app session, else the session a join
 * ceremony opened before Open installs it (M2.2). Leaving the app to share the acceptance must stop that
 * session's feed and sockets too (03 Lifecycle); with neither open a transition does nothing.
 */
export function openSessionTarget(sessions: () => readonly (LifecycleTarget | null | undefined)[]): LifecycleTarget {
  const current = () => sessions().find((s): s is LifecycleTarget => s !== null && s !== undefined) ?? null;
  return {
    foreground: async () => current()?.foreground(),
    background: async () => current()?.background(),
  };
}

/**
 * Closes a join ceremony that is being dropped (a reconnect, or a connect that was superseded), with the app
 * session it opened: the ceremony's own close stops only the Treehouse session, and the replica database handle
 * belongs to the app session. `installed` is the app session the caller closes itself (the ceremony's session
 * once Open installed it), so that one is not closed twice.
 */
export async function closeJoiner(
  joiner: { ceremony: { close(): Promise<void> }; app(): { close(): Promise<void> } | null } | null | undefined,
  installed: unknown,
): Promise<void> {
  if (!joiner) return;
  try {
    await joiner.ceremony.close();
  } finally {
    // Read after the ceremony's close, which waits for an open still in flight: that session is closed too.
    const held = joiner.app();
    if (held && held !== installed) await held.close();
  }
}

/**
 * Watches a join ceremony's session before Open installs it, and calls `reconcile` (a LifecycleBinding's)
 * whenever a session other than the installed one becomes open, so one that opened while the app was in the
 * background is stopped (03 Lifecycle). The session already open when watching starts counts as new: connect's
 * resume opens the saved Group's session before the provider watches it (row 624 review round 2). Returns the
 * unsubscriber.
 */
export function watchCeremonySession(opts: {
  subscribe(listener: () => void): () => void;
  opened(): unknown;
  installed(): unknown;
  reconcile(): void;
}): () => void {
  let seen: unknown = null;
  const check = () => {
    const now = opts.opened() ?? null;
    if (now !== null && now !== seen && now !== opts.installed()) opts.reconcile();
    seen = now;
  };
  check();
  return opts.subscribe(check);
}
