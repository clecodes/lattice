import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState, Modal, StyleSheet, View } from "react-native";
import { Redirect, router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { copyText, pasteText, shareText } from "../ui/handoff";
import {
  afterDiscard,
  connectFailedScreen,
  discardingScreen,
  JOIN_CONNECT_AGAIN_ACTION,
  JOIN_CONFIRM_DISCARD_GROUP_ACTION,
  JOIN_DISCARD_GROUP_ACTION,
  joinScreen,
  nextDiscardPhase,
  reconnectFailedScreen,
  runDiscardAction,
} from "../ui/join_view";
import type { DiscardEvent, DiscardPhase } from "../ui/join_view";
import { ArtifactBox, Body, Button, ErrorLine, Page } from "../ui/OnboardingParts";
import { useSession } from "../ui/SessionProvider";
import type { JoinerCeremony, JoinerView } from "../session/ceremony/joiner_saga";
import { joinFlow } from "../ui/strings";
import { usePalette } from "../ui/theme";

// The joiner's ceremony (04 Join ceremony, M2.1 and M2.2), one screen that renders the saved step: Show your
// join request (Share, Copy), Paste the offer, Review (Confirm, Cancel), Checking, Show your acceptance (Share,
// Copy) and Waiting (Sync now), then You're in (Open). Text hand-offs only; QR is M2.3. Closing the app at any
// step resumes there; Review holds the offer in memory only.

const IDLE: JoinerView = { step: "no_key", publicKey: null, review: null, acceptance: null, refusal: null, busy: false, canDiscard: false, discardBlocked: false, refusedThreads: [] };
const WAIT_MS = 5_000;

export default function Join(): React.JSX.Element {
  const { lease, joiner, finishJoin, stage, identity, retry, error, loading, demo } = useSession();
  const view = useSyncExternalStore(
    (cb) => joiner?.subscribe(() => cb()) ?? (() => undefined),
    () => joiner?.state() ?? IDLE,
  );
  // Kept with the lease it was made for, so a reconnect under another key never shows the previous key's request.
  const [made, setMade] = useState<{ lease: number; text: string } | null>(null);
  const request = made?.lease === lease ? made.text : null;
  const [notice, setNotice] = useState<string | null>(null);
  // The confirmation before leaving an unjoined invitation (rows 666, 635).
  const [leavingLease, setLeavingLease] = useState<number | null>(null);
  const leaving = leavingLease === lease;
  const setLeaving = useCallback((open: boolean) => setLeavingLease(open ? lease : null), [lease]);
  const colors = usePalette();
  const bottom = useSafeAreaInsets().bottom;
  // The discard of a saved record this build does not know (join_view's DiscardPhase). The ref is read and written
  // synchronously, so a second press dispatched in the same batch is ignored; the state renders it. While not "idle",
  // no effect acts on the stale ceremony (its view shows key_ready once the record is gone).
  const [phase, setPhase] = useState<DiscardPhase>("idle");
  const phaseRef = useRef<DiscardPhase>("idle");
  const discardedFrom = useRef<JoinerCeremony | null>(null);
  const joinerRef = useRef(joiner);
  joinerRef.current = joiner;
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const advance = useCallback((event: DiscardEvent): DiscardPhase => {
    if (event === "press" && phaseRef.current === "idle") discardedFrom.current = joinerRef.current;
    const next = nextDiscardPhase(phaseRef.current, event);
    phaseRef.current = next;
    setPhase(next);
    return next;
  }, []);
  const discarded = phase !== "idle";
  const outcome = phase === "reconnecting" ? afterDiscard({ loading, stage, error, freshJoiner: joiner !== null && joiner !== discardedFrom.current }) : null;
  const connectFailed = joiner === null && !loading && !discarded && error !== null;
  const screen =
    outcome === "failed"
      ? reconnectFailedScreen(error ?? "")
      : discarded && outcome !== "resume"
        ? discardingScreen()
        : connectFailed
          ? connectFailedScreen(error)
          : joinScreen(view);

  // After a discard, leave /join once the reconnect has finished with a stage other than "joining" (the entry route
  // then picks onboarding, the problem card or the tabs, which show any error). A failed reconnect stays here; one
  // that finished still joining, with a new ceremony, shows that ceremony.
  useEffect(() => {
    if (outcome === "leave") router.replace("/");
    else if (outcome === "resume") advance("resumed");
  }, [outcome, advance]);

  // Show your join request: its text is the public key; asking for it saves request_shown.
  useEffect(() => {
    if (!joiner || discarded || (view.step !== "key_ready" && view.step !== "request_shown") || request || view.refusal === "identity_mismatch") return;
    void joiner.joinRequest().then((r) => r.ok && setMade({ lease, text: r.value }));
  }, [joiner, lease, discarded, view.step, view.refusal, request]);

  // Checking: verify on entering the step (resume runs it too); after a verified invitation, sign the acceptance.
  useEffect(() => {
    if (!joiner || view.busy || view.refusal) return;
    if (view.step === "invitation_verified") void joiner.acceptance();
  }, [joiner, view.step, view.busy, view.refusal]);

  // Waiting to be admitted: no timeout; checks every few seconds while shown, and Sync now checks at once.
  useEffect(() => {
    if (!joiner || view.step !== "acceptance_shown") return;
    const timer = setInterval(() => {
      // Only while the app is in front: a tick after the lifecycle stopped the feed would dial the relay again.
      if (AppState.currentState === "active" && !joiner.state().busy) void joiner.checkAdmitted();
    }, WAIT_MS);
    return () => clearInterval(timer);
  }, [joiner, view.step]);

  const artifact = view.step === "acceptance_shown" ? view.acceptance : screen.panel === "request" ? request : null;

  const act = useCallback(
    async (id: string) => {
      // The discard of an unrecognised saved record, and the reconnect after a failed one (which runs with no joiner,
      // since a failed connect clears it), are handled before the joiner guard.
      if (await runDiscardAction(id, { phase: () => phaseRef.current, advance, joiner, retry, left: () => stageRef.current === "group" })) return;
      // Also with no joiner. retry keeps the applied relay address: this screen has no address field.
      if (id === JOIN_CONNECT_AGAIN_ACTION) return retry();
      if (!joiner) return;
      setNotice(null);
      if (id === JOIN_DISCARD_GROUP_ACTION) setLeaving(true);
      else if (id === "share" && artifact) await shareText(artifact).catch(() => undefined);
      else if (id === "copy" && artifact) {
        await copyText(artifact);
        setNotice(joinFlow.copied);
      } else if (id === "paste") {
        const text = (await pasteText()).trim();
        if (!text) setNotice(joinFlow.pasteEmpty);
        else await joiner.reviewOffer(text);
      } else if (id === "confirm") {
        const confirmed = await joiner.confirmOffer();
        if (confirmed.ok) await joiner.verify();
      } else if (id === "cancel") joiner.cancel();
      else if (id === "retry") await joiner.verify();
      else if (id === "sync") await joiner.checkAdmitted();
      else if (id === "open") {
        if (await finishJoin()) router.replace("/threads");
      }
    },
    [joiner, artifact, finishJoin, retry, advance, setLeaving],
  );

  // An admission that arrives while the confirmation is open closes it, and it does not come back by itself.
  useEffect(() => {
    if (!view.canDiscard) setLeaving(false);
  }, [view.canDiscard, setLeaving]);

  useEffect(() => {
    if (notice) AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);

  // Not after a discard: the reconnect sets the stage before it finishes, and the effect above leaves through `/`.
  if (stage === "group" && !discarded) return <Redirect href="/threads" />;
  // A reconnect from this screen may end where only another screen helps: a key the store does not read or that no
  // longer matches, or none at all (Choose also enters here at the onboarding stage, with a key).
  const elsewhere = stage === "key_unavailable" || stage === "key_mismatch" || (stage === "onboarding" && joiner !== null && identity === null && view.step === "no_key");
  if (elsewhere && !loading && !discarded) return <Redirect href="/" />;
  return (
    <Page title={screen.title} testID={`join-${screen.panel}`}>
      <Body>{screen.body}</Body>
      {artifact ? <ArtifactBox testID="join-artifact" text={artifact} /> : null}
      {screen.hosting ? <Body muted>{screen.hosting}</Body> : null}
      <ErrorLine text={screen.refusal} />
      <ErrorLine text={screen.refusedThreads ?? null} />
      {demo?.JoinStatus ? (
        <demo.JoinStatus
          hasReconnect={connectFailed || outcome === "failed" || screen.actions.some((a) => a.id === JOIN_CONNECT_AGAIN_ACTION)}
          onReconnect={retry}
          onRole={demo.setRole}
        />
      ) : null}
      {notice ? <Body muted>{notice}</Body> : null}
      {screen.actions.map((a, i) => (
        <Button key={a.id} testID={`join-${a.id}`} primary={i === 0} label={a.label} disabled={a.disabled} onPress={() => void act(a.id)} />
      ))}
      <Modal visible={leaving && view.canDiscard && !discarded} transparent animationType="fade" onRequestClose={() => setLeaving(false)}>
        <View style={styles.modalRoot} accessibilityViewIsModal onAccessibilityEscape={() => setLeaving(false)}>
          <View style={styles.backdrop} accessible={false} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden />
          <View style={[styles.holder, { paddingBottom: 12 + bottom }]}>
            <ConfirmDialog
              sentence={joinFlow.discardGroupConfirm}
              confirm={joinFlow.discardGroupAction}
              busy={view.busy}
              colors={colors}
              onCancel={() => setLeaving(false)}
              onConfirm={() => {
                setLeaving(false);
                void act(JOIN_CONFIRM_DISCARD_GROUP_ACTION);
              }}
            />
          </View>
        </View>
      </Modal>
    </Page>
  );
}

const styles = StyleSheet.create({
  modalRoot: { flex: 1, justifyContent: "flex-end" },
  backdrop: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(0,0,0,0.4)" },
  holder: { paddingHorizontal: 12 },
});
