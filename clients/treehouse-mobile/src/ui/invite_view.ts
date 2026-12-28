import type { AdminCeremonyView } from "../session/ceremony/admin_saga";
import { ADMIN_STEPS, atOrAfter } from "../session/ceremony/types";
import type { CeremonyRefusal } from "../session/outcomes";
import { ceremonyRefusalCopy, GROUP_ENDED, inviteFlow, refusalCopy } from "./strings";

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
  /** The offer text to show: on the offer panel, while this key can still finish the ceremony. */
  artifact: string | null;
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
  /**
   * What this key can sign in the held Space now. Each action needs its own (row 668):
   * Paste join request and Create need canInvite, Admit needs canAdmit, Revoke needs canRevoke (Cancel ends the
   * ceremony without it). With neither canInvite nor canAdmit nothing can be finished, and the saga is asked
   * for nothing (row 624 review round 2).
   */
  canInvite: boolean;
  canAdmit: boolean;
  canRevoke: boolean;
}

/** This key can still finish an open ceremony: it can issue or admit. */
const canFinish = (ctx: Pick<InviteContext, "canInvite" | "canAdmit">): boolean => ctx.canInvite || ctx.canAdmit;

/**
 * The screen's capability line (GROUP_ENDED in an ended Group), and whether it replaces the screen. Only the start
 * is replaced, since it needs issue_invitation: a saved ceremony always shows, with the line above its actions when
 * this key can neither issue nor admit (rows 668, 669).
 */
export function inviteCapability(
  view: AdminCeremonyView | null,
  ctx: Pick<InviteContext, "canInvite" | "canAdmit">,
  ended: boolean,
): { blocked: boolean; line: string | null } {
  const blocked = view === null && !ctx.canInvite;
  return { blocked, line: blocked || !canFinish(ctx) ? (ended ? GROUP_ENDED : refusalCopy.no_capability) : null };
}

const refusalLine = (reason: CeremonyRefusal | null | undefined): string | null => (reason ? ceremonyRefusalCopy[reason] : null);

export function inviteScreen(view: AdminCeremonyView | null, ctx: InviteContext): InviteScreen {
  const screen = panelOf(view, ctx);
  const artifact = screen.panel === "offer" && canFinish(ctx) ? ctx.offer : null;
  return { ...screen, artifact, poll: pollOf(view, ctx, screen.panel) };
}

function pollOf(view: AdminCeremonyView | null, ctx: InviteContext, panel: InvitePanel): InvitePoll {
  if (view === null || panel === "revoked" || panel === "admitted" || !canFinish(ctx)) return null;
  if (view.step === "invitation_saved") return "invitation";
  if ((view.step === "invitation_on_relay" || view.step === "offer_shown") && !ctx.offer) return "offer";
  // This phone's own admit: wait for the relay, unless the recipient was removed or the invitation went stale
  // meanwhile (it would never advance).
  if (view.step === "admission_saved" && !view.recipientRemoved && !view.invitationStale) return "admission";
  return null;
}

type InvitePanelView = Omit<InviteScreen, "poll" | "artifact">;

function panelOf(view: AdminCeremonyView | null, ctx: InviteContext): InvitePanelView {
  const busy = view?.busy ?? false;
  const refusal = refusalLine(ctx.pasteRefusal) ?? refusalLine(view?.refusal);
  const act = (id: InviteActionId, label: string, disabled = false): InviteAction => ({ id, label, disabled: busy || disabled });
  const progress = (...actions: InviteAction[]) => (canFinish(ctx) ? actions : []);
  const revocable = ctx.canRevoke && !view?.invitationAdmitted;
  const revoke = act("revoke", inviteFlow.revokeInvitation);
  // Ends a ceremony before its admit step: Revoke while the invitation is unspent and this key can sign it.
  const end = revocable ? revoke : act("cancel", inviteFlow.cancel);
  if (view === null)
    return {
      panel: "paste_request",
      title: inviteFlow.pasteRequestTitle,
      body: inviteFlow.pasteRequestBody,
      refusal,
      nameField: false,
      actions: ctx.canInvite ? [act("paste_request", inviteFlow.paste)] : [],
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
  // Past the admit, a removed recipient (or one whose invitation went stale) is never told their phone can finish
  // joining. Such a ceremony cannot advance, so Cancel clears it (it signs nothing; the spent invitation stays).
  const stuck = view.recipientRemoved || view.invitationStale;
  const stuckBody = view.recipientRemoved ? inviteFlow.doneRemoved : inviteFlow.doneStale;
  const done = (body: string): InvitePanelView => ({
    panel: "done",
    title: inviteFlow.doneTitle,
    body: stuck ? stuckBody : body,
    refusal,
    nameField: false,
    actions: stuck ? [act("close", inviteFlow.close), act("cancel", inviteFlow.cancel)] : [act("close", inviteFlow.close)],
  });
  const name = view.petname ?? (ctx.keyCheck ? `key check ${ctx.keyCheck}` : "");
  switch (view.step) {
    case "request_scanned":
      return {
        panel: "confirm",
        title: inviteFlow.confirmTitle,
        body: inviteFlow.confirmBody(ctx.keyCheck ?? ""),
        refusal,
        nameField: ctx.canInvite,
        // Cancel signs nothing; an invitation already held for them stays outstanding, where People offers Revoke.
        actions: [...(ctx.canInvite ? [act("create", inviteFlow.createInvitation)] : []), act("cancel", inviteFlow.cancel)],
      };
    case "invitation_saved":
      return {
        panel: "on_relay_wait",
        title: inviteFlow.onRelayTitle,
        body: ctx.online ? inviteFlow.onRelayBody : `${inviteFlow.onRelayBody}\n${inviteFlow.offlineLine}`,
        refusal,
        nameField: false,
        actions: [...progress(act("sync", inviteFlow.syncNow)), end],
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
          actions: [...progress(act("paste_acceptance", inviteFlow.paste)), end],
        };
      return {
        panel: "offer",
        title: inviteFlow.offerTitle,
        body: inviteFlow.offerBody,
        refusal,
        nameField: false,
        actions: [...progress(act("share", inviteFlow.share, !ctx.offer), act("copy", inviteFlow.copy, !ctx.offer), act("next", inviteFlow.next, !ctx.offer)), end],
      };
    case "acceptance_scanned":
      // Admitted (a crash after the admit, or another admin phone) and then removed or gone stale: Admit would
      // refuse forever, so this reads as Done with Cancel.
      if (stuck) return done(inviteFlow.doneSaved);
      return {
        panel: "admit",
        title: inviteFlow.admitTitle,
        body: `${inviteFlow.admitBody(name)}\n${inviteFlow.levelMember}`,
        refusal,
        nameField: false,
        // A corrected acceptance can always be pasted over the saved one (pasting signs nothing), and the ceremony
        // ended: Cancel signs nothing, and Revoke is added while the invitation is unspent and this key can sign it
        // (a stale scope refuses Admit for good). From the saved step, never from the refusal, which the saga holds
        // only until a relaunch (row 669).
        actions: [
          ...(ctx.canAdmit ? [act("admit", inviteFlow.admit)] : []),
          act("paste_acceptance", inviteFlow.paste),
          ...(revocable ? [revoke] : []),
          act("cancel", inviteFlow.cancel),
        ],
      };
    case "admission_saved":
      return done(inviteFlow.doneSaved);
    case "admission_on_relay":
      return done(inviteFlow.doneOnRelay);
  }
}
