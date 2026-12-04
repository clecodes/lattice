import React from "react";
import { router } from "expo-router";
import { Body, Button, Page } from "../../ui/OnboardingParts";
import { chooseView } from "../../ui/onboarding_view";
import { useSession } from "../../ui/SessionProvider";
import { onboarding } from "../../ui/strings";

// Choose (04 Onboarding): Join a group is the one action. Start a group is explained, not offered: a relay
// operator sets up new groups for now (G-2).
export default function Choose(): React.JSX.Element {
  const { identity } = useSession();
  const view = chooseView();
  return (
    <Page title={onboarding.chooseTitle} testID="onboarding-choose">
      {identity ? <Body muted>{onboarding.keyReady(identity.fingerprint)}</Body> : null}
      {view.actions.map((a) => (
        <Button primary key={a.id} testID={`choose-${a.id}`} label={a.label} onPress={() => router.replace("/join")} />
      ))}
      <Body>{view.start.title}</Body>
      <Body muted>{view.start.explanation}</Body>
    </Page>
  );
}
