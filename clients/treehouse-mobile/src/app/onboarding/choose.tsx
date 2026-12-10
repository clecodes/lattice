import React from "react";
import { Redirect, router } from "expo-router";
import { Body, Button, Page } from "../../ui/OnboardingParts";
import { chooseView } from "../../ui/onboarding_view";
import { useSession } from "../../ui/SessionProvider";
import { onboarding } from "../../ui/strings";
import { useStartGroupView } from "../../ui/useStartGroup";

// Choose (04 Onboarding): Join a group is the one action in a release build. Start a group is explained, not
// offered: a relay operator sets up new groups for now (G-2). Row 641: the demo's own-key choice on a demo relay
// with slots hands in a start port; then Start a group is offered with the port's disclosure, and Join is hidden
// while a start is saved.
export default function Choose(): React.JSX.Element {
  const { identity, startGroup, stage } = useSession();
  const start = useStartGroupView(startGroup);
  // A reconnect that opened a Group (a finished start) leaves onboarding, as join.tsx does.
  if (stage === "group") return <Redirect href="/threads" />;
  const view = chooseView(start);
  return (
    <Page title={onboarding.chooseTitle} testID="onboarding-choose">
      {identity ? <Body muted>{onboarding.keyReady(identity.fingerprint)}</Body> : null}
      {view.actions.map((a, i) => (
        <Button
          primary={i === 0}
          key={a.id}
          testID={`choose-${a.id}`}
          label={a.label}
          onPress={() => router.replace(a.id === "start" ? "/onboarding/start" : "/join")}
        />
      ))}
      {startGroup ? (
        <Body muted>{startGroup.copy.chooseLine}</Body>
      ) : (
        <>
          <Body>{view.start.title}</Body>
          <Body muted>{view.start.explanation}</Body>
        </>
      )}
    </Page>
  );
}
