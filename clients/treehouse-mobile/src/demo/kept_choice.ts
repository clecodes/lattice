import type { LocalStore } from "../local/local_store";
import { DEMO_OWN_KEY, DEMO_ROLES, demoChoice, restoredChoice, type DemoChoice } from "./identities";

// Demo only (row 645): the demo bar's choice across relaunches. An empty role stands for the kept choice, resolved
// once per launch. A choice is kept only once its connect is what the screens show, so a relay that could not be
// reached leaves the last working one. After a key problem, or a restored own key that ends on onboarding (its
// key is gone), a kept own key gives way to the first public role: a relaunch must not return to a screen without the
// demo bar.

export interface KeptConnect {
  /** The connect's lease: one that ended before its choice was read runs nothing. */
  lease: { readonly live: boolean };
  store: LocalStore;
  origin: string;
  role: string;
  /** A saved Group, or a join past its key. */
  joinRecord: boolean;
}

export interface KeptChoice {
  /** The choice a role stands for now. */
  choiceOf(role: string): DemoChoice;
  /** Tapping `next` would change nothing. False until the launch's choice was read: a tap before that decides it. */
  isShown(role: string, next: string): boolean;
  /** The result's `shown` keeps the choice; the session owner calls it. */
  connect<T extends { stage: string }>(at: KeptConnect, run: (choice: DemoChoice) => Promise<T>): Promise<T & { shown(): void }>;
}

/** `onLaunch`: the launch's choice was read, so an empty role now stands for it. */
export function createKeptChoice(onLaunch: () => void): KeptChoice {
  let launched: DemoChoice | null = null;
  const choiceOf = (role: string) => (role === "" ? (launched ?? DEMO_ROLES[0]) : demoChoice(role));
  return {
    choiceOf,
    isShown: (role, next) => (role !== "" || launched !== null) && next === choiceOf(role),
    async connect(at, run) {
      if (!at.lease.live) throw new Error("connect_superseded");
      if (at.role === "" && launched === null) {
        launched = restoredChoice(at.store.setting("demoChoice"), at.origin, at.joinRecord);
        onLaunch();
      }
      const choice = choiceOf(at.role);
      const connected = await run(choice);
      const { stage } = connected;
      const noWayBack = stage === "key_mismatch" || stage === "key_unavailable" || (stage === "onboarding" && at.role === "");
      return {
        ...connected,
        shown() {
          // Only a kept own key leads back there: any other kept choice stays.
          if (noWayBack && at.store.setting("demoChoice").choice !== DEMO_OWN_KEY) return;
          at.store
            .setSetting("demoChoice", { choice: noWayBack ? DEMO_ROLES[0] : choice, origin: at.origin })
            .catch((error: unknown) => console.warn("could not keep the demo choice", error));
        },
      };
    },
  };
}
