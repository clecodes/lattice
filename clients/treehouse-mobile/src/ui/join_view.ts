import { JOINER_STEPS } from "../session/ceremony/types";
import { ADMISSION_LOST, OTHER_KEY_UNRECOGNIZED, REPLACEABLE_INVITATION, UNRECOGNIZED_STEP } from "../session/ceremony/joiner_saga";
import type { JoinerView } from "../session/ceremony/joiner_saga";
import type { RejoinView } from "../session/ceremony/rejoin";
import { ceremonyRefusalCopy, HOSTING_SENTENCE, joinFlow } from "./strings";

// The joiner's ceremony screen (04 Join ceremony), as a pure function of the saved step: which panel shows,
// its copy, and its actions. Text hand-offs only in this slice (Share, Copy, Paste); QR is M2.3.

/** The action ids the unknown-step screen and the discarded-then-failed screen emit; src/app/join.tsx handles both. */
export const JOIN_DISCARD_ACTION = "discard_saved" as const;
export const JOIN_RECONNECT_ACTION = "reconnect" as const;
/** Connects again from the waiting screen (a refused Thread) or after a connect that failed and left no ceremony. */
export const JOIN_CONNECT_AGAIN_ACTION = "connect_again" as const;
/** Leaving an unjoined invitation (rows 666, 635): the button only asks; the confirmation discards. */
export const JOIN_DISCARD_GROUP_ACTION = "discard_group" as const;
export const JOIN_CONFIRM_DISCARD_GROUP_ACTION = "confirm_discard_group" as const;

/** Leaves the rejoin screen; a saved step goes on. */
export const JOIN_BACK_ACTION = "back_to_group" as const;

export type JoinPanel = "request" | "review" | "checking" | "acceptance" | "waiting" | "ready" | "none";

export interface JoinScreen {
  panel: JoinPanel;
  title: string;
  body: string;
  /** The reason the last step stopped, in words, or null. */
  refusal: string | null;
  /** The Threads the relay refuses, while waiting to be admitted, or null. */
  refusedThreads?: string | null;
  /** The hosting sentence, shown with the offer review (who can read and who can withhold). */
  hosting: string | null;
  actions: {
    id: "share" | "copy" | "paste" | "confirm" | "cancel" | "retry" | "sync" | "open" | typeof JOIN_DISCARD_ACTION | typeof JOIN_RECONNECT_ACTION | typeof JOIN_CONNECT_AGAIN_ACTION | typeof JOIN_DISCARD_GROUP_ACTION | typeof JOIN_BACK_ACTION;
    label: string;
    disabled: boolean;
  }[];
}

/** Steps this build can show: the saved ones, and the two the view adds before a record exists. */
const KNOWN_STEPS: readonly string[] = [...JOINER_STEPS, "no_key", "key_unavailable"];

/**
 * The discard of an unrecognised saved record, as the Join screen tracks it: "deleting" while the record is removed,
 * "reconnecting" once it is gone and the provider's reconnect was asked for (in the same update that clears the
 * provider's error, so no earlier connect's error or stage is read as this one's), back to "idle" only when the
 * delete was refused or a new ceremony resumed.
 */
export type DiscardPhase = "idle" | "deleting" | "reconnecting";
export type DiscardEvent = "press" | "deleted" | "refused" | "resumed";

/**
 * The next phase. A press starts a discard only from "idle", so a second press dispatched before the button unmounts
 * is ignored (its refusal, "not_open" once the record is gone, cannot undo the first). "refused" returns to "idle"
 * only from "deleting"; "deleted" moves "deleting" on; "resumed" ends a reconnect.
 */
export function nextDiscardPhase(phase: DiscardPhase, event: DiscardEvent): DiscardPhase {
  if (event === "press") return phase === "idle" ? "deleting" : phase;
  if (event === "deleted") return phase === "deleting" ? "reconnecting" : phase;
  if (event === "refused") return phase === "deleting" ? "idle" : phase;
  return phase === "reconnecting" ? "idle" : phase;
}

