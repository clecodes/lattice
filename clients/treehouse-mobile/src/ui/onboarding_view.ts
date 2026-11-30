import { HOSTING_SENTENCE, KEY_CREATION_FAILED, onboarding } from "./strings";

// Onboarding (04, M2.1), as pure view helpers so Core tests run them: the launch stage, the trust card's
// lines, the key-creation state and the Choose screen. No react, react-native or expo here.

/** Where a launch goes (04 Navigation map): no key, a ceremony in progress, a saved group, or a problem. */
export type LaunchStage = "onboarding" | "joining" | "group" | "key_unavailable";

export interface LaunchFacts {
  custody: "none" | "available" | "unavailable";
  /** The joiner ceremony's saved step, or null when there is no record. */
  ceremonyStep: string | null;
  /** True when a Group is saved on this phone. */
  groupSaved: boolean;
}

/**
 * The launch stage. A key that cannot be read is a problem, never "no key" (that would route to creating
 * one). With a key: a finished ceremony over a saved Group is the Group; any other saved step after the key
 * is the join ceremony, resumed at that step; a key with nothing else goes back to Choose.
 */
export function launchStage(facts: LaunchFacts): LaunchStage {
  if (facts.custody === "unavailable") return "key_unavailable";
  if (facts.custody === "none") return "onboarding";
  if (facts.ceremonyStep === "ready" && facts.groupSaved) return "group";
  if (facts.ceremonyStep !== null && facts.ceremonyStep !== "key_ready") return "joining";
  if (facts.ceremonyStep === null && facts.groupSaved) return "group";
  return "onboarding";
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
 * Choose (04): "Join a group" is the one action. Starting a group needs relay provisioning this build does not
 * have (G-2), so Start is explained, not offered.
 */
export function chooseView(): { actions: { id: "join"; label: string }[]; start: { title: string; explanation: string } } {
  return {
    actions: [{ id: "join", label: onboarding.join }],
    start: { title: onboarding.startTitle, explanation: onboarding.startNotHere },
  };
}
