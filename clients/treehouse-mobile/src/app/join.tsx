import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import { Redirect, router } from "expo-router";
import { copyText, pasteText, shareText } from "../ui/handoff";
import { JOIN_DISCARD_ACTION, JOIN_RECONNECT_ACTION, joinScreen, reconnectFailedScreen } from "../ui/join_view";
import { ArtifactBox, Body, Button, ErrorLine, Page } from "../ui/OnboardingParts";
import { useSession } from "../ui/SessionProvider";
import type { JoinerView } from "../session/ceremony/joiner_saga";
import { joinFlow } from "../ui/strings";

// The joiner's ceremony (04 Join ceremony, M2.1 and M2.2), one screen that renders the saved step: Show your
// join request (Share, Copy), Paste the offer, Review (Confirm, Cancel), Checking, Show your acceptance (Share,
// Copy) and Waiting (Sync now), then You're in (Open). Text hand-offs only; QR is M2.3. Closing the app at any
// step resumes there; Review holds the offer in memory only.

const IDLE: JoinerView = { step: "no_key", publicKey: null, review: null, acceptance: null, refusal: null, busy: false };
const WAIT_MS = 5_000;

export default function Join(): React.JSX.Element {
  const { joiner, finishJoin, stage, retry, error, loading } = useSession();
  const view = useSyncExternalStore(
    (cb) => joiner?.subscribe(() => cb()) ?? (() => undefined),
    () => joiner?.state() ?? IDLE,
  );
  const [request, setRequest] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Set once a saved record this build does not know was discarded: the provider reconnects to recompute the stage.
  const [discarded, setDiscarded] = useState(false);
  const sawConnect = useRef(false);
  const failedAfterDiscard = discarded && error !== null && !loading;
  const screen = failedAfterDiscard ? reconnectFailedScreen(error) : joinScreen(view);

  // After a discard, leave /join once the reconnect has finished and the stage is no longer "joining" (the entry
  // route then picks onboarding or the tabs). A failed reconnect stays here, with its error and a retry.
  useEffect(() => {
    if (!discarded) return;
    if (loading) {
      sawConnect.current = true;
      return;
    }
    if (!sawConnect.current || error !== null) return;
    if (stage !== null && stage !== "joining") router.replace("/");
  }, [discarded, loading, error, stage]);

  // Show your join request: its text is the public key; asking for it saves request_shown.
  useEffect(() => {
    if (!joiner || (view.step !== "key_ready" && view.step !== "request_shown") || request || view.refusal === "identity_mismatch") return;
    void joiner.joinRequest().then((r) => r.ok && setRequest(r.value));
  }, [joiner, view.step, view.refusal, request]);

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
      // The reconnect after a failed discard runs with no joiner (a failed connect clears it): the provider's retry.
      if (id === JOIN_RECONNECT_ACTION) {
        sawConnect.current = false;
        retry();
        return;
      }
      if (!joiner) return;
      setNotice(null);
      if (id === "share" && artifact) await shareText(artifact).catch(() => undefined);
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
      else if (id === JOIN_DISCARD_ACTION) {
        // The saved step is unknown to this build: delete the record, then reconnect so the launch stage is recomputed.
        if ((await joiner.discardUnrecognized()).ok) {
          sawConnect.current = false;
          setDiscarded(true);
          retry();
        }
      } else if (id === "retry") await joiner.verify();
      else if (id === "sync") await joiner.checkAdmitted();
      else if (id === "open") {
        if (await finishJoin()) router.replace("/threads");
      }
    },
    [joiner, artifact, finishJoin, retry],
  );

  useEffect(() => {
    if (notice) AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);

  if (stage === "group") return <Redirect href="/threads" />;
  return (
    <Page title={screen.title} testID={`join-${screen.panel}`}>
      <Body>{screen.body}</Body>
      {artifact ? <ArtifactBox testID="join-artifact" text={artifact} /> : null}
      {screen.hosting ? <Body muted>{screen.hosting}</Body> : null}
      <ErrorLine text={screen.refusal} />
      {notice ? <Body muted>{notice}</Body> : null}
      {screen.actions.map((a, i) => (
        <Button key={a.id} testID={`join-${a.id}`} primary={i === 0} label={a.label} disabled={a.disabled} onPress={() => void act(a.id)} />
      ))}
    </Page>
  );
}
