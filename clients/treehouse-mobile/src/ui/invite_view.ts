import type { AdminCeremonyView } from "../session/ceremony/admin_saga";
import { ADMIN_STEPS, atOrAfter } from "../session/ceremony/types";
import type { CeremonyRefusal } from "../session/outcomes";
import { ceremonyRefusalCopy, inviteFlow } from "./strings";

// The admin's Invite ceremony screen (04 Invite ceremony, M2.4), as a pure function of the saved step: which
// panel shows, its copy and its actions. Text hand-offs only (Paste, Share, Copy); QR is M2.3. The screen holds
// two things the saga cannot: whether Next was pressed on the offer, and a paste refusal for text that never
// decoded (no recipient, so no record to keep it on).

export type InvitePanel = "paste_request" | "confirm" | "on_relay_wait" | "offer" | "paste_acceptance" | "admit" | "done" | "revoked" | "admitted";

export type InviteActionId =
  | "paste_request"
  | "create"
  | "cancel"
  | "sync"
  | "revoke"
  | "share"
  | "copy"
  | "next"
  | "paste_acceptance"
  | "admit"
  | "close";

export interface InviteAction {
  id: InviteActionId;
  label: string;
  disabled: boolean;
}

export interface InviteScreen {
  panel: InvitePanel;
  title: string;
  body: string;
  /** The reason the last step stopped, in words, or null. */
  refusal: string | null;
  /** The confirm panel's name field is shown. */
  nameField: boolean;
  actions: InviteAction[];
  /**
   * What the screen asks the saga for every 2 s while it is shown: the invitation on the relay, the offer (until
   * it is handed out), or the admission on the relay. Null when there is nothing left to wait for (revoked, spent
   * elsewhere, a removed recipient, or a finished step).
   */
  poll: InvitePoll;
}

export type InvitePoll = "invitation" | "offer" | "admission" | null;

export interface InviteContext {
  /** The recipient's key check, compared aloud on the confirm panel. */
  keyCheck: string | null;
  /** The relay link is live (LinkStatus pill). */
  online: boolean;
  /** The offer text, once the saga handed it out. */
  offer: string | null;
  /** Next was pressed on the offer: the screen asks for their acceptance. */
  next?: boolean;
  /** A paste whose text did not reach a record (it did not decode, or names no open ceremony). */
  pasteRefusal?: CeremonyRefusal | null;
}

const refusalLine = (reason: CeremonyRefusal | null | undefined): string | null => (reason ? ceremonyRefusalCopy[reason] : null);

export function inviteScreen(view: AdminCeremonyView | null, ctx: InviteContext): InviteScreen {
  const screen = panelOf(view, ctx);
  return { ...screen, poll: pollOf(view, ctx, screen.panel) };
}

function pollOf(view: AdminCeremonyView | null, ctx: InviteContext, panel: InvitePanel): InvitePoll {
  if (view === null || panel === "revoked" || panel === "admitted") return null;
  if (view.step === "invitation_saved") return "invitation";
  if ((view.step === "invitation_on_relay" || view.step === "offer_shown") && !ctx.offer) return "offer";
  // This phone's own admit: wait for the relay, unless the recipient was removed meanwhile.
  if (view.step === "admission_saved" && !view.recipientRemoved) return "admission";
  return null;
}

function panelOf(view: AdminCeremonyView | null, ctx: InviteContext): Omit<InviteScreen, "poll"> {
  const busy = view?.busy ?? false;
  const refusal = refusalLine(ctx.pasteRefusal) ?? refusalLine(view?.refusal);
  const act = (id: InviteActionId, label: string, disabled = false): InviteAction => ({ id, label, disabled: busy || disabled });
  const revoke = act("revoke", inviteFlow.revokeInvitation);
  if (view === null)
    return {
      panel: "paste_request",
      title: inviteFlow.pasteRequestTitle,
      body: inviteFlow.pasteRequestBody,
      refusal,
      nameField: false,
      actions: [act("paste_request", inviteFlow.paste)],
    };
  if (view.invitationRevoked)
    return {
      panel: "revoked",
      title: inviteFlow.revokedTitle,
      body: inviteFlow.revokedBody,
      refusal,
      nameField: false,
      actions: [act("cancel", inviteFlow.cancel)],
    };
  // Spent before this phone had their acceptance (another admin phone admitted them): no offer, no Revoke, only
  // Cancel. From acceptance_scanned on, Admit resumes this phone's own admit (held parts are skipped).
  if (view.invitationAdmitted && !atOrAfter(ADMIN_STEPS, view.step, "acceptance_scanned"))
    return {
      panel: "admitted",
      title: inviteFlow.admittedTitle,
      body: inviteFlow.admittedBody,
      refusal,
      nameField: false,
      actions: [act("cancel", inviteFlow.cancel)],
    };
  // Past the admit, a removed recipient is never told their phone can finish joining.
  const doneBody = (body: string) => (view.recipientRemoved ? inviteFlow.doneRemoved : body);
  const name = view.petname ?? (ctx.keyCheck ? `key check ${ctx.keyCheck}` : "");
  switch (view.step) {
    case "request_scanned":
      return {
        panel: "confirm",
        title: inviteFlow.confirmTitle,
        body: inviteFlow.confirmBody(ctx.keyCheck ?? ""),
        refusal,
        nameField: true,
        // Cancel signs nothing; an invitation already held for them stays outstanding, where People offers Revoke.
        actions: [act("create", inviteFlow.createInvitation), act("cancel", inviteFlow.cancel)],
      };
    case "invitation_saved":
      return {
        panel: "on_relay_wait",
        title: inviteFlow.onRelayTitle,
        body: ctx.online ? inviteFlow.onRelayBody : `${inviteFlow.onRelayBody}\n${inviteFlow.offlineLine}`,
        refusal,
        nameField: false,
        actions: [act("sync", inviteFlow.syncNow), revoke],
      };
    case "invitation_on_relay":
    case "offer_shown":
      if (ctx.next)
        return {
          panel: "paste_acceptance",
          title: inviteFlow.pasteAcceptanceTitle,
          body: inviteFlow.pasteAcceptanceBody,
          refusal,
          nameField: false,
          actions: [act("paste_acceptance", inviteFlow.paste), revoke],
        };
      return {
        panel: "offer",
        title: inviteFlow.offerTitle,
        body: inviteFlow.offerBody,
        refusal,
        nameField: false,
        actions: [act("share", inviteFlow.share, !ctx.offer), act("copy", inviteFlow.copy, !ctx.offer), act("next", inviteFlow.next, !ctx.offer), revoke],
      };
    case "acceptance_scanned":
      return {
        panel: "admit",
        title: inviteFlow.admitTitle,
        body: `${inviteFlow.admitBody(name)}\n${inviteFlow.levelMember}`,
        refusal,
        nameField: false,
        // After a refusal (a damaged acceptance), a corrected acceptance can be pasted over the saved one.
        actions: [act("admit", inviteFlow.admit), ...(view.refusal ? [act("paste_acceptance", inviteFlow.paste)] : [])],
      };
    case "admission_saved":
      return { panel: "done", title: inviteFlow.doneTitle, body: doneBody(inviteFlow.doneSaved), refusal, nameField: false, actions: [act("close", inviteFlow.close)] };
    case "admission_on_relay":
      return { panel: "done", title: inviteFlow.doneTitle, body: doneBody(inviteFlow.doneOnRelay), refusal, nameField: false, actions: [act("close", inviteFlow.close)] };
  }
}