/** What the discard and reconnect actions need from the Join screen; `joiner` is null after a failed connect. */
export interface DiscardActionPorts {
  /** Read synchronously (a ref), so a second press dispatched in the same batch sees the first's phase. */
  phase(): DiscardPhase;
  advance(event: DiscardEvent): void;
  joiner: { discardUnrecognized(): Promise<{ ok: boolean }>; discardGroup(): Promise<{ ok: boolean }> } | null;
  /** The provider's retry(): clears its error and reconnects. */
  retry(): void;
  /** The person chose a public demo role while the discard ran: that connect is not this discard's to restart. */
  left(): boolean;
}

/**
 * Run JOIN_DISCARD_ACTION, JOIN_CONFIRM_DISCARD_GROUP_ACTION or JOIN_RECONNECT_ACTION; false for any other id. The Join screen calls this before its
 * `joiner` guard: the reconnect action runs with no joiner (a failed connect clears it) and calls the provider's
 * retry() while a discard is reconnecting. The discard runs from "idle" only; once the record is deleted, the phase
 * moves on and retry() is called in the same synchronous step (one update with the cleared error). A delete that is
 * refused, or throws, returns to "idle".
 */
export async function runDiscardAction(id: string, ports: DiscardActionPorts): Promise<boolean> {
  if (id === JOIN_RECONNECT_ACTION) {
    if (ports.phase() === "reconnecting") ports.retry();
    return true;
  }
  if (id !== JOIN_DISCARD_ACTION && id !== JOIN_CONFIRM_DISCARD_GROUP_ACTION) return false;
  const joiner = ports.joiner;
  if (!joiner || ports.phase() !== "idle") return true;
  ports.advance("press");
  let ok = false;
  try {
    ok = (await (id === JOIN_DISCARD_ACTION ? joiner.discardUnrecognized() : joiner.discardGroup())).ok;
  } catch {
    ok = false;
  }
  // Left: back to "idle", so the screen follows the new stage.
  const reconnect = ok && !ports.left();
  ports.advance(reconnect ? "deleted" : "refused");
  if (reconnect) ports.retry();
  return true;
}

/** What the provider reports while the reconnect that follows a discard runs or after it finished. */
export interface DiscardFacts {
  loading: boolean;
  stage: string | null;
  error: string | null;
  /** The provider holds a joiner other than the discarded one (only a finished new connect installs one). */
  freshJoiner: boolean;
}

/**
 * During the reconnect after a discard ("reconnecting" began with the provider's error cleared and the stage still the
 * old "joining"): "wait" while it runs or has not visibly finished; "leave" (replace the route with `/`) once the
 * stage is no longer "joining", whatever error a finished connect left (the entry route routes on the new stage, and
 * the tabs and the problem card show the error); "failed" when it is still "joining" with an error (a failed connect
 * leaves the stage as it was); "resume" when it finished still "joining" with a new ceremony to show. Nothing here
 * needs a render with `loading` true: a reconnect that starts and finishes between two renders is read the same.
 */
export function afterDiscard(facts: DiscardFacts): "wait" | "leave" | "failed" | "resume" {
  if (facts.loading) return "wait";
  if (facts.stage !== "joining") return "leave";
  if (facts.error !== null) return "failed";
  return facts.freshJoiner ? "resume" : "wait";
}

/** While the reconnect after a discard runs: no panel and no action (the discarded record's view is stale). */
export function discardingScreen(): JoinScreen {
  return { panel: "none", title: joinFlow.screenTitle, body: "", refusal: null, hosting: null, actions: [] };
}

/** After a saved record was discarded and the reconnect failed: the error, and one way to reconnect again. */
export function reconnectFailedScreen(error: string): JoinScreen {
  return {
    panel: "none",
    title: joinFlow.screenTitle,
    body: error,
    refusal: null,
    hosting: null,
    actions: [{ id: JOIN_RECONNECT_ACTION, label: joinFlow.tryAgain, disabled: false }],
  };
}

