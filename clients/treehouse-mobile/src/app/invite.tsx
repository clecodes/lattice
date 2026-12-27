import React, { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Alert, AppState, StyleSheet, Text, TextInput } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import type { AdminCeremonyView } from "../session/ceremony/admin_saga";
import type { CeremonyRefusal } from "../session/outcomes";
import { copyText, pasteText, shareText } from "../ui/handoff";
import { inviteCapability, inviteScreen } from "../ui/invite_view";
import type { InviteActionId } from "../ui/invite_view";
import { pubkeyFingerprint } from "../session/key_check";
import { keyFromParam } from "../ui/route_param";
import { ArtifactBox, Body, Button, ErrorLine, Page } from "../ui/OnboardingParts";
import { useSession } from "../ui/SessionProvider";
import { inviteFlow, NO_GROUP_YET } from "../ui/strings";
import { usePalette } from "../ui/theme";
import { useReadModel } from "../ui/useReadModel";

// The admin's Invite ceremony (04 Invite ceremony, M2.4), one screen that renders the saved step: Paste their join
// request, Is this them? (key check and the name you give, Create invitation or Cancel), Putting the invitation
// on the relay (Sync now), Show the offer (Share, Copy, Next), Paste their acceptance, Admit, Done. Once an
// invitation exists, Revoke invitation replaces Cancel for a key that can revoke; the Admit step always offers
// Cancel. `?recipient=` resumes a saved ceremony (People tab). Text hand-offs only; QR is M2.3.

const NONE: AdminCeremonyView[] = [];
const POLL_MS = 2_000;

