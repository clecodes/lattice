// The Start a group screen (04, row 641) as a pure view over a port the composition root may hand in. Only the
// demo composition builds that port (src/demo/start_group.ts) and only it holds the copy, so a release build, which
// has no port, holds neither the words nor the slot addresses. No react, react-native, expo or lattice-client here.

/** The start saga's saved steps (03, the start saga), in order. Types only: no step name is a runtime value here. */
export type StartStep = "intent_saved" | "frames_saved" | "space_claimed" | "thread_claimed" | "on_relay" | "group_saved";

export type StartRefusal =
  | "no_slots"
  | "full"
  | "full_after_space"
  | "rate_limited"
  | "unavailable"
  | "key_claimed"
  | "read_only"
  | "log_full"
  | "unreachable"
  | "refused"
  | "group_exists"
  | "no_key"
  | "key_mismatch"
  | "other_relay"
  | "invalid_name"
  /** This phone's replica store could not keep the started Group's frames (no relay was involved). */
  | "storage_failed";

export interface StartGroupView {
  /** The saved step, or null when nothing is saved. */
  step: StartStep | null;
  name: string;
  busy: boolean;
  refusal: StartRefusal | null;
  /** With `rate_limited`: seconds until asking again makes sense. */
  retryInS: number | null;
  /** With `read_only`: what the relay took in that run before it stopped, or null. */
  acceptedBeforeStop: number | null;
  /** Cancel is offered only before anything was claimed on a relay. */
  canCancel: boolean;
  /** The Group is saved on this phone: the app opens it on the next connect. */
  done: boolean;
}

/** Every word the screen shows; supplied by the port (demo copy), never by src/ui. */
export interface StartGroupCopy {
  title: string;
  disclosure: string;
  nameLabel: string;
  start: string;
  continue: string;
  cancel: string;
  /** The finished run's reconnect ended without opening the Group (the Group stays saved). */
  openFailed: string;
  /** Back to Choose: never deletes the saved run. */
  back: string;
  /** Choose's button and the line under it. */
  chooseButton: string;
  chooseLine: string;
  progress: Record<StartStep, string>;
  refusal: Record<Exclude<StartRefusal, "rate_limited">, string>;
  rateLimited(minutes: number): string;
  /** `read_only` after the relay took `n` frames in that run. */
  readOnlyAfter(n: number): string;
}

export interface StartGroupPort {
  view(): StartGroupView;
  subscribe(listener: (view: StartGroupView) => void): () => void;
  /** Starts with `name`, or continues a saved run (the name is then the saved one). */
  start(name: string): Promise<StartGroupView>;
  /** Continues a saved run from its step. */
  resume(): Promise<StartGroupView>;
  /** Forgets a run that claimed nothing yet. */
  cancel(): Promise<StartGroupView>;
  copy: StartGroupCopy;
  close(): void;
}

export const START_NAME_MAX = 60;

/** A group name: 1 to 60 code points after trimming, or null. */
export function startName(text: string): string | null {
  const trimmed = text.trim();
  const points = Array.from(trimmed).length;
  return points >= 1 && points <= START_NAME_MAX ? trimmed : null;
}

export interface StartScreen {
  title: string;
  disclosure: string;
  /** The name field shows only before anything is saved. */
  nameEditable: boolean;
  nameLabel: string;
  primary: { label: string; disabled: boolean };
  cancel: { label: string; disabled: boolean } | null;
  /** Back to Choose, always offered (review round 3): leaving keeps the saved run, and Choose offers Continue. */
  back: { label: string; disabled: boolean };
  progress: string | null;
  refusal: string | null;
}

export function refusalLine(view: Pick<StartGroupView, "refusal" | "retryInS" | "acceptedBeforeStop">, copy: StartGroupCopy): string | null {
  if (view.refusal === null) return null;
  if (view.refusal === "read_only" && (view.acceptedBeforeStop ?? 0) > 0) return copy.readOnlyAfter(view.acceptedBeforeStop!);
  if (view.refusal === "rate_limited") return copy.rateLimited(Math.max(1, Math.ceil((view.retryInS ?? 60) / 60)));
  return copy.refusal[view.refusal];
}

export function startScreen(view: StartGroupView, copy: StartGroupCopy): StartScreen {
  return {
    title: copy.title,
    disclosure: copy.disclosure,
    nameEditable: view.step === null,
    nameLabel: copy.nameLabel,
    primary: { label: view.step === null ? copy.start : copy.continue, disabled: view.busy || view.done },
    cancel: view.canCancel ? { label: copy.cancel, disabled: view.busy } : null,
    back: { label: copy.back, disabled: view.busy },
    progress: view.step === null ? null : copy.progress[view.step],
    refusal: refusalLine(view, copy),
  };
}

/**
 * Where the Start route goes (row 641): the Group once the launch says so; a waiting page while the reconnect that
 * a finished run fired is under way; once that reconnect has ended without the Group (review round 3), `/` for a key
 * problem stage (its card), else a failure page with Retry; back to `/` without a port; else the screen.
 */
export function startRoute(facts: {
  stage: string | null;
  hasPort: boolean;
  finished: boolean;
  /** The reconnect fired by the finished run has run and is no longer loading. */
  settled?: boolean;
}): "group" | "wait" | "failed" | "home" | "screen" {
  if (facts.stage === "group") return "group";
  if (facts.finished) {
    if (facts.settled !== true) return "wait";
    // Any other end without the Group stays here with Retry, error or not: going home would land on Choose with no
    // port while the Group is saved (fail closed).
    return facts.stage === "key_unavailable" || facts.stage === "key_mismatch" ? "home" : "failed";
  }
  return facts.hasPort ? "screen" : "home";
}
