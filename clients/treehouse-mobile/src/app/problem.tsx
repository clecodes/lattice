import React from "react";
import { Redirect } from "expo-router";
import { Body, Button, Page } from "../ui/OnboardingParts";
import { useSession } from "../ui/SessionProvider";
import { identityMismatchCopy, onboarding } from "../ui/strings";

// The custody-unavailable problem card (04, M2.1): this phone's key store did not answer (locked, or failing).
// It says so and offers Retry, which reruns connect; it never creates or replaces a key (07 STOP 5).
export default function Problem(): React.JSX.Element {
  const { stage, retry, loading } = useSession();
  if (stage !== null && stage !== "key_unavailable") return <Redirect href="/" />;
  return (
    <Page title={onboarding.keyUnavailableTitle} testID="problem-key-unavailable">
      <Body>{identityMismatchCopy.key_unavailable}</Body>
      <Button primary testID="problem-retry" label={onboarding.retry} disabled={loading} onPress={retry} />
    </Page>
  );
}
