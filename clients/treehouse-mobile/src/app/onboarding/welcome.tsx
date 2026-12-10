import React from "react";
import { router } from "expo-router";
import { Body, Button, Page } from "../../ui/OnboardingParts";
import { onboarding } from "../../ui/strings";

// Welcome (04 Onboarding): one sentence on what a Group is, then Continue.
export default function Welcome(): React.JSX.Element {
  return (
    <Page title={onboarding.welcomeTitle} testID="onboarding-welcome">
      <Body>{onboarding.welcome}</Body>
      <Button primary testID="welcome-continue" label={onboarding.continue} onPress={() => router.push("/onboarding/trust")} />
    </Page>
  );
}
