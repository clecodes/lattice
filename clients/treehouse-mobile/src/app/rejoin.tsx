import React, { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import { Redirect, router } from "expo-router";
import { copyText, pasteText, shareText } from "../ui/handoff";
import { connectFailedScreen, discardingScreen, JOIN_BACK_ACTION, JOIN_CONNECT_AGAIN_ACTION, rejoinChecks, rejoinScreen } from "../ui/join_view";
import { ArtifactBox, Body, Button, ErrorLine, Page } from "../ui/OnboardingParts";
import { useSession } from "../ui/SessionProvider";
import { joinFlow } from "../ui/strings";

// Joining the saved Group again after a removal (row 636), pushed from the tabs' banner. The Group stays installed
// and readable behind it. The ceremony (rejoin.ts) saves each step; once this phone is a member nothing is offered
// and the screen hands back to the Group. Confirm or Stop may connect again under other routes: the screen waits here.

const WAIT_MS = 5_000;

export default function Rejoin(): React.JSX.Element {
  const { rejoin, session, stage, loading, error, retry } = useSession();
  const view = useSyncExternalStore(
    (cb) => rejoin?.subscribe(() => cb()) ?? (() => undefined),
    () => rejoin?.state() ?? null,
  );
  const [notice, setNotice] = useState<string | null>(null);

  // Checks every few seconds while shown, only with the app in front.
  const step = view?.step;
  useEffect(() => {
    if (!rejoin || !session || (step !== "routes_saved" && step !== "acceptance_shown")) return;
    const timer = setInterval(() => {
      if (AppState.currentState === "active" && rejoinChecks(rejoin.state(), session.read().linkStatus.syncEnabled)) void rejoin.check();
    }, WAIT_MS);
    return () => clearInterval(timer);
  }, [rejoin, session, step]);

  useEffect(() => {
    if (notice) AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);

  const connecting = loading || view?.redial === true;
  const failed = !connecting && view === null && error !== null;
  const artifact = connecting || !view ? null : view.step === "request" ? view.request : view.step === "acceptance_shown" ? view.acceptance : null;

  const act = useCallback(
    async (id: string) => {
      if (id === JOIN_CONNECT_AGAIN_ACTION) return retry();
      if (id === JOIN_BACK_ACTION) return router.canGoBack() ? router.back() : router.replace("/threads");
      if (!rejoin) return;
      setNotice(null);
      if (id === "share" && artifact) await shareText(artifact).catch(() => undefined);
      else if (id === "copy" && artifact) {
        await copyText(artifact);
        setNotice(joinFlow.copied);
      } else if (id === "paste") {
        const text = (await pasteText()).trim();
        if (!text) setNotice(joinFlow.pasteEmpty);
        else await rejoin.reviewOffer(text);
      } else if (id === "confirm") await rejoin.confirmOffer();
      else if (id === "cancel") await rejoin.cancel();
      else if (id === "retry" || id === "sync") await rejoin.check();
    },
    [rejoin, retry, artifact],
  );

  if (!connecting && stage !== "group") return <Redirect href="/" />;
  if (!connecting && !failed && !view?.offered) return <Redirect href="/threads" />;
  const screen = connecting || !view ? (failed ? connectFailedScreen(error ?? "") : { ...discardingScreen(), body: joinFlow.reconnecting }) : rejoinScreen(view);
  return (
    <Page title={screen.title} testID={`rejoin-${screen.panel}`}>
      <Body>{screen.body}</Body>
      {artifact ? <ArtifactBox testID="rejoin-artifact" text={artifact} /> : null}
      {screen.hosting ? <Body muted>{screen.hosting}</Body> : null}
      <ErrorLine text={screen.refusal} />
      {notice ? <Body muted>{notice}</Body> : null}
      {screen.actions.map((a, i) => (
        <Button key={a.id} testID={`rejoin-${a.id}`} primary={i === 0} label={a.label} disabled={a.disabled} onPress={() => void act(a.id)} />
      ))}
    </Page>
  );
}
