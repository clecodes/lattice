import { JOINER_STEPS } from "../session/ceremony/types";
import { ADMISSION_LOST, REPLACEABLE_INVITATION } from "../session/ceremony/joiner_saga";
import type { JoinerView } from "../session/ceremony/joiner_saga";
import { ceremonyRefusalCopy, HOSTING_SENTENCE, joinFlow } from "./strings";

// The joiner's ceremony screen (04 Join ceremony), as a pure function of the saved step: which panel shows,
// its copy, and its actions. Text hand-offs only in this slice (Share, Copy, Paste); QR is M2.3.

/** The action ids the unknown-step screen and the discarded-then-failed screen emit; src/app/join.tsx handles both. */
export const JOIN_DISCARD_ACTION = "discard_saved" as const;
export const JOIN_RECONNECT_ACTION = "reconnect" as const;

export type JoinPanel = "request" | "review" | "checking" | "acceptance" | "waiting" | "ready" | "none";

export interface JoinScreen {
  panel: JoinPanel;
  title: string;
  body: string;
  /** The reason the last step stopped, in words, or null. */
  refusal: string | null;
  /** The hosting sentence, shown with the offer review (who can read and who can withhold). */
  hosting: string | null;
  actions: {
    id: "share" | "copy" | "paste" | "confirm" | "cancel" | "retry" | "sync" | "open" | typeof JOIN_DISCARD_ACTION | typeof JOIN_RECONNECT_ACTION;
    label: string;
    disabled: boolean;
  }[];
}

/** Steps this build can show: the saved ones, and the two the view adds before a record exists. */
const KNOWN_STEPS: readonly string[] = [...JOINER_STEPS, "no_key", "key_unavailable"];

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

export function joinScreen(view: JoinerView): JoinScreen {
  const refusal = view.refusal ? ceremonyRefusalCopy[view.refusal] : null;
  const busy = view.busy;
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
        ],
      };
    case "acceptance_shown":
      return {
        ...base,
        panel: "acceptance",
        title: joinFlow.acceptanceTitle,
        body: `${joinFlow.acceptanceBody}\n\n${joinFlow.waitingTitle}. ${joinFlow.waitingBody}`,
        actions: [
          { id: "share", label: joinFlow.share, disabled: busy },
          { id: "copy", label: joinFlow.copy, disabled: busy },
          { id: "sync", label: joinFlow.syncNow, disabled: busy },
          // The invitation can no longer admit this key: a new offer from the admin can be pasted.
          ...(view.refusal && REPLACEABLE_INVITATION.has(view.refusal) ? [{ id: "paste" as const, label: joinFlow.paste, disabled: busy }] : []),
        ],
      };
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
    default:
      // A saved step this build does not know (written by a newer build): say so, and offer the one way out.
      if (!KNOWN_STEPS.includes(view.step))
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

/** A short check of the Group's replica name to compare aloud: its nonce's first 10 characters. */
export function groupCheck(space: string): string {
  const nonce = space.split(":")[3]?.split("#")[0] ?? space;
  return nonce.replace(/[^A-Za-z0-9]/g, "").slice(0, 10);
}