export default function Invite(): React.JSX.Element {
  const c = usePalette();
  const { admin, session, displayName } = useSession();
  const params = useLocalSearchParams<{ recipient?: string }>();
  const [recipient, setRecipient] = useState<string | null>(typeof params.recipient === "string" && params.recipient ? keyFromParam(params.recipient) : null);
  const subscribe = useCallback((cb: () => void) => admin?.subscribe(() => cb()) ?? (() => undefined), [admin]);
  const views = useSyncExternalStore(subscribe, () => admin?.state() ?? NONE);
  const view = recipient ? (views.find((v) => v.recipient === recipient) ?? null) : null;
  const pill = useReadModel((m) => m.linkStatus.pill);
  // What this key can sign in the held Space now: each action follows its own ability (rows 624, 668).
  const canInvite = useReadModel((m) => (m.group ? m.abilities.replicas[m.group.replica]?.issue_invitation?.allowed === true : false));
  const canAdmit = useReadModel((m) => (m.group ? m.abilities.replicas[m.group.replica]?.admit_member?.allowed === true : false));
  const canRevoke = useReadModel((m) => (m.group ? m.abilities.replicas[m.group.replica]?.revoke_invitation?.allowed === true : false));
  const groupEnded = useReadModel((m) => m.group?.ended === true);
  // The offer is held with the saga and invitation it was handed out for, and shown only while both still match
  // the active view: a swapped saga (role or Space switch) or a replaced invitation never shows the old artifact,
  // not even for the one render before the reset effects below run.
  const [held, setHeld] = useState<{ admin: unknown; invitationId: string | null; text: string } | null>(null);
  const [next, setNext] = useState(false);
  const [pasteRefusal, setPasteRefusal] = useState<CeremonyRefusal | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const keyCheck = recipient ? pubkeyFingerprint(recipient) : null;
  const invitationId = view?.invitationId ?? null;
  const offer = held && held.admin === admin && held.invitationId === invitationId ? held.text : null;
  const setOffer = (text: string | null) => setHeld(text === null ? null : { admin, invitationId, text });
  const abilities = { canInvite: canInvite === true, canAdmit: canAdmit === true, canRevoke: canRevoke === true };
  const screen = inviteScreen(view, { keyCheck, online: pill === "live", offer, next, pasteRefusal, ...abilities });
  const capability = inviteCapability(view, abilities, groupEnded === true);
  // What to ask the saga for while this panel shows (inviteScreen decides: nothing once revoked, spent elsewhere,
  // the recipient was removed, the invitation went stale, or this key can no longer invite or admit).
  const poll = screen.poll;

  // Another identity or Group (a new saga) never inherits this screen's offer or its progress.
  useEffect(() => {
    setOffer(null);
    setNext(false);
    setPasteRefusal(null);
    setNotice(null);
  }, [admin]);

  // A dead invitation released by Admit (#267: back to request_scanned without it) takes its offer and the Next
  // step with it, so the replacement's offer is fetched and shown instead of the old one.
  useEffect(() => {
    setOffer(null);
    setNext(false);
  }, [invitationId]);

  // The name field starts from the name already saved for this person, once their record is read.
  const viewReady = view !== null;
  useEffect(() => {
    setNameDraft(view?.petname ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recipient, viewReady]);

  // Show the offer: the saga hands it out only once the invitation is on the relay (and never once revoked or spent).
  // A result that arrives after the saga, the person or the poll changed is dropped (row 624 review round 2): it
  // never puts one Space's or one key's offer on another's screen.
  useEffect(() => {
    if (!admin || !recipient || poll !== "offer") return;
    let live = true;
    void admin.offer(recipient).then((r) => {
      if (live && r.ok) setOffer(r.value);
    });
    return () => {
      live = false;
    };
  }, [admin, recipient, poll, invitationId]);

  // While a waiting step is shown, ask the relay every 2 s (and retry an offer that could not be handed out); a
  // tap in progress is never interleaved.
  useEffect(() => {
    if (!admin || !recipient || poll === null) return;
    let live = true;
    const timer = setInterval(() => {
      // 03 Lifecycle: no background work. A tick while backgrounded would sync and reopen the stopped link.
      if (AppState.currentState !== "active") return;
      if (admin.state().some((v) => v.busy)) return;
      if (poll === "invitation") void admin.waitOnRelay(recipient);
      else if (poll === "admission") void admin.waitAdmissionOnRelay(recipient);
      else
        void admin.offer(recipient).then((r) => {
          if (live && r.ok) setOffer(r.value);
        });
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [admin, recipient, poll, invitationId]);

  useEffect(() => {
    if (notice) AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);

  const confirmRevoke = useCallback(() => {
    if (!admin || !recipient) return;
    const name = view?.petname || displayName(recipient, null);
    Alert.alert(inviteFlow.revokeInvitation, inviteFlow.confirmRevoke(name), [
      { text: inviteFlow.cancel, style: "cancel" },
      {
        text: inviteFlow.revokeConfirm,
        style: "destructive",
        onPress: () => {
          setPasteRefusal(null);
          void admin.revoke(recipient).then((r) => {
            if (r.ok) router.back();
          });
        },
      },
    ]);
  }, [admin, recipient, view, displayName]);

  const act = useCallback(
    async (id: InviteActionId) => {
      if (!admin) return;
      setNotice(null);
      setPasteRefusal(null);
      if (id === "paste_request") {
        const text = (await pasteText()).trim();
        if (!text) return setNotice(inviteFlow.pasteEmpty);
        const scanned = await admin.scanRequest(text);
        if (!scanned.ok) return setPasteRefusal(scanned.reason);
        setOffer(null);
        setNext(false);
        setRecipient(scanned.value.recipient);
      } else if (id === "create" && recipient) {
        // A name that could not be saved stops here, with its reason on the screen.
        if (nameDraft.trim() !== (view?.petname ?? "") && !(await admin.name(recipient, nameDraft)).ok) return;
        // The Space must be current before an invitation is signed (its scope is the Space's threads).
        await session?.syncNow();
        await admin.createInvitation(recipient);
      } else if (id === "cancel" && recipient) {
        const cancelled = await admin.cancel(recipient);
        if (cancelled.ok) router.back();
      } else if (id === "sync" && recipient) await admin.waitOnRelay(recipient);
      else if (id === "revoke") confirmRevoke();
      else if (id === "share" && offer) await shareText(offer).catch(() => undefined);
      else if (id === "copy" && offer) {
        await copyText(offer);
        setNotice(inviteFlow.copied);
      } else if (id === "next") setNext(true);
      else if (id === "paste_acceptance") {
        const text = (await pasteText()).trim();
        if (!text) return setNotice(inviteFlow.pasteEmpty);
        // Only this person's acceptance: another person's is refused here and never reaches their ceremony.
        const scanned = await admin.scanAcceptance(text, recipient ?? undefined);
        if (!scanned.ok) return setPasteRefusal(scanned.reason);
      } else if (id === "admit" && recipient) await admin.admit(recipient);
      else if (id === "close") router.back();
    },
    [admin, session, recipient, view, nameDraft, offer, confirmRevoke, displayName],
  );

  if (!admin) return <Page title={inviteFlow.screenTitle}>{<Body>{NO_GROUP_YET}</Body>}</Page>;
  if (capability.blocked) return <Page title={inviteFlow.screenTitle}>{<Body>{capability.line}</Body>}</Page>;
  return (
    <Page title={screen.title} testID={`invite-${screen.panel}`}>
      <Body>{screen.body}</Body>
      {screen.nameField ? (
        <>
          <Text style={[styles.label, { color: c.muted }]}>{inviteFlow.nameLabel}</Text>
          <TextInput
            testID="invite-name"
            value={nameDraft}
            onChangeText={setNameDraft}
            placeholder={inviteFlow.namePlaceholder}
            placeholderTextColor={c.muted}
            autoCorrect={false}
            style={[styles.input, { color: c.text, borderColor: c.border, backgroundColor: c.surface }]}
          />
        </>
      ) : null}
      {screen.panel === "offer" && offer ? <ArtifactBox testID="invite-artifact" text={offer} /> : null}
      <ErrorLine text={screen.refusal} />
      {notice ? <Body muted>{notice}</Body> : null}
      {capability.line ? <Body muted>{capability.line}</Body> : null}
      {screen.actions.map((a, i) => (
        <Button key={a.id} testID={`invite-${a.id}`} primary={i === 0} label={a.label} disabled={a.disabled} onPress={() => void act(a.id)} />
      ))}
    </Page>
  );
}

const styles = StyleSheet.create({
  label: { fontSize: 15 },
  input: { borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 17 },
});
