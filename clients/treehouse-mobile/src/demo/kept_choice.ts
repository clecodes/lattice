import type { LocalStore } from "../local/local_store";
import { DEMO_ROLES, demoChoice, restoredChoice, type DemoChoice } from "./identities";

// Demo only (row 645): the demo bar's choice across relaunches. An empty role stands for the kept choice, resolved
// once per launch. A choice is kept only after its connect succeeded, so a relay that could not be reached leaves
// the last working one; a key problem keeps the first public role, so a relaunch does not return to its card.

export interface KeptConnect {
  /** The connect's lease: one that ended keeps nothing. */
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
  connect<T extends { stage: string }>(at: KeptConnect, run: (choice: DemoChoice) => Promise<T>): Promise<T>;
}

/** `onLaunch`: the launch's choice was read, so an empty role now stands for it. */
export function createKeptChoice(onLaunch: () => void): KeptChoice {
  let launched: DemoChoice | null = null;
  const choiceOf = (role: string) => (role === "" ? (launched ?? DEMO_ROLES[0]) : demoChoice(role));
  return {
    choiceOf,
    async connect(at, run) {
      if (at.role === "" && launched === null) {
        launched = restoredChoice(at.store.setting("demoChoice"), at.origin, at.joinRecord);
        onLaunch();
      }
      const choice = choiceOf(at.role);
      const connected = await run(choice);
      if (!at.lease.live) return connected;
      const keep = connected.stage === "key_mismatch" || connected.stage === "key_unavailable" ? DEMO_ROLES[0] : choice;
      // A failed save never fails the connect.
      await at.store
        .setSetting("demoChoice", { choice: keep, origin: at.origin })
        .catch((error: unknown) => console.warn("could not keep the demo choice", error));
      return connected;
    },
  };
}