/** A connect that failed leaves no ceremony to show: the error, and one way to connect again. */
export function connectFailedScreen(error: string): JoinScreen {
  return { ...reconnectFailedScreen(error), actions: [{ id: JOIN_CONNECT_AGAIN_ACTION, label: joinFlow.tryAgain, disabled: false }] };
}

export function joinScreen(view: JoinerView): JoinScreen {
  // Not once leaving is no longer offered (the key was admitted meanwhile), nor over a refusal that says the
  // invitation is dead, whose copy asks for a new one. A failed background check does not replace the line.
  const dead = view.refusal !== null && REPLACEABLE_INVITATION.has(view.refusal);
  const blocked = view.discardBlocked && view.canDiscard && !dead;
  const refusal = blocked ? joinFlow.discardBlocked : view.refusal ? ceremonyRefusalCopy[view.refusal] : null;
  const busy = view.busy;
  const leave = view.canDiscard ? [{ id: JOIN_DISCARD_GROUP_ACTION, label: joinFlow.discardGroup, disabled: busy }] : [];
  const base = { refusal, hosting: null as string | null };
  switch (view.step) {
    case "key_ready":
    case "request_shown":
      return {
        ...base,
        panel: "request",
        title: joinFlow.requestTitle,
        body: `${joinFlow.requestBody} ${joinFlow.offerBody}`,
        actions: [
          { id: "share", label: joinFlow.share, disabled: busy },
          { id: "copy", label: joinFlow.copy, disabled: busy },
          { id: "paste", label: joinFlow.paste, disabled: busy },
        ],
      };
    case "offer_reviewed":
      return {
        ...base,
        panel: "review",
        title: joinFlow.reviewTitle,
        body: view.review
          ? [
              joinFlow.reviewGroup(groupCheck(view.review.space)),
              ...view.review.relayAddresses.map((a) => joinFlow.reviewRelay(a)),
              joinFlow.reviewThreads(view.review.threads.length),
              // 04 Review: the thread list, each by the same short check as the Group, so two offers with the
              // same count but different threads read differently.
              ...view.review.threads.map((t) => joinFlow.reviewThread(groupCheck(t.replica), t.archived)),
            ].join("\n")
          : "",
        hosting: HOSTING_SENTENCE,
        actions: [
          { id: "confirm", label: joinFlow.confirm, disabled: busy },
          { id: "cancel", label: joinFlow.cancel, disabled: busy },
        ],
      };
    case "routes_saved":
    case "invitation_verified":
      return {
        ...base,
        panel: "checking",
        title: joinFlow.checkingTitle,
        body: joinFlow.checkingBody,
        actions: [
          { id: "retry", label: joinFlow.tryAgain, disabled: busy },
          // After a refusal a new offer can be pasted (a new invitation from the admin).
          ...(view.refusal ? [{ id: "paste" as const, label: joinFlow.paste, disabled: busy }] : []),
          ...leave,
        ],
      };
    case "acceptance_shown": {
      // Not over a refusal: a refused Space or a dead invitation is what the person must act on.
      const refused = view.refusal === null && !blocked ? view.refusedThreads : [];
      return {
        ...base,
        refusedThreads: refused.length > 0 ? joinFlow.refusedThreads(refused.map((thread) => groupCheck(thread)).join(", "), refused.length) : null,
        panel: "acceptance",
        title: joinFlow.acceptanceTitle,
        body: `${joinFlow.acceptanceBody}\n\n${joinFlow.waitingTitle}. ${joinFlow.waitingBody}`,
        actions: [
          { id: "share", label: joinFlow.share, disabled: busy },
          { id: "copy", label: joinFlow.copy, disabled: busy },
          { id: "sync", label: joinFlow.syncNow, disabled: busy },
          ...(refused.length > 0 ? [{ id: JOIN_CONNECT_AGAIN_ACTION, label: joinFlow.reconnect, disabled: false }] : []),
          // The invitation can no longer admit this key: a new offer from the admin can be pasted.
          ...(view.refusal && REPLACEABLE_INVITATION.has(view.refusal) ? [{ id: "paste" as const, label: joinFlow.paste, disabled: busy }] : []),
          ...leave,
        ],
      };
    }
    case "admitted":
    case "ready":
      // Current membership decides: after a removal (or a key or history problem) there is no "You're in".
      if (view.refusal && ADMISSION_LOST.has(view.refusal))
        return {
          ...base,
          panel: "none",
          title: joinFlow.screenTitle,
          body: "",
          actions: [
            { id: "sync", label: joinFlow.syncNow, disabled: busy },
            // Removed after admission: a new invitation from the admin can be pasted, as the refusal copy says.
            ...(REPLACEABLE_INVITATION.has(view.refusal) ? [{ id: "paste" as const, label: joinFlow.paste, disabled: busy }] : []),
          ],
        };
      return { ...base, panel: "ready", title: joinFlow.readyTitle, body: joinFlow.readyBody, actions: [{ id: "open", label: joinFlow.open, disabled: busy }] };
    case OTHER_KEY_UNRECOGNIZED:
      // Not this key's to discard, and nothing here can go on: a build that knows the step can.
      return { ...base, refusal: null, panel: "none", title: joinFlow.updateTitle, body: joinFlow.updateBody, actions: [] };
    default:
      // A saved step this build does not know (written by a newer build): say so, and offer the one way out. The saga
      // names it UNRECOGNIZED_STEP, so a saved "no_key" or "key_unavailable" is offered the discard too.
      if (view.step === UNRECOGNIZED_STEP || !KNOWN_STEPS.includes(view.step))
        return {
          ...base,
          panel: "none",
          title: joinFlow.screenTitle,
          body: joinFlow.unknownStepBody,
          actions: [{ id: JOIN_DISCARD_ACTION, label: joinFlow.discardSaved, disabled: busy }],
        };
      return { ...base, panel: "none", title: joinFlow.screenTitle, body: "", actions: [] };
  }
}

