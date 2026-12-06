import { atOrAfter, JOINER_STEPS } from "../session/ceremony/types";
import type { JoinerStep } from "../session/ceremony/types";
import type { StartGroupView } from "./start_group_view";
import { HOSTING_SENTENCE, identityMismatchCopy, KEY_CREATION_FAILED, onboarding, phaseCopy } from "./strings";

// Onboarding (04, M2.1), as pure view helpers so Core tests run them: the launch stage, the trust card's
// lines, the key-creation state and the Choose screen. No react, react-native or expo here.

/**
 * Where a launch goes (04 Navigation map): no key, a ceremony in progress, a saved group, or a problem:
 * key_unavailable (the key store did not answer) or key_mismatch (a saved Group belongs to a key this phone
 * does not hold now). Both are problem cards; neither creates or replaces a key.
 */
export type LaunchStage = "onboarding" | "joining" | "group" | "key_unavailable" | "key_mismatch";

/**
 * True when the tabs must hand back to `/`: a stage is known and it is not the Group. No stage yet (connecting,
 * or a failed connect showing its banner) stays, as does the demo, which is always the group stage.
 */
export const tabsLeaveFor = (stage: LaunchStage | null): boolean => stage !== null && stage !== "group";

export interface LaunchFacts {
  custody: "none" | "available" | "unavailable";
  /** The joiner ceremony's saved step, or null when there is no record. */
  ceremonyStep: string | null;
  /** True when a Group is saved on this phone. */
  groupSaved: boolean;
  /** False when the saved ceremony record names another key than the one in custody (default true). */
  ceremonyOwnKey?: boolean;
  /**
   * Row 641 (set only by the demo composition): a saved start that already claimed relay slots for its key. Unset
   * in release. Like a saved Group, it binds the key: without one it is key_mismatch, never Create key.
   */
  startBound?: boolean;
  /** False when that start record names another key than the one in custody (default true). */
  startOwnKey?: boolean;
}

/**
 * The launch stage. A key that cannot be read is a problem, never "no key" (that would route to creating
 * one). With a key: a finished ceremony over a saved Group is the Group; any other saved step after the key
 * is the join ceremony, resumed at that step; a key with nothing else goes back to Choose.
 */
export function launchStage(facts: LaunchFacts): LaunchStage {
  if (facts.custody === "unavailable") return "key_unavailable";
  // A Group saved from an offer is bound to the key that confirmed it (03 Lifecycle: key missing with history
  // present is a problem; never auto-create a key). A record before routes_saved binds nothing.
  const bound = facts.groupSaved || facts.startBound === true || atOrAfter(JOINER_STEPS, facts.ceremonyStep as JoinerStep | null, "routes_saved");
  if (facts.custody === "none") return bound ? "key_mismatch" : "onboarding";
  if (facts.startBound === true && facts.startOwnKey === false) return "key_mismatch";
  if (facts.ceremonyOwnKey === false && atOrAfter(JOINER_STEPS, facts.ceremonyStep as JoinerStep | null, "routes_saved")) return "key_mismatch";
  if (facts.ceremonyStep === "ready" && facts.groupSaved) return "group";
  if (facts.ceremonyStep !== null && facts.ceremonyStep !== "key_ready") return "joining";
  if (facts.ceremonyStep === null && facts.groupSaved) return "group";
  return "onboarding";
}

/** The problem card's line for a problem stage, or null for any other stage. */
export function problemLine(stage: LaunchStage, custody: LaunchFacts["custody"]): string | null {
  if (stage === "key_unavailable") return identityMismatchCopy.key_unavailable;
  if (stage === "key_mismatch") return custody === "none" ? identityMismatchCopy.key_missing : phaseCopy.identity_mismatch;
  return null;
}

/** Where onboarding starts: Welcome without a key, straight to Choose when this phone already has one (04). */
export function onboardingStart(custody: LaunchFacts["custody"]): "/onboarding/welcome" | "/onboarding/choose" {
  return custody === "available" ? "/onboarding/choose" : "/onboarding/welcome";
}

/** The trust card: the approved hosting sentence, then the three plain points (04 Onboarding). */
export function trustCardLines(): string[] {
  return [HOSTING_SENTENCE, ...onboarding.trustPoints];
}

export type KeyCreation = { state: "idle" } | { state: "creating" } | { state: "failed" };

/** The Create key button and the failure line with Retry (04: no fallback to a weaker key). */
export function keyCreationView(creation: KeyCreation): { button: string; disabled: boolean; error: string | null } {
  if (creation.state === "creating") return { button: onboarding.creatingKey, disabled: true, error: null };
  if (creation.state === "failed") return { button: onboarding.retry, disabled: false, error: KEY_CREATION_FAILED };
  return { button: onboarding.createKey, disabled: false, error: null };
}

/**
 * Choose (04): "Join a group" is the one action in a release build. Starting a group needs relay provisioning a
 * release build does not have (G-2), so Start is explained, not offered. Row 641: with a start port (the demo
 * composition only) Start is offered with the port's own disclosure, and Join is hidden while a start is saved.
 */
export function chooseView(start: StartGroupView | null = null): {
  actions: { id: "start" | "join"; label: string }[];
  start: { title: string; explanation: string };
} {
  if (start === null)
    return {
      actions: [{ id: "join", label: onboarding.join }],
      start: { title: onboarding.startTitle, explanation: onboarding.startNotHere },
    };
  const startAction = { id: "start" as const, label: start.step === null ? onboarding.startTitle : onboarding.continue };
  return {
    actions: start.step === null ? [startAction, { id: "join", label: onboarding.join }] : [startAction],
    start: { title: onboarding.startTitle, explanation: "" },
  };
}