/** Refusals of a rejoin that asking again may cure, so the screen checks by itself. */
const PASSING: ReadonlySet<string> = new Set(["relay_refused", "invitation_not_found", "thread_not_available"]);

/** Whether the rejoin screen's timer runs a check now. Never while sync is paused: a check would turn it on. */
export function rejoinChecks(view: RejoinView, syncEnabled: boolean): boolean {
  return syncEnabled && !view.busy && (view.step === "routes_saved" || view.step === "acceptance_shown") && (view.refusal === null || PASSING.has(view.refusal));
}

/**
 * Joining the saved Group again (row 636): the join ceremony's own panels over the rejoin's steps. A saved step can
 * always be stopped, and a new offer pasted once the saved one is refused.
 */
export function rejoinScreen(view: RejoinView): JoinScreen {
  const back = { id: JOIN_BACK_ACTION, label: joinFlow.backToGroup, disabled: false };
  if (view.step === "request")
    return {
      panel: "request",
      title: joinFlow.rejoinTitle,
      body: joinFlow.rejoinBody,
      refusal: view.refusal ? ceremonyRefusalCopy[view.refusal] : null,
      hosting: null,
      actions: [
        { id: "share", label: joinFlow.share, disabled: view.busy },
        { id: "copy", label: joinFlow.copy, disabled: view.busy },
        { id: "paste", label: joinFlow.paste, disabled: view.busy },
        back,
      ],
    };
  const shown = joinScreen({
    step: view.step,
    publicKey: null,
    review: view.review,
    acceptance: view.acceptance,
    refusal: view.refusal,
    busy: view.busy,
    canDiscard: false,
    discardBlocked: false,
    refusedThreads: [],
  });
  if (view.step === "offer_reviewed") return shown;
  return { ...shown, actions: [...shown.actions, { id: "cancel", label: joinFlow.rejoinCancel, disabled: view.busy }, back] };
}

/** A short check of the Group's replica name to compare aloud: its nonce's first 10 characters. */
export function groupCheck(space: string): string {
  const nonce = space.split(":")[3]?.split("#")[0] ?? space;
  return nonce.replace(/[^A-Za-z0-9]/g, "").slice(0, 10);
}
